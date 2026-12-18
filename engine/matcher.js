'use strict';
/**
 * 课程匹配：以 syllabus 关键词为唯一判定依据。
 *
 * 判定不是「像不像某门课」，而是逐条核对：
 *   文件正文里出现了 syllabus 的哪些关键词 → 每个词贡献多少分 → 是否过线。
 * 因此每一次判定都能还原成「词 → 出处（syllabus 的第几节/第几周）→ 权重」的对应表。
 */
const { moduleBinding } = require('./rust-core');
const { normText } = require('./syllabus');

const DEFAULT_THR = 6;
const MARGIN = 1.3;

/* 只要 syllabus 词表可用，就完全不用 rules.json 里的手写关键词 */
function profileFromSyllabus(code, c) {
  const kws = [];
  for (const k of c.keywords || []) {
    if (!k.w) continue;                       // w=0 的是 context，仅展示
    const cjk = /[\u4e00-\u9fff]/.test(k.k);
    kws.push({
      k: k.k, kind: k.kind, w: k.w, df: k.df || 1, eff: k.w_eff != null ? k.w_eff : k.w,
      sec: k.sec || '', week: k.week || null, src: k.src || '', line: k.line || '',
      cjk, needle: cjk ? k.k : ` ${k.k} `,
    });
  }
  const maxW = Math.max(0, ...kws.filter((x) => x.kind !== 'code').map((x) => x.eff));
  return {
    code,
    name: c.title || c.folder || code,
    folder: c.folder || '',
    missing: Boolean(c.missing) || !kws.length,
    kws,
    maxW,
    // 词表越薄，达标线按比例下调：薄词表的课不该因为词少就永远判不出来
    scale: Math.min(1, Math.max(0.72, maxW / 5.2)),
    synthetic: false,
  };
}

/* syllabus 缺失时的兜底：rules.json 里手写的课程名 + topics 关键词 */
function profileFromConfig(code, full, topics) {
  const kws = new Map();
  const put = (k, kind, w, sec) => {
    const key = normText(k);
    if (!key || kws.has(key)) return;
    const cjk = /[\u4e00-\u9fff]/.test(key);
    kws.set(key, {
      k: key, kind, w, df: 1, eff: w, sec, week: null, src: '', line: '',
      cjk, needle: cjk ? key : ` ${key} `,
    });
  };
  put(code, 'code', 8, '课程代码');
  const name = String(full || '').replace(new RegExp(code, 'g'), ' ');
  for (const t of name.toLowerCase().match(/[a-z]{4,}|[\u4e00-\u9fff]{2,}/g) || []) put(t, 'title', 2.6, '课程名');
  for (const kw of topics || []) put(kw, 'topic_phrase', 4.5, '配置关键词');
  const list = [...kws.values()];
  const maxW = Math.max(0, ...list.map((x) => x.eff));
  return {
    code, name: full || code, folder: full || '', missing: false,
    kws: list, maxW, scale: Math.min(1, Math.max(0.72, maxW / 5.2)), synthetic: true,
  };
}

class Matcher {
  constructor(cfg, index) {
    this.cfg = cfg;
    this.index = index && index.courses ? index : { courses: {} };
    this.threshold = Number(cfg.match_threshold || DEFAULT_THR);
    this.build();
  }

  build() {
    this.profiles = new Map();
    for (const [code, c] of Object.entries(this.index.courses)) {
      const p = profileFromSyllabus(code, c);
      if (!p.missing) this.profiles.set(code, p);
    }
    // syllabus 读不到的课，退回配置里的词，保证不会整门课消失
    const topics = this.cfg.topics || [];
    for (const topic of topics) {
      const code = topic.code;
      if (this.profiles.has(code)) continue;
      const full = (this.cfg.courses || {})[code] || code;
      this.profiles.set(code, profileFromConfig(code, full, topic.keywords));
    }
    for (const [code, full] of Object.entries(this.cfg.courses || {})) {
      if (this.profiles.has(code)) continue;
      this.profiles.set(code, profileFromConfig(code, full, []));
    }
    const { CourseLexicon } = moduleBinding();
    this.lexicon = new CourseLexicon(JSON.stringify([...this.profiles.values()]));
  }

  /** 重建（syllabus 索引更新后调用） */
  setIndex(index) {
    this.index = index && index.courses ? index : { courses: {} };
    this.build();
  }

  get size() { return this.profiles.size; }

  explain(text, opts = {}) {
    return JSON.parse(this.lexicon.explain(normText(text), this.threshold, opts.scope === 'name', Boolean(opts.loosen)));
  }

  /** 兼容旧调用：只要结论 */
  match(text, opts = {}) {
    const d = this.explain(text, opts);
    return d.accepted ? d : null;
  }

  /** 某门课的词表（UI 展示用） */
  profile(code) {
    const p = this.profiles.get(code);
    if (!p) return null;
    return {
      code: p.code, name: p.name, missing: p.missing, synthetic: p.synthetic,
      maxW: p.maxW, scale: p.scale,
      keywords: [...p.kws].sort((a, b) => b.eff - a.eff),
    };
  }
}

module.exports = { Matcher, DEFAULT_THR, MARGIN };
