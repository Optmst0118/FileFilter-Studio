'use strict';
// 语义归类：给每份文件算「文件名 + OCR/正文内容」的嵌入向量，
// 与每个候选文件夹的画像向量（文件夹名 + 课程关键词 + 里面已有文件的文件名）比余弦相似度。
// 与词法匹配（syllabus 关键词）互补：词法认精确概念，语义认「整体上像哪一类」。
const fs = require('fs');
const path = require('path');
const json = require('./storage/json');
const { SUPPORT } = require('./storage/paths');
const { record } = require('./storage/events');
const { isSensitive } = require('./text');
const { isProtectedPackage } = require('./transfer');
const embedder = require('./embedder');
const { moduleBinding } = require('./rust-core');

const VEC_CACHE = path.join(SUPPORT, 'embeddings.json');
const version = embedder.MODEL_REVISION;

const MAX_CANDIDATES = 120;
const SAMPLE_FILES = 14;
const MAX_EXAMPLES = 80;

function cleanName(name) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    // 学号/UUID 等长数字串对嵌入是纯噪声，先剥掉
    .replace(/\d{5,}/g, ' ')
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

class Semantic {
  constructor(engine) {
    this.engine = engine;
    this.cache = this.loadCache();
    this.inFlight = new Map();
    this.profileTexts = new Map();   // dir -> text
    this.disabled = false;
    this.lastError = null;
    this.candidates = [];
    this.directoryStamp = null;
  }

  loadCache() {
    return json.loadCache(VEC_CACHE, (data) => {
      if (!json.object(data)) throw new Error('Invalid embedding cache');
      return data.model === version && json.object(data.vectors) ? data.vectors : {};
    }, {}, 'cache.embeddings.read');
  }

  saveCache() {
    // 向量缓存不小（每条 384 维），节流落盘：最多 60 秒写一次
    const now = Date.now();
    if (!this._dirty) return;
    if (this._lastSave && now - this._lastSave < 60 * 1000) { this._dirty = true; return; }
    this._lastSave = now;
    this._dirty = false;
    const keys = Object.keys(this.cache);
    if (keys.length > 1500) {
      for (const k of keys.slice(0, keys.length - 1500)) delete this.cache[k];
    }
    try {
      json.save(VEC_CACHE, { model: version, vectors: this.cache }, undefined, { backup: false });
    } catch (err) {
      this._dirty = true;
      record('cache.embeddings.write', err);
    }
  }

  /** 进程退出/扫描收尾时把没写完的缓存刷下去 */
  flushCache({ force = false } = {}) {
    if (force) this._lastSave = 0;
    this.saveCache();
  }

  ready() { return !this.disabled && embedder.available(); }

  async vector(text) {
    const k = embedder.key(text);
    const hit = this.cache[k];
    if (hit && Array.isArray(hit.v) && hit.v.length === 384 && hit.v.every(Number.isFinite)) return hit.v;
    if (this.inFlight.has(k)) return this.inFlight.get(k);
    const pending = this.computeVector(k, text).finally(() => this.inFlight.delete(k));
    this.inFlight.set(k, pending);
    return pending;
  }

  async computeVector(k, text) {
    let v;
    try { v = await embedder.embed(text); } catch (err) {
      this.disabled = true;
      record('semantic.model', err);
      this.lastError = '本地模型加载失败';
      return null;
    }
    this.cache[k] = { v };
    this._dirty = true;
    return v;
  }

  /**
   * 文件夹画像：文件夹名 +（课程文件夹）课程名与 syllabus 关键词 +（非空时）里面已有文件的文件名。
   * 三路信息进同一段文本，向量同时承载「名字语义」和「内容语义」。
   */
  async profileText(dir) {
    const generation = this.engine.classifications;
    const hit = this.profileTexts.get(dir);
    if (hit) return hit;
    const base = path.basename(dir);
    const parts = [cleanName(base), base];

    const cfg = this.engine.cfg;
    const code = Object.keys(cfg.courses || {}).find((c) => base.includes(c));
    if (code) {
      const c = this.engine.syllabusIndex && this.engine.syllabusIndex.courses
        ? this.engine.syllabusIndex.courses[code] : null;
      if (c && c.title) parts.push(c.title);
      const kws = (c && c.keywords ? c.keywords : [])
        .filter((k) => k.kind !== 'context' && (k.w_eff || k.w) > 0)
        .slice(0, 12)
        .map((k) => k.k);
      if (kws.length) parts.push(kws.join(', '));
    }

    try {
      const names = (await fs.promises.readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isFile() && !e.name.startsWith('.') && !e.name.startsWith('._'))
        .slice(0, SAMPLE_FILES)
        .map((e) => cleanName(e.name));
      if (names.length) parts.push(names.join(', '));
    } catch (_) { /* 读不了就只靠名字 */ }

    const text = parts.join(' | ');
    if (generation === this.engine.classifications) this.profileTexts.set(dir, text);
    return text;
  }

  async candidateDirs() {
    const out = new Set();
    const e = this.engine;
    const watched = new Set(e.watchDirs());
    const add = (dir) => {
      if (watched.has(dir) || isProtectedPackage(dir, e.cfg.guards) || /\/(待分类|待归类|未匹配)\/?$/.test(dir)
        || !e.destinationGroup(dir)) return;
      out.add(dir);
    };
    for (const sample of e.state.examples) add(sample.dest);
    for (const t of Object.keys(e.state.targets || {})) add(t);
    for (const g of await e.groups()) for (const d of g.dirs) add(d);
    const od = e.expand(e.cfg.paths.onedrive);
    for (const folder of Object.values(e.cfg.courses || {})) add(path.join(od, 'Courses', folder));
    const candidates = [];
    for (const dir of out) {
      try { if ((await fs.promises.stat(dir)).isDirectory()) candidates.push(dir); } catch (_) {}
      if (candidates.length === MAX_CANDIDATES) break;
    }
    return candidates;
  }

  async remember(file, name, dest) {
    const stem = cleanName(name);
    if (this.engine.semCfg.enabled === false || !this.ready() || isSensitive(file) || stem.length < 2
      || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    const st = fs.statSync(file);
    const cached = this.engine.cfg.content_match === false ? '' : this.engine.textCache[file + '|' + this.engine.scanIdentity(st)];
    const content = (cached || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
    const vector = await this.vector(content.length > 40 ? stem + '. ' + content : stem);
    if (!vector) return false;
    const key = embedder.key(file);
    const examples = this.engine.state.examples.filter((sample) => sample.key !== key);
    this.engine.state.examples = [{ key, name, dest, at: Date.now(), vector, hasContent: content.length > 40 },
      ...examples].slice(0, MAX_EXAMPLES);
    return true;
  }

  recentExamples() {
    return this.engine.state.examples.map(({ key, name, dest, at, hasContent }) => ({ key, name, dest, at, hasContent }));
  }

  async prepareScan() {
    const generation = this.engine.classifications;
    const candidates = this.ready() ? await this.candidateDirs() : [];
    const stamp = await Promise.all(candidates.map(async dir => {
      const st = await fs.promises.stat(dir).catch(() => null);
      return [dir, st?.ino, st?.mtimeMs];
    }));
    if (generation !== this.engine.classifications) return false;
    const next = JSON.stringify(stamp);
    if (next === this.directoryStamp) return false;
    this.directoryStamp = next;
    this.candidates = candidates;
    this.profileTexts.clear();
    return true;
  }

  /**
   * 文件对全部候选文件夹打分。
   * 返回 { ready, best:{dir, folder, sim, full, nm, margin}, rows }；
   * sim = 0.6×内容相似度 + 0.4×名称相似度（内容为空时退化为纯名称）。
   */
  async rankFile(p, name, { nameOnly = false } = {}) {
    if (!this.ready()) return { ready: false };
    const stem = cleanName(name);
    if (!stem) return { ready: false };
    const dirs = this.candidates;
    if (!dirs.length) return { ready: true, best: null, rows: [], compared: 0, hasContent: false };

    let text = '';
    if (p && !nameOnly && this.engine.cfg.content_match !== false && !fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) {
      try { text = (await this.engine.textOf(p)) || ''; } catch (err) { record('semantic.text', err); }
    }
    const content = text.replace(/\s+/g, ' ').trim().slice(0, 1200);

    const hasContent = content.length > 40;
    const vName = await this.vector(stem);
    const vFull = hasContent ? await this.vector(stem + '. ' + content) : vName;
    if (!vFull && !vName) return { ready: false };

    const own = embedder.key(p || name);
    const examples = new Map();
    for (const example of this.engine.state.examples) {
      if (example.key === own) continue;
      if (!examples.has(example.dest)) examples.set(example.dest, []);
      examples.get(example.dest).push(example);
    }
    const input = (vector) => Array.isArray(vector) ? Float64Array.from(vector) : undefined;
    const candidates = [];
    for (const dir of dirs) {
      const vector = await this.vector(await this.profileText(dir));
      if (!vector) continue;
      candidates.push({
        dir, folder: path.basename(dir), profile: input(vector),
        examples: (examples.get(dir) || []).map(({ key, name, vector, hasContent }) => ({
          key, name, hasContent: Boolean(hasContent), vector: input(vector),
        })),
      });
    }
    const rows = moduleBinding().rankSemanticProfiles(input(vName), input(vFull), hasContent, candidates)
      .map((row) => ({ ...row, example: row.example || null }));
    const best = rows[0] || null;
    const second = rows[1] || null;
    return {
      ready: rows.length > 0 || this.ready(),
      compared: rows.length,
      hasContent,
      inputs: { name: stem, contentChars: content.length },
      best: best && {
        ...best,
        margin: second ? best.sim / Math.max(1e-6, second.sim) : 9,
      },
      rows: rows.slice(0, 5),
    };
  }
}

module.exports = { Semantic };
