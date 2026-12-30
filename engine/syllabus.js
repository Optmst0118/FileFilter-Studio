'use strict';
/**
 * syllabus 词表：把每门课的 syllabus 变成「可追溯的关键词清单」。
 *
 * 每个关键词都带完整出处：哪个 syllabus 文件、哪一节（Course Topics / Objectives /
 * Textbook…）、第几周（能解析时）、以及命中的那行原文。匹配只认这份词表，
 * 判定的每一步都能指回 syllabus 的原文行。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { extractText } = require('./text');

const { HOME, SUPPORT } = require('./storage/paths');
const json = require('./storage/json');
const { record } = require('./storage/events');
const INDEX_FILE = path.join(SUPPORT, 'syllabus.json');
const VERSION = 3;

/* 每份 syllabus 都有的词，区分度为 0，不进词表 */
const STOP = new Set(`
a an the of for with from that this these those into onto are was were will would can could may
might must should shall you your our its his her their they them we us it is be been being as at
by in on to and or not but if then than so such other others more most less least very much many
few both each every any all some no nor only own same too do does did done have has had having
also within using used use based due per via etc
between through during after before above below under over across along around about against
toward towards upon while when where which whose whom what who whether there here also both either
neither however therefore thus hence respectively general specific various different similar
course courses class classes lecture lectures week weeks topic topics chapter chapters section
sections part parts unit units homework assignment assignments lab labs project projects exam
exams quiz quizzes midterm final solution solutions answer answers problem problems exercise
exercises example examples student students instructor instructors lecturer professors office email
phone hour hours credit credits prerequisite prerequisites textbook textbooks reference references
reading readings grading grade grades policy policies schedule syllabus description objective
objectives outcome outcomes requirement requirements material materials content contents
presentation presentations report reports test tests
introduction intro overview summary conclusion discussion review appendix figure figures table
tables page pages note notes
university institute department faculty semester winter summer spring autumn fall year
provide provides provided including include includes cover covers covered
understand understanding able ability knowledge skill skills concept concepts basic fundamental
given various make makes made take takes new old first second third fourth fifth
determine indicate whether statement statements true false positive negative zero magnitude
calculate calculations calculation compute find express prove verify evaluate estimate assume
consider compare discuss explain identify list name give show write draw describe define
definition interaction primitive initial common required necessary whole rather down back off
correct incorrect choose select check
` .split(/\s+/).filter(Boolean));

const KIND_W = {
  code: 8.0,
  title: 3.0, title_phrase: 4.6,
  topic: 3.8, topic_phrase: 5.2,
  desc: 2.4, desc_phrase: 3.2,
  textbook: 1.6,
  context: 0,          // 只展示，不参与判定（先修课、评分、教师、伦理条款）
};

/* 这些词只能出现在短语里，单独出现时不构成关键词：
   「law」到处都有，「first law」「local law」才有指向性 */
const WEAK = new Set(`
first second third fourth fifth zeroth last next
law laws field fields system systems method methods theory theories analysis model models
process processes function functions equation equations point points line lines plane planes
value values number numbers case cases type types form forms level levels rate rates change
changes effect effects factor factors term terms order orders volume volumes matrix matrices
frame frames step steps set sets part parts side sides end ends area areas body bodies
view views direction directions space spaces constant constants principle principles
position positions location locations angle angles axis axes
` .split(/\s+/).filter(Boolean));

const CJK = /[\u4e00-\u9fff]/;
const MAX_KW = 160;
const MAX_CTX = 40;

/* —— 文本规整 —— */
function normText(s) {
  return String(s || '')
    .replace(/[\u2018\u2019’]/g, "'")
    // Join split initials.
    .replace(/\b([A-Za-z])\s*[-–]\s*([A-Za-z])\b/g, '$1$2')
    .toLowerCase()
    .replace(/'s\b/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const normWord = (w) => normText(w).replace(/^-+|-+$/g, '');
const expand = (p) => String(p || '').replace(/^~/, HOME);

/**
 * Repair split tokens in PDF text.
 * 只在「拼回来的词确实在文中出现过」时才合并，避免误伤 `p value` 这类正常写法。
 */
function repair(text) {
  const lower = text.toLowerCase();
  const has = (w) => w.length >= 4 && lower.includes(w);
  let out = text.replace(/\b([A-Za-z]{1,2})\s+([a-z]{4,})\b/g, (m, a, b) => {
    const joined = a + b;
    return has(joined.toLowerCase()) ? joined : m;
  });
  out = out.replace(/\b([a-z]{5,})\s+([a-z]{2,3})\b/g, (m, a, b) => {
    const joined = a + b;
    return has(joined) ? joined : m;
  });
  out = out.replace(/\b([a-z]{4,})\s+s\b(?=[\s.,;:)])/g, (m, a) => {
    const joined = `${a}s`;
    return has(joined) ? joined : m;
  });
  return out;
}

/* —— 单段的候选词：单词 + 相邻二元/三元组 —— */
function grams(seg) {
  const out = new Map();
  const toks = [];
  const re = /[A-Za-z][A-Za-z'’\-]*|[\u4e00-\u9fff]{2,}/g;
  let m;
  while ((m = re.exec(seg)) !== null) {
    const raw = m[0];
    const w = normWord(raw);
    if (!w) continue;
    const abbr = raw.length >= 2 && /^[A-Z0-9]+$/.test(raw);
    toks.push({ raw, w, abbr, s: m.index, e: m.index + raw.length });
  }
  const keep = toks.filter((t) => !STOP.has(t.w) && (t.w.length >= 4 || t.abbr));
  for (const t of keep) if (!WEAK.has(t.w)) out.set(t.w, 1);       // 弱词不做单词关键词
  const adj = (a, b) => /^[\s'\-]*$/.test(seg.slice(a.e, b.s));
  for (let i = 0; i < keep.length - 1; i += 1) {
    const a = keep[i];
    const b = keep[i + 1];
    if (!adj(a, b)) continue;
    out.set(`${a.w} ${b.w}`, 2);
    const c = keep[i + 2];
    if (c && adj(b, c)) out.set(`${a.w} ${b.w} ${c.w}`, 3);
  }
  return out;
}

const cut = (s, n = 110) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/* 行内周次：优先行尾数字（Lecture | Week 表），其次行首数字 */
function weekOf(line) {
  const trail = line.match(/^(.*\S)\s+(\d{1,2})$/);
  if (trail && Number(trail[2]) >= 1 && Number(trail[2]) <= 30
      && /[A-Za-z\u4e00-\u9fff]/.test(trail[1]) && trail[1].split(/\s+/).length >= 2) {
    return { week: trail[2], text: trail[1] };
  }
  const lead = line.match(/^(?:week\s*)?(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?\s*[.):]?\s+(\S.*)$/i);
  if (lead && Number(lead[1]) <= 30 && /[A-Za-z\u4e00-\u9fff]{3,}/.test(lead[3])) {
    return { week: lead[2] ? `${lead[1]}-${lead[2]}` : lead[1], text: lead[3] };
  }
  return { week: null, text: line };
}

const segments = (text) => String(text || '')
  .split(/[;•·]|,(?=\s)|\.(?=\s)|\s+[–—]\s+|\s+-\s+/)
  .map((s) => s.trim())
  .filter((s) => s.length >= 3);

/* —— 标题识别：先剥掉修饰词，再看剩下的是什么 —— */
const HEAD_MOD = new Set(['course', 'weekly', 'lecture', 'general', 'tentative', 'teaching', 'class',
  'suggested', 'recommended', 'required', 'main', 'additional', 'the', 'of', 'and', 'expected',
  'student', 'learning', 'abridged', 'detailed', 'module', 'list']);

function headKey(line) {
  const raw = String(line || '').replace(/\(.*?\)/g, ' ').replace(/[:\s]+$/, '').trim();
  if (!raw || raw.length > 62) return null;
  if (/[.,;]$/.test(raw)) return null;
  if (!/^[A-Z\u4e00-\u9fff]/.test(raw)) return null;
  const probe = raw.toLowerCase()
    .replace(/^\d+[.)]\s*/, '')
    .replace(/[^a-z\u4e00-\u9fff\s&]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!probe) return null;
  const core = probe.split(' ').filter((w) => w && !HEAD_MOD.has(w));
  const key = core.join(' ');
  if (/^(topics?|contents?|schedule|outline|program|plan|timeline|structure)( week| lecture| content| topic)?$/.test(key)) return 'topics';
  if (/^(objectives?|outcomes?|targets?)$/.test(key)) return 'outcomes';
  if (/^(description|overview|rationale|details|introduction|abstract)$/.test(key)) return 'desc';
  if (/^prerequisites?$/.test(key)) return 'prereq';
  if (/^(textbooks?|literature|references?|bibliography|readings?)$/.test(key)) return 'textbook';
  if (/^(grading|assessment|evaluation|grades?)$/.test(key) || /(final )?grade$/.test(key)) return 'grading';
  if (/^(instructors?|lecturers?|staff|contact|attendance|ethics|integrity|polic(y|ies)|office hours?|key dates)$/.test(key)) return 'admin';
  return null;
}

function sections(lines) {
  const heads = [];
  lines.forEach((line, i) => {
    const k = headKey(line);
    if (k) heads.push({ key: k, title: line, i });
  });
  const out = [];
  heads.forEach((h, k) => {
    const end = k + 1 < heads.length ? heads[k + 1].i : lines.length;
    const body = lines.slice(h.i + 1, end).filter(Boolean);
    if (body.join(' ').trim().length > 20) out.push({ key: h.key, title: h.title, body });
  });
  return out;
}

/* 标题优先取 syllabus 抬头那一行（比目录名更完整），取不到再用目录名 */
function titleFrom(lines, code) {
  const digits = String(code || '').replace(/\s/g, '');
  for (const line of lines.slice(0, 8)) {
    const flat = line.replace(/\s+/g, '');
    if (!digits || !flat.includes(digits)) continue;
    let t = line
      .replace(new RegExp(String(code).split('').join('\\s*'), 'g'), ' ')
      .replace(/^[\s\-–—:."'“”]+|[\s\-–—:."'“”]+$/g, '')
      .replace(/\s*[-–—]\s*(Winter|Summer|Spring|Fall|Autumn)\s*\d{4}.*$/i, '')
      .replace(/\bsyllabus\b/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (t.length >= 6 && /[A-Za-z\u4e00-\u9fff]/.test(t)) return t;
  }
  return null;
}

/**
 * 兜底：有些 syllabus 把「周次: 内容」写成一整段编号列表（docx 常见），
 * 没有可识别的标题。按 `1-2:` / `3-4:` 这种周次范围切开，当 topics 用。
 */
function outlineTopics(text) {
  const re = /(^|\s)(\d{1,2})\s*[-–]\s*(\d{1,2})\s*[:.]\s+/g;
  const marks = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    marks.push({ week: `${m[2]}-${m[3]}`, start: m.index + m[1].length, body: m.index + m[0].length });
  }
  if (marks.length < 3) return [];
  return marks.map((mk, i) => ({
    week: mk.week,
    text: text.slice(mk.body, i + 1 < marks.length ? marks[i + 1].start : undefined).trim(),
  }));
}

function folderTitle(code, folder) {
  return String(folder || '')
    .replace(new RegExp(`^\\s*${code}\\s*[-–—]?\\s*`), '')
    .replace(/\s*[-–—]\s*(Winter|Summer|Spring|Fall|Autumn)\s+\d{4}.*$/i, '')
    .replace(/\s*[（(].*$/, '')
    .replace(/\s*[-–—]\s*[A-Z]$/, '')
    .trim();
}

/**
 * 一份 syllabus → 关键词表。docs = [{name, text}]
 * 每个 key 只保留「最高权重的那次出现」，但出处跟着那条走。
 */
function buildCourse(code, folder, docs) {
  const kw = new Map();
  const add = (k, kind, w, where) => {
    const key = normWord(k);
    if (!key || key.length < 2) return;
    const prev = kw.get(key);
    if (!prev) { kw.set(key, { k: key, kind, w, ...where, week: where.week || null }); return; }
    if (w > prev.w) Object.assign(prev, { kind, w, ...where, week: where.week || prev.week });
    else if (!prev.week && where.week) prev.week = where.week;
  };

  if (code) add(code, 'code', KIND_W.code, { sec: '课程代码', week: null, line: folder, src: '' });

  let title = folderTitle(code, folder);
  const secTitles = [];

  docs.forEach((doc) => {
    const lines = doc.text.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const own = titleFrom(lines, code);
    if (own && own.length > title.length) title = own;
    const secs = sections(lines);
    if (!secTitles.length) secTitles.push(...secs.map((s) => ({ key: s.key, title: s.title, lines: s.body.length })));

    const push = (text, sec, week, kindSingle, kindPhrase) => {
      const flat = String(text).replace(/\b([A-Za-z])\s*[-–]\s*([A-Za-z])\b/g, '$1$2');
      for (const seg of segments(flat)) {
        for (const [g, n] of grams(seg)) {
          add(g, n === 1 ? kindSingle : kindPhrase, n === 1 ? KIND_W[kindSingle] : KIND_W[kindPhrase],
            { sec, week, line: cut(seg, 96), src: doc.name });
        }
      }
    };

    for (const s of secs) {
      if (s.key === 'topics') {
        for (const raw of s.body) {
          const { week, text } = weekOf(raw);
          if (text.split(/\s+/).length < 2) continue;
          push(text, s.title, week, 'topic', 'topic_phrase');
        }
      } else if (s.key === 'outcomes' || s.key === 'desc') {
        for (const raw of s.body) push(raw, s.title, null, 'desc', 'desc_phrase');
      } else if (s.key === 'textbook') {
        for (const raw of s.body) push(raw, s.title, null, 'textbook', 'textbook');
      } else if (s.key === 'prereq' || s.key === 'grading' || s.key === 'admin') {
        for (const raw of s.body) {
          for (const seg of segments(raw)) {
            for (const [g] of grams(seg)) {
              if (!kw.has(g)) kw.set(g, { k: g, kind: 'context', w: 0, sec: s.title, week: null, line: cut(seg, 96), src: doc.name });
            }
          }
        }
      }
    }
    // 没有 topics 段：先试「周次: 内容」大纲，再退到整篇当描述
    if (!secs.some((s) => s.key === 'topics')) {
      const outline = outlineTopics(doc.text);
      if (outline.length) {
        doc.hasTopics = true;
        for (const row of outline) push(row.text, '周次大纲', row.week, 'topic', 'topic_phrase');
      } else if (!secs.length) {
        for (const raw of lines.slice(1)) push(raw, '正文', null, 'desc', 'desc_phrase');
      }
    }
  });

  // 词表偏薄（只有描述、没有 topics）：把描述词抬到接近 topic 的档位，
  // 否则这类课的分永远够不到统一阈值
  if (!docs.some((d) => d.hasTopics)) {
    const top = Math.max(0, ...[...kw.values()]
      .filter((x) => x.w > 0 && x.kind !== 'title' && x.kind !== 'title_phrase' && x.kind !== 'code')
      .map((x) => x.w));
    if (top > 0 && top < KIND_W.topic_phrase) {
      const lift = Math.min(1.45, KIND_W.topic_phrase / top);
      if (lift > 1.05) {
        for (const x of kw.values()) {
          if (['desc', 'desc_phrase', 'textbook'].includes(x.kind)) x.w = Math.round(x.w * lift * 100) / 100;
        }
      }
    }
  }

  // 课程名自带词：比正文里的词更稳，压在 topic 之下、desc 之上
  for (const [g, n] of grams(title)) {
    add(g, n === 1 ? 'title' : 'title_phrase', n === 1 ? KIND_W.title : KIND_W.title_phrase,
      { sec: '课程名', week: null, line: title, src: '' });
  }

  const all = [...kw.values()];
  const scored = all.filter((x) => x.w > 0).sort((a, b) => b.w - a.w || a.k.localeCompare(b.k)).slice(0, MAX_KW);
  const ctx = all.filter((x) => x.w === 0).sort((a, b) => a.k.localeCompare(b.k)).slice(0, MAX_CTX);

  const count = (kinds) => scored.filter((x) => kinds.includes(x.kind)).length;
  return {
    code,
    title: title || folder,
    folder,
    sources: docs.map((d) => d.meta),
    sections: secTitles,
    keywords: [...scored, ...ctx].map((x) => ({ ...x, df: 1, w_eff: x.w })),
    stats: {
      keywords: scored.length,
      topics: count(['topic', 'topic_phrase']),
      desc: count(['desc', 'desc_phrase']),
      context: ctx.length,
      weeks: scored.filter((x) => x.week).length,
      chars: docs.reduce((s, d) => s + d.text.length, 0),
    },
  };
}

/* —— 发现 syllabus —— */
const RANK = /syllab|outline|大纲/i;

async function discover(cfg) {
  const base = path.join(expand(cfg.paths.onedrive), 'Courses');
  const out = new Map();
  for (const [code, folder] of Object.entries(cfg.courses || {})) {
    const root = path.join(base, folder);
    const hits = [];
    const walk = async (dir, depth) => {
      if (depth > 2) return;
      let ents = [];
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) {
        if (err.code !== 'ENOENT') record('syllabus.directory', err);
        return;
      }
      for (const e of ents) {
        if (e.name.startsWith('.') || e.name === 'Icon' || e.name === 'node_modules') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(p, depth + 1); continue; }
        if (!/\.(pdf|docx|txt|md)$/i.test(e.name) || !RANK.test(e.name)) continue;
        let st;
        try { st = await fs.promises.stat(p); } catch (_) { continue; }
        if (!st.size || st.blocks === 0) continue;          // 云占位符不碰
        let rank = 10 - depth;
        if (/previous|archive|old/i.test(p)) rank -= 6;
        if (/updated|final|latest|最新/i.test(e.name)) rank += 2;
        if (/\.pdf$/i.test(e.name)) rank += 1;
        hits.push({ path: p, name: e.name, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), rank });
      }
    };
    await walk(root, 0);
    hits.sort((a, b) => b.rank - a.rank);
    // 同一个文件在两层目录里各有一份副本时只算一次
    const seen = new Set();
    const uniq = hits.filter((h) => {
      const k = `${h.name}|${h.size}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // 有当年版本就不要翻出 Previous/ 里的旧版
    const fresh = uniq.filter((h) => h.rank >= 8);
    out.set(code, (fresh.length ? fresh : uniq).slice(0, 2));
  }
  return out;
}

class Syllabus {
  constructor(cfg) {
    this.cfg = cfg;
    this.index = null;
  }

  stamp(found) {
    const h = crypto.createHash('sha1');
    for (const [code, list] of [...found.entries()].sort()) {
      h.update(code);
      for (const f of list) h.update(`${f.path}:${f.size}:${f.mtime};`);
    }
    return h.digest('hex').slice(0, 16);
  }

  load() {
    this.index = json.loadCache(INDEX_FILE, (data) => {
      if (!json.object(data) || !json.object(data.courses)) throw new Error('Invalid syllabus index');
      return data.version === VERSION ? data : null;
    }, null, 'syllabus.cache.read');
    return this.index;
  }

  async stale() {
    if (!this.index) return true;
    let found;
    try { found = await discover(this.cfg); } catch (err) { record('syllabus.discover', err); return false; }
    return this.stamp(found) !== this.index.stamp;
  }

  async build({ onProgress } = {}) {
    const found = await discover(this.cfg);
    const courses = {};
    let i = 0;
    for (const [code, files] of found) {
      i += 1;
      const folder = this.cfg.courses[code];
      if (onProgress) onProgress(i, found.size, String(folder).split(' - ')[0]);
      const docs = [];
      for (const f of files) {
        let text = '';
        try { text = await extractText(f.path, 26000, 16); } catch (err) { record('syllabus.extract', err); }
        text = repair(String(text || ''));
        if (text.trim().length < 80) continue;
        docs.push({
          name: f.name,
          text,
          meta: {
            path: f.path, name: f.name, bytes: f.size, mtime: f.mtime,
            chars: text.length, method: text.length > 300 ? 'text-layer' : 'ocr',
          },
        });
      }
      if (!docs.length) {
        courses[code] = {
          code, title: folderTitle(code, folder), folder, sources: [], sections: [], keywords: [],
          stats: { keywords: 0, topics: 0, desc: 0, context: 0, weeks: 0, chars: 0 },
          missing: true,
        };
        continue;
      }
      courses[code] = buildCourse(code, folder, docs);
    }

    // 跨课程出现次数（df）→ 区分度折扣：到处都出现的词，权重自动降下来
    const df = new Map();
    for (const c of Object.values(courses)) {
      for (const k of c.keywords) if (k.w > 0) df.set(k.k, (df.get(k.k) || 0) + 1);
    }
    for (const c of Object.values(courses)) {
      for (const k of c.keywords) {
        k.df = df.get(k.k) || 1;
        k.w_eff = Math.round(k.w * (1 / (1 + 0.35 * (k.df - 1))) * 100) / 100;
      }
    }

    this.index = {
      version: VERSION,
      built_at: new Date().toISOString(),
      stamp: this.stamp(found),
      courses,
    };
    try {
      json.save(INDEX_FILE, this.index, undefined, { backup: false });
    } catch (err) { record('syllabus.cache.write', err); }
    return this.index;
  }
}

module.exports = { Syllabus, INDEX_FILE, normText, normWord, repair };
