'use strict';
// 引擎：扫描 / 分类 / 暂存 / 归档 / 回滚 / 维护。不含任何界面代码。
const fs = require('fs');
const path = require('path');

const { extractText, isSensitive, isOfficeLock } = require('./text');
const { Matcher } = require('./matcher');
const { Syllabus } = require('./syllabus');
const { Semantic } = require('./semantic');

const { HOME, SUPPORT, LEGACY, RULES, STATE, isICloudDrivePath } = require('./storage/paths');
const json = require('./storage/json');
const config = require('./storage/config');
const ledger = require('./storage/state');
const events = require('./storage/events');
const { Archive } = require('./archive');
const { stat, validatePath, issue, isProtectedPackage, directory, planMove } = require('./transfer');
const rust = require('./rust-core');

function human(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}

function pad(n) { return String(n).padStart(2, '0'); }

/* 通用「箱体」目录不是真正的去向：拖进去 / 规则命中 / 语义建议都视为待分配 */
const BIN_NAMES = new Set(['待分类', '待归类', '未匹配']);

function isBinDir(p) {
  return BIN_NAMES.has(path.basename(String(p || '').replace(/[\\/]+$/, '')));
}

const homeworkDirectory = /^(?:\d{1,3}[\s_.-]+)?(?:home\s*works?|hw|作业)(?:[\s_.-]*\d+)?$/i;

class Engine {
  constructor({ trash, reconcileOnScan = false } = {}) {
    fs.mkdirSync(SUPPORT, { recursive: true, mode: 0o700 });
    this.recoveries = [];
    const recovered = (name) => this.recoveries.push(name);
    this.migrate();
    this.cfg = config.loadConfig(recovered);
    this.routing = this.routingFor(this.cfg);
    this.rulesRaw = fs.readFileSync(RULES, 'utf8');
    events.configure(this.cfg);
    this.state = ledger.loadState(recovered);
    this.archiveOps = new Archive(this, trash);
    if (this.archiveOps.recover()) recovered('归档凭据');
    if (!reconcileOnScan && ledger.reconcile(this.state, this.watchDirs())) this.saveState();
    // Legacy plaintext is no longer read or recreated.
    this.removeLegacyTextCache();
    this.textCache = Object.create(null);
    this.reading = new Map();
    this.pendingRecognition = [];
    this.lastRows = [];
    this.scannedAt = null;
    this.classifications = new Map();
    // 匹配只认 syllabus 词表；索引缺失时先用空表，扫描前会补建
    this.syllabus = new Syllabus(this.cfg);
    this.syllabusIndex = this.syllabus.load();
    this.syllabusCheckedAt = 0;
    this.syllabusBuilding = null;
    this.matcher = new Matcher(this.cfg, this.syllabusIndex || { courses: {} });
    this.semantic = new Semantic(this);
    this.lastDenied = null;
    this.scanning = null;
  }

  /**
   * 确保 syllabus 词表可用。syllabus 文件改动（mtime/体积）会让索引失效，
   * 所以每次扫描前对一次时间戳，但最多每 5 分钟查一次，避免反复读 OneDrive。
   */
  async ensureSyllabus({ force = false, onProgress } = {}) {
    if (this.syllabusBuilding) return this.syllabusBuilding;
    const now = Date.now();
    if (!force && this.syllabusIndex && now - this.syllabusCheckedAt < 5 * 60 * 1000) {
      return this.syllabusIndex;
    }
    this.syllabusBuilding = (async () => {
      if (!force && this.syllabusIndex && !(await this.syllabus.stale())) {
        this.syllabusCheckedAt = now;
        return this.syllabusIndex;
      }
      const idx = await this.syllabus.build({ onProgress });
      this.syllabusIndex = idx;
      this.syllabusCheckedAt = Date.now();
      this.matcher.setIndex(idx);
      this.classifications = new Map();
      this.semantic.profileTexts.clear();
      return idx;
    })();
    try {
      return await this.syllabusBuilding;
    } finally {
      this.syllabusBuilding = null;
    }
  }

  migrate() {
    for (const f of ['rules.json', 'state.json']) {
      const from = path.join(LEGACY, f);
      const to = path.join(SUPPORT, f);
      if (!stat(to) && !stat(to + '.bak') && stat(from)?.isFile()) {
        json.writeFile(to, fs.readFileSync(from));
      }
    }
  }

  assertConfigCurrent() {
    if (fs.readFileSync(RULES, 'utf8') !== this.rulesRaw) {
      throw issue('CONFIG_CHANGED', '规则文件已修改，请重启 FileFilter 应用新规则');
    }
  }

  saveConfig(patch) {
    this.assertConfigCurrent();
    const validated = config.normalize({ ...this.cfg, ...patch });
    const routing = this.routingFor(validated);
    const next = config.saveConfig(validated);
    this.cfg = next;
    this.routing = routing;
    this.syllabus.cfg = next;
    this.matcher.threshold = next.match_threshold;
    this.classifications = new Map();
    this.pendingRecognition = [];
    if (next.content_match === false) this.clearCache();
    this.rulesRaw = fs.readFileSync(RULES, 'utf8');
  }

  saveState() { ledger.saveState(this.state); }

  routingFor(cfg) {
    const { RoutingPolicy } = rust.moduleBinding();
    return new RoutingPolicy(JSON.stringify({
      rules: cfg.rules,
      staging_days: cfg.staging_days,
      auto_adopt: cfg.auto_adopt !== false,
    }));
  }

  removeLegacyTextCache() {
    for (const dir of [SUPPORT, LEGACY]) {
      for (const name of ['textcache.json', 'textcache.json.tmp', 'textcache.json.bak']) {
        try { fs.rmSync(path.join(dir, name), { force: true }); }
        catch (err) { events.record('privacy.legacy_cache', err); }
      }
    }
  }

  clearCache() {
    this.classifications = new Map();
    const count = Object.keys(this.textCache).length;
    this.textCache = Object.create(null);
    this.reading = new Map();
    this.pendingRecognition = [];
    this.removeLegacyTextCache();
    return count;
  }

  cacheText(key, text) {
    this.textCache[key] = text;
    const keys = Object.keys(this.textCache);
    if (keys.length > 600) delete this.textCache[keys[0]];
  }

  get stagingDays() { return Number(this.cfg.staging_days ?? 7); }
  get autoArchive() { return this.cfg.auto_archive === true; }
  get autoAdopt() { return this.cfg.auto_adopt !== false; }
  /** 未分配文件超时（默认 7 天）后的唯一自动去向：「待归类」箱体（可在 paths.pending_bin 覆盖） */
  pendingBinDir() {
    return this.expand((this.cfg.paths && this.cfg.paths.pending_bin) || '{onedrive}/Projects/待归类');
  }

  expand(p) {
    const now = new Date();
    const subs = {
      '{workspace}': this.cfg.paths.workspace,
      '{library}': this.cfg.paths.library,
      '{inbox}': this.cfg.paths.inbox,
      '{receipts}': this.cfg.paths.receipts,
      '{onedrive}': this.cfg.paths.onedrive,
      '{year}': String(now.getFullYear()),
      '{yyyy}': String(now.getFullYear()),
      '{yy}': String(now.getFullYear()).slice(2),
      '{month}': pad(now.getMonth() + 1),
      '{yyyymm}': `${now.getFullYear()}${pad(now.getMonth() + 1)}`,
      '{yyyymmdd}': `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
      '{term}': 'Winter 2026',
    };
    let out = String(p || '');
    for (const [k, v] of Object.entries(subs)) out = out.split(k).join(v);
    return out.replace(/^~/, HOME);
  }

  watchDirs() { return [...new Set(this.cfg.watch_dirs.map((d) => path.resolve(this.expand(d))))]; }

  containsWatch(dir) { return this.watchDirs().some((watch) => watch === dir || watch.startsWith(dir + path.sep)); }

  setWatchDirs(dirs) {
    const chosen = [...new Set(dirs)];
    if (!chosen.length || chosen.includes('/')) throw issue('WATCH_DIR', '请至少保留一个可管理的文件夹');
    this.saveConfig({ watch_dirs: chosen });
    this.semantic.directoryStamp = null;
  }

  receiptsDir() { return this.archiveOps.dir; }

  deniedDir() {
    for (const d of this.watchDirs()) {
      if (!fs.existsSync(d)) continue;
      try { fs.readdirSync(d); } catch (_) { return d; }
    }
    return null;
  }

  /** 文件名里带课程代码 → 直接归属；否则拿文件名去对 syllabus 关键词 */
  resolveCourseHit(name, onMatch) {
    const flat = String(name).replace(/\s+/g, '');
    for (const code of Object.keys(this.cfg.courses || {})) {
      if (flat.includes(code)) return { code, score: 0, why: '文件名带课程代码', evidence: [], via: 'code' };
    }
    const stem = String(name).replace(/\.[^.]+$/, '');
    const d = this.matcher.explain(stem, { scope: 'name', loosen: true });
    onMatch?.('name', d);
    if (!d.accepted) return null;
    return { code: d.code, score: d.score, why: `文件名命中 ${d.evidence.filter((e) => e.gain > 0).length} 个 syllabus 词`, evidence: d.evidence, via: 'name' };
  }

  resolveCourse(name) {
    const hit = this.resolveCourseHit(name);
    return hit ? hit.code : null;
  }

  /** 课程显示名：优先 syllabus 里的正式课程名 */
  labelFor(code) {
    const c = this.syllabusIndex && this.syllabusIndex.courses ? this.syllabusIndex.courses[code] : null;
    if (c && c.title) return `${code} ${c.title}`;
    return String((this.cfg.courses || {})[code] || code).split(' - ')[0];
  }

  noteFor(hit, via) {
    const kws = (hit.evidence || []).filter((e) => e.gain > 0).slice(0, 3).map((e) => e.k);
    const head = `课程：${this.labelFor(hit.code)}`;
    if (!kws.length) return `${head}（${via}）`;
    return `${head}（syllabus ${kws.join('、')}）`;
  }

  guard(p, st) {
    if (!st.isFile() && !st.isDirectory()) return '链接或特殊文件';
    if (st.isDirectory() && this.containsWatch(p)) return '受保护：监视文件夹';
    const name = path.basename(p);
    const g = this.cfg.guards || {};
    if (st.isFile() && isOfficeLock(p)) return 'Office 临时锁文件';
    if ((g.skip_names || []).includes(name)) return '系统缓存文件';
    if (name.startsWith('.')) return '隐藏文件';

    const low = name.toLowerCase();
    const ext = path.extname(low);
    if ((g.protect_names || []).map((x) => x.toLowerCase()).includes(low)) {
      return '受保护：模型/配置文件，保持原位';
    }
    if ((g.protect_ext || []).map((x) => x.toLowerCase()).includes(ext)) {
      return `受保护：${ext} 文件不自动搬动`;
    }
    if ((g.protect_big_ext || []).includes(ext) && st.size >= Number(g.protect_big_bytes || 2097152)) {
      return '受保护：疑似模型权重，保持原位';
    }
    if ((g.skip_ext || []).some((e) => low.endsWith(e.toLowerCase()))) return '尚未下载完成';
    if ((g.skip_suffix || []).some((e) => low.endsWith(e.toLowerCase()))) return '应用包或资源库';
    if (st.isFile() && st.size > 0 && st.blocks === 0) return '云占位符（未下载）';
    const minAge = this.cfg.min_age_seconds;
    if (minAge > 0 && Date.now() - st.mtimeMs < minAge * 1000) {
      return `刚写入，${Math.round(minAge)} 秒后自动处理`;
    }
    if (st.isFile() && st.size === 0) return '空文件';
    return null;
  }

  async textOf(p) {
    const st = stat(p);
    if (!st?.isFile() || this.guard(p, st) || isSensitive(p)) return '';
    const key = `${p}|${this.scanIdentity(st)}`;
    if (this.textCache[key] != null) return this.textCache[key];
    if (this.reading.has(key)) return this.reading.get(key);
    const cache = this.textCache;
    const reading = this.reading;
    const pending = extractText(p).then(text => {
      const live = stat(p);
      if (cache !== this.textCache || !live || key !== p + '|' + this.scanIdentity(live)) return '';
      this.cacheText(key, text);
      return text;
    }).finally(() => reading.delete(key));
    this.reading.set(key, pending);
    return pending;
  }

  async matchByContent(p, onMatch) {
    if (this.cfg.content_match === false) return null;
    const text = await this.textOf(p);
    if (!text || text.length < 40) return null;
    const got = this.matcher.explain(text);
    onMatch?.('content', got);
    if (!got.accepted) {
      // 留着落选原因，UI 里能解释「为什么没认出来」
      this.lastReject = { path: p, ...got };
      return null;
    }
    return { ...got, excerpt: text.slice(0, 160) };
  }

  explainFile(p) {
    const row = this.lastRows.find((r) => r.path === p);
    return row?.recognition || null;
  }

  recognitionSummary(rows) {
    const active = rows.filter((r) => r.recognition);
    const summary = {
      total: active.length, suggested: 0, lexiconChecked: 0, lexiconUsed: 0, modelCompared: 0, modelUsed: 0,
      modelState: this.semCfg.enabled === false ? 'off' : this.semantic.ready() ? 'ready' : 'unavailable',
      examples: this.semantic.recentExamples(), analyzed: [],
    };
    for (const row of active) {
      const data = row.recognition;
      if (row.suggestion) summary.suggested += 1;
      if (data.lexiconChecked) summary.lexiconChecked += 1;
      if (data.semantic.compared) {
        summary.modelCompared += 1;
        const best = data.semantic.rows[0];
        summary.analyzed.push({ path: row.path, name: row.name, source: data.source, destination: row.suggestion,
          compared: data.semantic.compared, hasContent: data.semantic.hasContent, best: best?.folder, sim: best?.sim,
          learned: data.source === 'model' && Boolean(best?.exampleUsed) });
      }
      if (row.suggestion && data.source === 'lexicon') summary.lexiconUsed += 1;
      if (row.suggestion && data.source === 'model') summary.modelUsed += 1;
    }
    return summary;
  }

  /** syllabus 词表概览（UI 的「课程词表」页） */
  syllabusInfo() {
    const idx = this.syllabusIndex;
    if (!idx) {
      return { ready: false, courses: [], threshold: this.matcher.threshold };
    }
    const courses = Object.values(idx.courses).map((c) => ({
      code: c.code,
      title: c.title,
      folder: c.folder,
      missing: Boolean(c.missing),
      sources: (c.sources || []).map((s) => ({ name: s.name, method: s.method, chars: s.chars })),
      sections: c.sections || [],
      stats: c.stats,
      keywords: (c.keywords || []).filter((k) => k.w > 0).slice(0, 48)
        .map((k) => ({ k: k.k, kind: k.kind, w: k.w_eff, df: k.df, sec: k.sec, week: k.week, src: k.src })),
    }));
    return {
      ready: true,
      built_at: idx.built_at,
      threshold: this.matcher.threshold,
      total: courses.reduce((s, c) => s + (c.stats.keywords || 0), 0),
      courses,
    };
  }

  /** 语义匹配配置 */
  get semCfg() {
    return this.cfg.semantic || {};
  }

  /**
   * 语义归类（多维）：文件名 + OCR/正文内容 + 目标文件夹画像（文件夹名、课程关键词、
   * 里面已有的文件）+ syllabus 索引。向量来自本地 MiniLM（384 维，量化）。
   * 模型不可用时返回 null，调用方自动退回词法结果。
   */
  async semanticRank(p, name, options) {
    if (this.semCfg.enabled === false || !this.semantic.ready()) return null;
    try {
      const got = await this.semantic.rankFile(p, name, options);
      return got && got.ready ? got : null;
    } catch (err) { events.record('semantic.rank', err); return null; }
  }

  /** 语义命中是否够格自动归类：两条通道任一满足即可
   *  A）相似度稳定达标且甩开第二名（margin ≥ 1.3）
   *  B）相似度稍弱但优势压倒性（margin ≥ 1.8），比如只有文件夹名能对上时 */
  semAuto(best) {
    const s = this.semCfg;
    const sim = best.sim;
    const margin = best.margin;
    return (sim >= Number(s.auto_sim ?? 0.4) && margin >= Number(s.auto_margin ?? 1.3))
      || (sim >= Number(s.strict_sim ?? 0.36) && margin >= Number(s.strict_margin ?? 1.8));
  }

  async classify(name, size, p, { nameOnly = false } = {}) {
    const recognition = { source: null, lexiconChecked: false, lexical: [], nameOnly, semantic: { status: 'not-run', compared: 0 } };
    const hasLexicon = Object.values(this.syllabusIndex?.courses || {}).some((c) => !c.missing && c.stats?.keywords);
    const observe = (scope, match) => {
      const best = match.rows.find((row) => row.code === match.code);
      recognition.lexiconChecked ||= hasLexicon;
      recognition.lexical.push({
        scope, code: match.code, label: match.name, score: match.score, threshold: match.threshold,
        reason: match.reason, accepted: match.accepted, count: best?.count || 0, synthetic: Boolean(best?.synthetic),
        evidence: match.evidence.filter((e) => e.gain > 0).map(({ k, gain, src, week, sec }) => ({ k, gain, src, week, sec })),
      });
    };
    const rank = async () => {
      if (this.semCfg.enabled === false) {
        recognition.semantic.status = 'off';
        return null;
      }
      const result = await this.semanticRank(p, name, { nameOnly });
      recognition.semantic = result ? {
        status: result.compared ? 'compared' : 'no-folders',
        compared: result.compared, hasContent: result.hasContent, inputs: result.inputs,
        margin: result.best?.margin, rows: result.rows,
      } : { status: this.semantic.ready() ? 'no-input' : 'unavailable', compared: 0 };
      return result;
    };
    const ruleId = this.routing.matchRule(name, size);
    const rule = ruleId == null ? null : this.cfg.rules.find((item) => item.id === ruleId);
    if (rule) {
      let dest = rule.dest;
      let note = rule.note || '';
      let why = '文件名';
      // 课程类文件一律留在「待分配」，由用户手动拖归；
      // 引擎只给出建议去向和判定依据，绝不自动搬进课程文件夹或待认领
      let manual = false;
      let semHit = null;
      recognition.source = 'rule';

      if (dest.includes('{course}')) {
        manual = true;
        let courseCode = null;
        // 1) 文件名（含课程代码或 syllabus 关键词）→ 2) 正文对 syllabus 关键词
        const named = this.resolveCourseHit(name, observe);
        if (named) {
          courseCode = named.code;
          recognition.source = named.via === 'code' ? 'code'
            : recognition.lexical.at(-1)?.synthetic ? 'course-terms' : 'lexicon';
          dest = dest.split('{course}').join(this.cfg.courses[named.code]);
          note = this.noteFor(named, '文件名带课程代码');
          why = named.why;
        } else {
          const hit = p && !nameOnly ? await this.matchByContent(p, observe) : null;
          if (hit) {
            courseCode = hit.code;
            recognition.source = recognition.lexical.at(-1)?.synthetic ? 'course-terms' : 'lexicon';
            dest = dest.split('{course}').join(this.cfg.courses[hit.code]);
            note = this.noteFor(hit, '内容命中');
            why = `内容识别 ${hit.score.toFixed(1)} · ${hit.evidence.filter((e) => e.gain > 0).length} 词`;
        } else {
          // 认不出课程：先用语义匹配找最像的文件夹做建议去向（仍是手动管辖）
          const sem = p ? await rank() : null;
          if (sem && sem.best
            && sem.best.sim >= Number(this.semCfg.suggest_sim ?? 0.3)
            && sem.best.margin >= Number(this.semCfg.suggest_margin ?? 1.15)) {
            dest = sem.best.dir;
            recognition.source = 'model';
            const pct = Math.round(sem.best.sim * 100);
            note = `语义建议：${sem.best.folder}（${pct}%，名称 ${Math.round(sem.best.nm * 100)}% · 内容 ${Math.round(sem.best.full * 100)}%）`;
            why = `语义匹配 ${pct}%`;
            semHit = { dir: dest, folder: sem.best.folder, sim: sem.best.sim, full: sem.best.full, nm: sem.best.nm };
          } else {
            dest = '';
            note = '认不出课程，留在待分配';
          }
        }
        }
        recognition.courseCode = courseCode;
        // 你拖过这门课 → 用你选的文件夹，不用配置里的默认课程文件夹
        if (courseCode) {
          const LC = this.learnedCourse(courseCode);
          if (LC && LC.dest !== this.expand(dest)) {
            dest = LC.dest;
            note = `${this.labelFor(courseCode)}（按你的分配习惯归入）`;
            why = `你的习惯 · ${courseCode}`;
            recognition.learned = true;
          }
        }
      }
      if (dest.includes('{project}')) {
        // 项目名未知：不给规则去向（原来填「待归类」会变成自动归类入口）
        manual = true;
        dest = '';
        note = note || '项目名未知，留在待分配';
      }
      // 非课程文件：多维语义归类（取代旧的「同扩展名拖 2 次」规则）。
      // 名称 + 内容对文件夹画像打分，相似度达标且明显甩开第二名才自动指定去向。
      if (!manual && p) {
        const sem = await rank();
        if (sem && sem.best && this.semAuto(sem.best)) {
          const b = sem.best;
          dest = b.dir;
          recognition.source = 'model';
          note = `${b.folder}（语义 ${Math.round(b.sim * 100)}%：名称 ${Math.round(b.nm * 100)}% · 内容 ${Math.round(b.full * 100)}%）`;
          why = `语义匹配 ${Math.round(b.sim * 100)}%`;
          semHit = { dir: b.dir, folder: b.folder, sim: b.sim, full: b.full, nm: b.nm };
        }
      }
      // 「待分类 / 待归类 / 未匹配」不是真正的去向：一律视为待分配，由用户手动管辖。
      // 放在语义覆盖之后——语义够强可以把原本要进箱体的文件救到真实文件夹
      if (dest && isBinDir(this.expand(dest))) {
        manual = true;
        dest = '';
        note = '没有明确去向，留在待分配';
      }
      if (!dest) recognition.source = null;
      return { dest, rule: rule.id, note, why, manual, sem: semHit, recognition };
    }
    recognition.source = this.destinationFor({ dest: this.cfg.default_dest }, p) ? 'rule' : null;
    return { dest: this.cfg.default_dest, rule: 'default', note: '没有规则命中', why: '—', manual: false, recognition };
  }

  scanIdentity(st) {
    return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
  }

  async classifyFile(p, name, size, identity, { nameOnly = false } = {}) {
    const hit = this.classifications.get(p);
    if (hit && hit.identity === identity && hit.nameOnly === nameOnly) return hit.result;
    const cache = this.classifications;
    const result = await this.classify(name, size, p, { nameOnly });
    if (cache === this.classifications) cache.set(p, { identity, nameOnly, result });
    return result;
  }

  destinationFor(classification, file) {
    if (!classification.dest || !file) return null;
    const dest = path.resolve(this.expand(classification.dest));
    return isBinDir(dest) || dest === path.dirname(file) || !dest.startsWith(HOME + path.sep)
      || this.watchDirs().includes(dest) || !this.destinationGroup(dest) ? null : dest;
  }

  destinationGroup(dest) {
    if (typeof dest !== 'string' || !path.isAbsolute(dest)) return null;
    const courses = this.cfg.courses || {};
    const comparable = (name) => name.normalize('NFKC').toLowerCase();
    let underHomework = false;
    for (let folder = dest; folder !== path.dirname(folder); folder = path.dirname(folder)) {
      const name = comparable(path.basename(folder));
      if (homeworkDirectory.test(name)) {
        underHomework = true;
        continue;
      }
      if (!underHomework) continue;
      const code = /^(\d{7,10})(?:[\s_.-]|$)/.exec(name)?.[1];
      if (comparable(path.basename(path.dirname(folder))) === 'courses'
        || (code && Object.hasOwn(courses, code))
        || Object.values(courses).some((value) => comparable(path.basename(value)) === name)) return folder;
    }
    return underHomework ? null : dest;
  }

  acceptSuggestion(file, dest) {
    const row = this.lastRows.find((r) => r.path === file);
    const st = stat(row?.placeholder || file);
    if (!row?.suggestion || row.suggestion !== dest || !st || row.scanIdentity !== this.scanIdentity(st)) {
      throw issue('STALE_SUGGESTION', '建议已更新，请重新确认');
    }
    return this.assign(file, dest, { learn: false });
  }

  // A fast pass publishes only live metadata, verified assignments and exact cache hits.
  // Recognition never writes the ledger. A later pass revalidates every result before use.
  async recognize(job) {
    const { file, name, size, identity, nameOnly, cache, placeholder } = job;
    if (cache !== this.classifications || !this.watchDirs().includes(path.dirname(file))) return false;
    const st = stat(placeholder || file);
    if (!st || this.scanIdentity(st) !== identity || (!placeholder && this.guard(file, st))) return false;
    if (!placeholder && rust.moduleBinding().isDataless(file)) return false;
    const result = await this.classify(name, size, file, { nameOnly });
    if (cache !== this.classifications) return false;
    const current = stat(placeholder || file);
    if (!current || this.scanIdentity(current) !== identity) return false;
    cache.set(file, { identity, nameOnly, result });
    return true;
  }

  scan(onProgress, interactive = false, onPartial) {
    if (this.scanning) return this.scanning;
    this.scanning = this.scanRows(onProgress, interactive, onPartial).finally(() => { this.scanning = null; });
    return this.scanning;
  }

  async scanRows(onProgress, interactive = false, onPartial) {
    const pending = [];
    this.assertConfigCurrent();
    if (!interactive) await this.ensureSyllabus();
    // The first inventory must never wait on permission to browse suggested destinations.
    // Revalidate existing suggestions before using them on later scans.
    if (this.semCfg.enabled !== false && (!interactive || this.semantic.directoryStamp !== null)
      && await this.semantic.prepareScan()) this.classifications = new Map();
    const activePaths = new Set();
    const now = Date.now() / 1000;
    const rows = [];
    const staged = { ...this.state.files };
    this.lastDenied = null;
    this.deniedWatches = [];
    this.offlineWatches = [];
    const watched = new Set(this.watchDirs());
    // Keep macOS dataless detection in Rust. Limit subprocesses and consume in source order.
    const listings = new Map();
    const ordered = new Map();
    const inOrder = () => Array.from(watched).flatMap(dir => ordered.get(dir) || []);
    const firstPass = interactive && !this.scannedAt && onPartial && watched.size > 1;
    const roots = watched.values();
    const launch = () => {
      const {done, value: folder} = roots.next();
      if (done) return;
      const cloud = isICloudDrivePath(folder);
      const request = rust.binaryPath() ? rust.run({command: 'inventory', folder, cloud})
        : cloud ? Promise.reject(new Error('iCloud 目录需要原生核心')) : fs.promises.readdir(folder);
      listings.set(folder, request.catch(error => ({ error })).then(inventory => ({ folder, inventory })));
    };
    for (let i = 0; i < 3; i++) launch();
    while (listings.size) {
      // A stalled mount must not hide the first local source. Never commit partial ledgers.
      const { folder: dir, inventory } = await Promise.race(listings.values());
      listings.delete(dir);
      launch();
      const cloud = isICloudDrivePath(dir);
      const start = rows.length;
      let names;
      let dataless = new Set();
      try {
        if (inventory.error) throw inventory.error;
        names = Array.isArray(inventory) ? inventory : inventory.names;
        dataless = new Set(inventory.dataless);
      } catch (err) {
        this.lastDenied = dir;
        this.deniedWatches.push(dir);
        if (dir.startsWith('/Volumes/')) this.offlineWatches.push(dir);
        events.record('scan.directory', err);
        continue;
      }
      const seen = new Set(names);
      const legacyPlaceholders = new Map();
      if (cloud) for (const name of names) {
        const match = /^\.([^./][^/]*)\.icloud$/i.exec(name);
        if (!match || seen.has(match[1])) continue;
        legacyPlaceholders.set(name, match[1]);
        seen.add(match[1]);
      }
      for (const p of Object.keys(staged)) {
        if (path.dirname(p) === dir && !seen.has(path.basename(p))) delete staged[p];
      }
      names.sort();
      let i = 0;
      for (const name of names) {
        i += 1;
        if (i % 64 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        if (onProgress) onProgress(i, names.length, name);
        const p = path.join(dir, name);
        let st;
        try { st = fs.lstatSync(p); } catch (err) { if (err.code !== 'ENOENT') events.record('scan.stat', err); continue; }
        const isDir = st.isDirectory();
        const legacyName = legacyPlaceholders.get(name);
        if (cloud && (st.isFile() || isDir) && (legacyName || (!name.startsWith('.')
          && (dataless.has(name) || (st.isFile() && st.size > 0 && st.blocks === 0))))) {
          const displayName = legacyName || name;
          const file = legacyName ? path.join(dir, legacyName) : p;
          const size = legacyName || isDir ? 0 : st.size;
          const guard = this.guard(file, st);
          const eligible = !guard || guard === '云占位符（未下载）' || guard === '空文件' || guard.startsWith('刚写入');
          if (!eligible) {
            rows.push({ name: displayName, path: file, size, size_h: human(size), is_dir: isDir,
              state: 'skipped', note: guard, why: guard });
            continue;
          }
          activePaths.add(file);
          const identity = this.scanIdentity(st);
          const hit = this.classifications.get(file);
          const defer = interactive && (hit?.identity !== identity || !hit.nameOnly);
          const bytes = legacyName ? undefined : size;
          if (defer) pending.push({ file, name: displayName, size: bytes, identity, nameOnly: true,
            placeholder: p, cache: this.classifications });
          const cls = defer ? { rule: 'default' }
            : await this.classifyFile(file, displayName, bytes, identity, { nameOnly: true });
          const suggestion = cls.rule !== 'default' && (!isDir || ['project-handoff', 'course-material'].includes(cls.rule))
            ? this.destinationFor(cls, file) : null;
          const key = this.fileKey(st);
          let rec = staged[file];
          if (!rec || (rec.fileKey && !this.sameCloudFile(st, rec.fileKey) && (!legacyName || rec.placeholder === p))) {
            rec = { first_seen: now, size, mtime: Math.floor(st.mtimeMs / 1000) };
          }
          if (rec.fileKey !== key || rec.placeholder !== p) rec = staged[file] = { ...rec, fileKey: key, placeholder: p };
          const review = rec.review;
          const held = review?.file === key && (review.ignored || review.hold_until > now);
          const assigned = this.destinationGroup(rec.assigned) ? rec.assigned : null;
          const queue = this.routing.queueState(cls.rule, now, rec.first_seen, Boolean(assigned),
            Boolean(suggestion), Boolean(rec.ignore_suggestion));
          const adopted = queue.state === 'adopted';
          const expired = !defer && queue.state === 'due_bin' && !isDir && !rec.assigned;
          rows.push({ name: displayName, path: file, size, size_h: legacyName || isDir ? '—' : human(size),
            is_dir: isDir, state: held ? (review.ignored ? 'skipped' : 'held') : 'cloud',
            note: held ? (review.ignored ? '已忽略' : '保留中') : '仅在 iCloud 中',
            review: held ? (review.ignored ? 'ignored' : 'held') : null, rule: cls.rule,
            placeholder: p, selectionIdentity: this.selectionIdentity(st), scanIdentity: this.scanIdentity(st),
            assigned: Boolean(assigned), adopted, dest: assigned || (adopted ? suggestion : expired ? this.pendingBinDir() : null),
            dueState: !held && (queue.state === 'due' || expired) ? queue.state : null, days_left: queue.daysLeft,
            suggestion, recognition: cls.recognition });
          continue;
        }
        const why = this.guard(p, st);
        if (why) {
          if (why.startsWith('受保护')) delete staged[p];
          rows.push({ name, path: p, size: st.size, size_h: human(st.size), is_dir: isDir,
            rule: '—', dest: '—', note: why, why, days_left: null, due: '—', state: 'skipped' });
          continue;
        }

        const size = isDir ? 0 : st.size;
        const identity = this.scanIdentity(st);
        const record = staged[p];
        const review = record?.review;
        if (!isDir && review?.file === this.fileKey(st) && (review.ignored || review.hold_until > now)) {
          rows.push({
            name, path: p, size, size_h: human(size), is_dir: false, scanIdentity: identity,
            state: review.ignored ? 'skipped' : 'held',
            note: review.ignored ? '已忽略' : '保留至 ' + new Date(review.hold_until * 1000).toLocaleDateString('zh-CN'),
            review: review.ignored ? 'ignored' : 'held',
          });
          continue;
        }
        if (review) {
          const { review: expiredReview, ...rest } = record;
          staged[p] = rest;
        }
        activePaths.add(p);
        const hit = this.classifications.get(p);
        const defer = interactive && (hit?.identity !== identity || hit.nameOnly !== isDir);
        if (defer) pending.push({ file: p, name, size, identity, nameOnly: isDir, cache: this.classifications });
        const cls = defer ? { rule: this.routing.matchRule(name, size) ?? 'default' }
          : await this.classifyFile(p, name, size, identity, { nameOnly: isDir });
        const suggestion = cls.rule !== 'default' && (!isDir || ['project-handoff', 'course-material'].includes(cls.rule))
          ? this.destinationFor(cls, p) : null;
        const recognition = cls.recognition;
        let rec = staged[p];
        const mtime = Math.floor(st.mtimeMs / 1000);
        const key = this.fileKey(st);
        const recoveredCloud = rec?.placeholder && (this.sameCloudFile(st, rec.fileKey)
          || (rec.placeholder !== p && isICloudDrivePath(p) && !stat(rec.placeholder)));
        const sameDirectory = isDir && rec?.fileKey === key;
        const fresh = !rec || (rec.fileKey && rec.fileKey !== key) || rec.size !== size || rec.mtime !== mtime;
        if (fresh && !recoveredCloud && !sameDirectory) rec = { first_seen: now };
        if (rec.fileKey !== key || rec.size !== size || rec.mtime !== mtime || rec.placeholder) {
          const { placeholder, ...record } = rec;
          rec = staged[p] = { ...record, fileKey: key, size, mtime };
        }

        const assigned = this.destinationGroup(rec.assigned) ? rec.assigned : null;
        if (defer && !assigned) {
          // Never infer expiry, auto-adoption or a destination from incomplete data.
          rows.push({ name, path: p, size, size_h: human(size), is_dir: isDir,
            scanIdentity: identity, selectionIdentity: this.selectionIdentity(st),
            rule: cls.rule, state: 'pending', assigned: false, adopted: false, dest: null,
            suggestion: null, note: '正在识别', due: '待分配', days_left: null });
          continue;
        }
        const queue = this.routing.queueState(cls.rule, now, rec.first_seen, Boolean(assigned),
          Boolean(suggestion), Boolean(rec.ignore_suggestion));
        if (assigned) {
          // 用户拖过 = 已指定去向：唯一保留的自动归档，到期搬去你指定的文件夹
          const dueAt = new Date(queue.dueAt * 1000);
          const dueStamp = `${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())} ${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
          rows.push({
            name, path: p, size, size_h: human(size), is_dir: isDir, scanIdentity: identity, selectionIdentity: this.selectionIdentity(st), suggestion, recognition,
            rule: cls.rule, dest: assigned, dest_manual: true, assigned: true,
            note: `已由你指定去向 · ${dueStamp} 归档`,
            why: cls.why, days_left: queue.daysLeft, due: dueStamp,
            state: queue.state,
          });
          continue;
        }

        // 自动采纳只显示去向，点击一键归档时才移动。没有去向的文件仍走到期流程。
        const adopted = queue.state === 'adopted';
        const expired = queue.state === 'due_bin' && !isDir && !rec.assigned;
        rows.push({
          name, path: p, size, size_h: human(size), is_dir: isDir, scanIdentity: identity, selectionIdentity: this.selectionIdentity(st), suggestion, recognition,
          rule: cls.rule,
          dest: adopted ? suggestion : expired ? this.pendingBinDir() : dir,
          dest_manual: true,
          assigned: false, adopted,
          note: adopted ? '已自动采纳建议，等待归档' : expired
            ? `超 ${this.stagingDays} 天未分配 → 移入待归类`
            : (cls.note ? `${cls.note} · ` : '') + `留在待分配，等你分配（${this.stagingDays} 天后进待归类）`,
          why: cls.why,
          days_left: queue.daysLeft,
          due: adopted ? '可一键归档' : expired ? '待归类' : '等你分配',
          state: queue.state === 'due_bin' && !expired ? 'pending' : queue.state,
        });
      }
      ordered.set(dir, rows.slice(start));
      if (firstPass && rows.length && listings.size) onPartial(inOrder());
    }
    this.assertConfigCurrent();
    const next = { ...this.state, files: staged };
    // Recognition-only refreshes normally have no ledger changes.
    if (!this.scannedAt || Object.keys(staged).length !== Object.keys(this.state.files).length ||
        Object.keys(staged).some(p => staged[p] !== this.state.files[p])) ledger.saveState(next);
    this.state = next;
    for (const p of this.classifications.keys()) if (!activePaths.has(p)) this.classifications.delete(p);
    this.pendingRecognition = pending;
    this.lastRows = inOrder();
    this.scannedAt = Date.now();
    return this.lastRows;
  }

  archivePreview(source) {
    this.assertConfigCurrent();
    return this.archiveOps.preview(this.lastRows, source);
  }

  async confirmArchive(token, onProgress) {
    this.assertConfigCurrent();
    return this.archiveOps.confirm(token, this.lastRows, onProgress);
  }

  prepareMatched(expected) {
    this.assertConfigCurrent();
    if (this.archiveOps.reviewing()) throw issue('ARCHIVE_REVIEW_OPEN', '请先关闭到期归档预览');
    if (!Array.isArray(expected)) throw issue('STALE_SCAN', '收件箱已更新，请重试');
    const rowsByPath = new Map(this.lastRows.map((row) => [row.path, row]));
    const included = new Set();
    const rows = [];
    for (const item of expected) {
      const row = rowsByPath.get(item?.path);
      if (!row || !item.dest || row.scanIdentity !== item.version || this.archiveOps.matchedTarget(row) !== item.dest) {
        throw issue('STALE_SCAN', '收件箱的归档去向已更新，请重试');
      }
      if (!included.has(row.path)) rows.push(row);
      included.add(row.path);
    }
    return this.archiveOps.build(rows, { immediate: true });
  }

  async archiveMatched(expected, onProgress) {
    return this.archiveOps.execute(this.prepareMatched(expected), onProgress);
  }

  prepareCloudFile(src, version, { directoryCheck = false } = {}) {
    this.assertConfigCurrent();
    validatePath(src);
    const row = this.lastRows.find((item) => item.path === src && (item.state === 'cloud'
      || (directoryCheck && item.is_dir && !['skipped', 'held'].includes(item.state))));
    if (!row || row.scanIdentity !== version || !isICloudDrivePath(src) || !this.watchDirs().includes(path.dirname(src))) {
      throw issue('STALE_SCAN', 'iCloud 文件已变化，请刷新后重试');
    }
    const origin = stat(path.dirname(src));
    const placeholder = row.placeholder || src;
    const source = stat(placeholder);
    // iCloud may touch ctime as a placeholder starts downloading during a drag.
    // Require the scanned inode, creation time, size and modification time to match.
    const metadataOnly = source && row.state === 'cloud' && placeholder === src
      && this.sameCloudFile(source, this.state.files[src]?.fileKey)
      && this.scanIdentity(source).split(':', 4).join(':') === version.split(':', 4).join(':');
    if (!origin?.isDirectory() || !(source?.isFile() || (row.is_dir && source?.isDirectory()))
      || (this.scanIdentity(source) !== version && !metadataOnly)) {
      throw issue('STALE_SCAN', 'iCloud 文件已变化，请刷新后重试');
    }
    const guard = this.guard(src, source);
    if (guard && !['云占位符（未下载）', '空文件'].includes(guard) && !guard.startsWith('刚写入')) {
      throw issue('PROTECTED_SOURCE', guard);
    }
    return { src, placeholder, isDir: row.is_dir, rule: row.rule,
      sourceKey: this.fileKey(source), originKey: this.fileKey(origin) };
  }

  prepareCloudMove(src, dest, version) {
    const job = this.prepareCloudFile(src, version, { directoryCheck: true });
    validatePath(dest);
    if (!dest.startsWith(HOME + path.sep) || this.watchDirs().includes(dest) || dest === src || dest.startsWith(src + path.sep)) {
      throw issue('WATCH_DIR', '请选择监视文件夹之外的归档去向');
    }
    if (!this.destinationGroup(dest)) throw issue('COURSE_REQUIRED', '请选择对应课程下的作业文件夹');
    const target = directory(dest, this.cfg.guards);
    const destination = stat(target);
    if (!destination?.isDirectory()) {
      throw issue('TARGET_CHANGED', '目标文件夹已不可用');
    }
    return { ...job, dest, target, targetKey: this.fileKey(destination) };
  }

  downloadedCloudFile({ src, placeholder, sourceKey, originKey, isDir }) {
    const origin = stat(path.dirname(src));
    if (!origin?.isDirectory() || this.fileKey(origin) !== originKey) {
      throw issue('FILE_CHANGED', 'iCloud 来源文件夹已变化');
    }
    const file = stat(src);
    if (placeholder !== src) {
      const old = stat(placeholder);
      if (old && !this.sameCloudFile(old, sourceKey)) throw issue('FILE_CHANGED', 'iCloud 文件已变化');
      if (old || !file) return null;
    } else if (!file || !this.sameCloudFile(file, sourceKey)) {
      throw issue('FILE_CHANGED', 'iCloud 文件已变化');
    }
    if (isDir ? !file.isDirectory() : !file.isFile()) throw issue('UNSAFE_TYPE', 'iCloud 项目类型已变化');
    if ((!isDir && file.size > 0 && file.blocks === 0) || rust.moduleBinding().isDataless(src)) return null;
    return file;
  }

  planDownloadedCloudMove(job, used = new Set(), kind = 'matched_assigned') {
    this.assertConfigCurrent();
    if (this.archiveOps.reviewing()) throw issue('ARCHIVE_REVIEW_OPEN', '请先关闭到期归档预览');
    const { src, dest } = job;
    if (!this.watchDirs().includes(path.dirname(src)) || this.watchDirs().includes(dest)) {
      throw issue('WATCH_DIR', '监视位置已变化，已取消移动');
    }
    const origin = stat(path.dirname(src));
    const target = directory(dest, this.cfg.guards) === job.target ? stat(job.target) : null;
    if (!origin || this.fileKey(origin) !== job.originKey
      || !target?.isDirectory() || this.fileKey(target) !== job.targetKey) {
      throw issue('TARGET_CHANGED', '来源或目标文件夹已变化，已取消移动');
    }
    const local = this.downloadedCloudFile(job);
    if (!local) throw issue('PLACEHOLDER', '文件尚未下载完成');
    const guard = this.guard(src, local);
    if (guard && !guard.startsWith('刚写入')) throw issue('PROTECTED_SOURCE', guard);
    const review = this.state.files[src]?.review;
    if (review?.file === this.fileKey(local) && (review.ignored || review.hold_until > Date.now() / 1000)) {
      throw issue('REVIEW_PAUSED', '请先在文件菜单恢复整理');
    }
    const record = this.state.files[src] || { first_seen: Date.now() / 1000, size: local.size, mtime: Math.floor(local.mtimeMs / 1000) };
    const plan = planMove(src, dest, used, this.cfg.guards);
    if (plan.from.dev !== local.dev || plan.from.ino !== local.ino) throw issue('FILE_CHANGED', '文件已变化，已取消移动');
    return { ...plan, kind, rule: job.rule, record: JSON.stringify(record) };
  }

  async finishCloudMove(job, onProgress) {
    const result = await this.archiveOps.execute([this.planDownloadedCloudMove(job)], onProgress);
    if (result.count) {
      this.state.targets[job.dest] = Date.now();
      this.saveState();
    }
    return result;
  }

  async autoArchiveDue(rows) {
    if (!this.autoArchive || this.archiveOps.reviewing() || !rows.some((r) => ['due', 'due_bin'].includes(r.dueState || r.state))) return null;
    this.assertConfigCurrent();
    return this.archiveOps.execute(this.archiveOps.build(rows));
  }

  listReceipts() { return this.archiveOps.summaries(); }

  rollback(file, item) { return this.archiveOps.rollback(file, item); }

  // ---- 分配：目标枚举与手工归位 -------------------------------------------

  async listDirs(root) {
    try {
      return (await fs.promises.readdir(root, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        // 「待分类 / 待归类 / 未匹配」是箱体不是去向：不进可拖放列表
        .filter((e) => !BIN_NAMES.has(e.name) && !isProtectedPackage(e.name, this.cfg.guards))
        .map((e) => path.join(root, e.name));
    } catch (_) { return []; }
  }

  async groups() {
    const od = this.expand(this.cfg.paths.onedrive);
    const defs = [
      { key: 'course', label: '课程', root: path.join(od, 'Courses') },
      { key: 'project', label: '项目', root: path.join(od, 'Projects') },
      { key: 'workspace', label: '工作台', root: this.expand(this.cfg.paths.workspace) },
      { key: 'picture', label: '图片', root: path.join(HOME, 'Pictures') },
      { key: 'inbox', label: '收件箱', root: this.expand(this.cfg.paths.inbox) },
      { key: 'document', label: '文档', root: path.join(HOME, 'Documents') },
    ];
    const groups = await Promise.all(defs.map(async g => ({ ...g, dirs: await this.listDirs(g.root) })));
    return groups.filter(g => g.dirs.length);
  }

  /* —— 自学习账本 ————————————————————————————————— */

  /** 这份文件属于哪门课（文件名优先，正文兜底——正文有缓存，不会重跑 OCR） */
  async courseOf(p, name) {
    const named = this.resolveCourseHit(name);
    if (named) return named.code;
    try {
      const hit = await this.matchByContent(p);
      return hit ? hit.code : null;
    } catch (_) { return null; }
  }

  /** 只用已缓存的文本快速判断课程归属——绝不触发解析/OCR，分配必须即时返回 */
  courseOfFast(p, name) {
    const named = this.resolveCourseHit(name);
    if (named) return named.code;
    if (!p || this.cfg.content_match === false) return null;
    let st;
    try { st = fs.statSync(p); } catch (_) { return null; }
    const key = `${p}|${this.scanIdentity(st)}`;
    const text = this.textCache[key];
    if (!text || text.length < 40) return null;
    try {
      const got = this.matcher.explain(text);
      return got.accepted ? got.code : null;
    } catch (_) { return null; }
  }

  /**
   * 记录一次手动分配，并把它沉淀成规则：
   *  - 认得出课程 → 记 course → 去向（课程身份强，1 次即生效）
   *  - 认不出课程 → 记 扩展名 → 去向（仅作记录；自动归类由语义模型负责）
   */
  learn(p, name, destDir) {
    const L = this.state.learned || (this.state.learned = { by_course: {}, by_ext: {} });
    const ext = path.extname(name).toLowerCase().replace('.', '');
    const entry = { dest: destDir, count: 0, at: Date.now() };
    let kind = null;
    return Promise.resolve(this.courseOfFast(p, name)).then((code) => {
      if (code) {
        const prev = L.by_course[code] || { dest: destDir, count: 0 };
        entry.dest = destDir;
        entry.count = (prev.dest === destDir ? prev.count : 0) + 1;
        if (L.by_course[code]?.dest !== destDir) this.classifications = new Map();
        L.by_course[code] = entry;
        kind = 'course';
      } else if (ext) {
        const prev = L.by_ext[ext] || { dest: destDir, count: 0 };
        entry.count = (prev.dest === destDir ? prev.count : 0) + 1;
        L.by_ext[ext] = entry;
        kind = 'ext';
      }
      return { kind, code, ext: kind === 'ext' ? ext : null, ...entry };
    });
  }

  learnedCourse(code) {
    const e = this.state.learned && this.state.learned.by_course[code];
    return e && fs.existsSync(e.dest) ? e : null;
  }

  /** 扩展名习惯：同一去向累计 ≥2 次才自动套用，避免一次性拖拽污染规则 */
  learnedExt(ext) {
    const e = this.state.learned && this.state.learned.by_ext[String(ext).toLowerCase()];
    return e && e.count >= 2 && fs.existsSync(e.dest) ? e : null;
  }

  frequentTargets(now = Date.now()) {
    const watch = new Set(this.watchDirs());
    const counts = new Map();
    for (const { folder, restored, date } of this.archiveOps.history()) {
      if (restored || !(date >= now - 30 * 86400000 && date <= now)) continue;
      const dest = this.destinationGroup(folder);
      if (!dest || !dest.startsWith(HOME + path.sep) || watch.has(dest) || isBinDir(dest)
          || dest.includes('/.Trash/') || dest.endsWith('/.Trash') || isProtectedPackage(dest, this.cfg.guards)) continue;
      const entry = counts.get(dest) || { path: dest, count: 0, last: 0 };
      entry.count++;
      entry.last = Math.max(entry.last, date);
      counts.set(dest, entry);
    }
    const result = [];
    for (const entry of [...counts.values()].sort((a, b) => b.count - a.count || b.last - a.last)) {
      try {
        if (!fs.lstatSync(entry.path).isDirectory()) continue;
        directory(entry.path, this.cfg.guards);
        result.push(entry);
        if (result.length === 8) break;
      } catch { /* Disconnected or protected location. */ }
    }
    return result;
  }

  /** 最近手动指定过的目标文件夹（界面上的目标卡保持常驻） */
  recentTargets(limit = 14) {
    const t = this.state.targets || {};
    return Object.entries(t)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([p, at]) => ({ path: p, at }));
  }

  /**
   * 手动分配 = 记下「这份文件到期后归去哪」，不立刻搬动。
   * 物理移动仍由原归档周期触发（archive 时对到期文件执行 place）。
   */
  assign(src, destDir, { learn = true } = {}) {
    this.assertConfigCurrent();
    const previous = this.state;
    this.state = { ...previous, files: { ...previous.files }, targets: { ...previous.targets },
      learned: structuredClone(previous.learned) };
    if (previous.files[src]) this.state.files[src] = { ...previous.files[src] };
    const rollback = error => { this.state = previous; throw error; };
    try {
      const result = this.assignChecked(src, destDir, learn);
      return result?.then ? result.catch(rollback) : result;
    } catch (error) { return rollback(error); }
  }

  assignChecked(src, destDir, learn) {
    validatePath(src);
    validatePath(destDir);
    if (!destDir.startsWith(HOME + path.sep)) throw new Error('目标路径无效');
    // 只接管下载目录里的文件，避免被误用来搬别处的东西
    if (!this.watchDirs().includes(path.dirname(src))) {
      throw new Error('只处理监视文件夹中的文件');
    }
    const cloud = this.lastRows.find((row) => row.path === src && row.state === 'cloud');
    const job = cloud && this.prepareCloudFile(src, cloud.scanIdentity, { directoryCheck: true });
    const st = stat(job?.placeholder || src);
    if (!st || (!st.isFile() && !st.isDirectory())) throw new Error('文件不存在或类型不受支持');
    if (st.isDirectory() && this.containsWatch(src)) throw issue('WATCH_DIR', '无法归档监视文件夹');
    const guard = !cloud && this.guard(src, st);
    if (guard) throw issue('PROTECTED_SOURCE', guard);
    if (destDir === src || destDir.startsWith(src + path.sep)) throw issue('SAME_DESTINATION', '目标路径与来源重叠');
    if (this.state.files[src]?.review && this.fileKey(st) === this.state.files[src].review.file) {
      throw issue('REVIEW_PAUSED', '请先在文件菜单恢复整理');
    }
    const parent = path.dirname(src);
    const origin = stat(parent);
    const target = stat(destDir);
    if (isBinDir(destDir) || parent === destDir || (origin && target?.isDirectory()
      && this.fileKey(target) === this.fileKey(origin))) {
      const rec = this.state.files[src];
      if (rec) {
        delete rec.assigned;
        delete rec.assigned_at;
        rec.ignore_suggestion = true;
        this.saveState();
      }
      return { status: 'same', dst: src, receipt: null, unpinned: true };
    }
    if (this.watchDirs().includes(destDir)) throw issue('WATCH_DIR', '请选择监视文件夹之外的归档去向');
    if (!this.destinationGroup(destDir)) throw issue('COURSE_REQUIRED', '请选择对应课程下的作业文件夹');
    const rec = this.state.files[src]
      || (this.state.files[src] = { first_seen: Date.now() / 1000, size: st.isDirectory() ? 0 : st.size, mtime: Math.floor(st.mtimeMs / 1000) });
    delete rec.ignore_suggestion;
    rec.fileKey = this.fileKey(st);
    if (job) rec.placeholder = job.placeholder;
    rec.assigned = destDir;
    rec.assigned_at = Date.now();
    // 目标卡常驻：哪怕文件归档走了，文件夹也不会从界面上消失
    this.state.targets[destDir] = Date.now();
    return this.finishAssignment(src, destDir, learn && !cloud && !st.isDirectory(), this.scanIdentity(st));
  }

  async finishAssignment(src, destDir, learn, version) {
    if (learn) {
      const name = path.basename(src);
      await this.learn(src, name, destDir);
      try {
        if (await this.semantic.remember(src, name, destDir)) this.classifications = new Map();
      } catch (err) {
        events.record('semantic.learn', err);
      }
    }
    const live = stat(this.state.files[src].placeholder || src);
    if (!live || this.scanIdentity(live) !== version) throw issue('FILE_CHANGED', '文件已变化，请刷新');
    this.assertConfigCurrent();
    this.saveState();
    return { status: 'assigned', dst: destDir, receipt: null };
  }

  /**
   * 一键分配：给所有待分配（含超时未分配）文件按 规则 / 分配习惯 / 语义匹配 指定去向。
   * 只记账不搬文件——物理移动仍由 7 天暂存逻辑管辖。
   * 没有明确去向（箱体规则 / 零证据）的文件留在待分配，不强行安放；逐个 try/catch，单文件失败不影响其余。
   */
  async assignAll(source, expected, interactive = false) {
    const rows = await this.scan(null, interactive);
    const selected = Array.isArray(expected) ? new Map(expected.map(({ path, version }) => [path, version])) : null;
    const pending = rows.filter((r) => !['skipped', 'held'].includes(r.state) && !r.assigned && r.suggestion
      && (!source || path.dirname(r.path) === source) && (!selected || selected.has(r.path)));
    let ok = 0;
    const skipped = [];
    const failed = [];
    const log = [];
    for (const r of pending) {
      try {
        const st = stat(r.placeholder || r.path);
        if (!st || r.scanIdentity !== this.scanIdentity(st) || (selected && selected.get(r.path) !== r.scanIdentity)) {
          throw issue('FILE_CHANGED', '文件已变化');
        }
        const dest = r.suggestion;
        await this.assign(r.path, dest, { learn: false });
        ok += 1;
        log.push({ name: r.name, dest });
      } catch (err) {
        failed.push({ name: r.name, error: err.message });
      }
    }
    return { total: pending.length, ok, skipped, failed, log };
  }

  fileKey(st) {
    return [st.dev, st.ino, st.birthtimeMs].join(':');
  }

  selectionIdentity(st) { return st.dev + ':' + st.ino; }

  sameCloudFile(st, key) {
    if (typeof key !== 'string') return false;
    const [dev, inode, birth] = key.split(':');
    // File Provider can round birth timestamps during hydration. The inode must still match.
    return st.dev === Number(dev) && st.ino === Number(inode) && Math.abs(st.birthtimeMs - Number(birth)) < 1;
  }

  async reviewFile(src, action, version) {
    validatePath(src);
    if (!this.watchDirs().includes(path.dirname(src))) throw issue('UNSAFE_PATH', '只能处理监视文件夹中的文件');
    const row = this.lastRows.find((item) => item.path === src);
    const placeholder = row?.placeholder || src;
    const st = stat(placeholder);
    const guard = st && this.guard(src, st);
    const cloud = Boolean(row?.placeholder);
    if (!st?.isFile() || this.scanIdentity(st) !== version
      || (guard && !(cloud && ['云占位符（未下载）', '空文件'].includes(guard)))) {
      throw issue('STALE_SCAN', '文件已变化或暂不可处理，请刷新');
    }
    if (action === 'trash') return this.trash([src]);
    const now = Math.floor(Date.now() / 1000);
    const next = await rust.run({ command: 'disposition', action, now });
    const current = stat(placeholder);
    if (!current?.isFile() || this.scanIdentity(current) !== version) throw issue('STALE_SCAN', '文件已变化，请刷新');
    const record = this.state.files[src] || { first_seen: now, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) };
    if (next.ignored || next.hold_until) record.review = { ...next, file: this.fileKey(st) };
    else delete record.review;
    this.state.files[src] = record;
    this.saveState();
    return { action };
  }

  trash(paths) {
    const watch = this.watchDirs();
    for (const p of paths) {
      validatePath(p);
      if (!watch.includes(path.dirname(p))) throw new Error('只处理监视文件夹中的文件');
    }
    return this.archiveOps.trashItems(paths);
  }

  makeDir(parent, name) {
    const clean = String(name || '').replace(/[/:]/g, '-').trim();
    if (!clean) throw new Error('名字为空');
    if (!parent.startsWith(HOME + path.sep)) throw new Error('上级路径无效');
    const dir = path.join(parent, clean);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  maintenanceScan() {
    const roots = [this.expand(this.cfg.paths.workspace), this.expand(this.cfg.paths.library),
      this.expand(this.cfg.paths.inbox), this.expand(this.cfg.paths.receipts)];
    const dsstore = [];
    const empties = [];
    const deep = [];
    const protect = ['/CloudStorage/', '/Library/', '/.Trash/'];
    const walk = (dir, depth) => {
      if (protect.some((x) => dir.includes(x)) || isProtectedPackage(dir, this.cfg.guards)
        || !stat(dir)?.isDirectory()) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      if (!entries.length && depth > 0) { empties.push(dir); return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.name === '.DS_Store') { dsstore.push(p); continue; }
        if (e.name.startsWith('.')) continue;
        if (e.isDirectory()) {
          if (isProtectedPackage(p, this.cfg.guards)) continue;
          walk(p, depth + 1);
        } else if (depth >= Number(this.cfg.maintenance?.depth_warn ?? 5)) {
          deep.push(p);
        }
      }
    };
    for (const r of roots) if (fs.existsSync(r)) walk(r, 0);
    return { dsstore, empties, deep };
  }

  maintenanceClean() {
    const { dsstore, empties } = this.maintenanceScan();
    const m = this.cfg.maintenance;
    const aged = empties.filter((d) => {
      const st = stat(d);
      return st && (m.empty_dir_min_age_days === 0 || Date.now() - st.mtimeMs >= m.empty_dir_min_age_days * 86400 * 1000);
    });
    return this.archiveOps.trashItems([...new Set([...(m.dsstore_cleanup ? dsstore : []), ...aged])], { maintenance: true });
  }

  overview(rows) {
    const staged = rows.filter((r) => r.state === 'staged');
    const due = rows.filter((r) => r.state === 'due' || r.state === 'due_bin');
    const manual = rows.filter((r) => r.state === 'manual');
    const adopted = rows.filter((r) => r.state === 'adopted');
    const skipped = rows.filter((r) => r.state === 'skipped');
    const active = [...staged, ...due, ...manual, ...adopted];
    const total = active.reduce((s, r) => s + (r.size || 0), 0);
    const next = staged.length ? Math.min(...staged.map((r) => r.days_left)) : null;
    return {
      staged: staged.length, due: due.length, manual: manual.length, adopted: adopted.length, skipped: skipped.length,
      size: human(total), next_due: next, rules: (this.cfg.rules || []).length,
      denied: this.lastDenied, staging_days: this.stagingDays,
    };
  }
}

module.exports = { Engine, SUPPORT, RULES, STATE, human };
