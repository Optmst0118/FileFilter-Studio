'use strict';
const { isAbsolute } = require('node:path');
const { RULES, STUDIO, SUPPORT } = require('./paths');
const json = require('./json');
const defaults = require('../default-config.json');

const SCHEMA = 1;
const nested = ['paths', 'guards', 'maintenance', 'semantic', 'logging'];
const base = { ...defaults, schema_version: SCHEMA, logging: { max_bytes: 1048576, files: 4 },
  ...(STUDIO ? { auto_archive: false, paths: { ...defaults.paths, receipts: SUPPORT + '/归档记录' } } : {}) };
function check(condition, field, expected) {
  if (!condition) {
    const error = new Error('rules.json · ' + field + '：' + expected);
    error.ffCode = 'INVALID_CONFIG';
    throw error;
  }
}
function str(v) { return typeof v === 'string' && v.trim() !== '' && !v.includes('\0'); }
function strings(v) { return Array.isArray(v) && v.every(str); }
function number(v, min = 0, max = Infinity) { return Number.isFinite(v) && v >= min && v <= max; }
function location(v, placeholders = []) {
  if (!str(v)) return false;
  const t = v.replace(/\{([^{}]+)\}/g, (match, name) => placeholders.includes(name) ? '/' : match);
  return !/[{}]/.test(t) && (isAbsolute(t) || t.startsWith('~/')) && !v.split('/').includes('..');
}
const roots = ['workspace', 'library', 'inbox', 'receipts', 'onedrive'];
const subs = [...roots, 'year', 'yyyy', 'yy', 'month', 'yyyymm', 'yyyymmdd', 'term'];

function normalize(raw) {
  check(json.object(raw), '根节点', '需要对象');
  check(raw.schema_version === undefined || raw.schema_version === SCHEMA, 'schema_version', '不支持此版本');
  check(raw.version === undefined || raw.version === 1, 'version', '不支持此旧版版本号');
  for (const field of ['watch_dirs', 'paths', 'rules', 'default_dest']) {
    check(Object.hasOwn(raw, field), field, '缺少必填字段');
  }
  for (const key of nested) {
    if (Object.hasOwn(raw, key)) check(json.object(raw[key]), key, '需要对象');
  }
  for (const key of roots) check(location(raw.paths[key]), 'paths.' + key, '需要绝对路径或 ~/ 路径');
  const cfg = { ...base, ...raw, schema_version: SCHEMA };
  for (const key of nested) cfg[key] = { ...base[key], ...raw[key] };
  check(strings(cfg.watch_dirs) && cfg.watch_dirs.length && cfg.watch_dirs.every((v) => location(v)), 'watch_dirs', '需要至少一个有效的绝对路径');
  if (cfg.paths.pending_bin !== undefined) check(location(cfg.paths.pending_bin, subs), 'paths.pending_bin', '目标路径无效');
  check(location(cfg.default_dest, subs), 'default_dest', '目标路径无效');
  for (const [key, lo, hi] of [['staging_days', 0, 3650], ['min_age_seconds', 0, 86400], ['tick_seconds', 1, 86400],
    ['staging_warn_count', 0, Infinity], ['match_threshold', 0.1, Infinity]]) {
    check(number(cfg[key], lo, hi), key, '数值超出允许范围');
  }
  for (const key of ['auto_archive', 'auto_adopt', 'content_match']) {
    if (cfg[key] !== undefined) check(typeof cfg[key] === 'boolean', key, '需要布尔值');
  }
  for (const [key, value] of Object.entries(base.guards)) {
    const v = cfg.guards[key];
    check(Array.isArray(value) ? strings(v) : typeof value === 'boolean' ? typeof v === 'boolean' : number(v), 'guards.' + key, '类型无效');
  }
  for (const [key, value] of Object.entries(base.maintenance)) {
    const v = cfg.maintenance[key];
    check(typeof value === 'boolean' ? typeof v === 'boolean' : number(v), 'maintenance.' + key, '类型无效');
  }
  for (const [key, value] of Object.entries(base.semantic)) {
    const v = cfg.semantic[key];
    check(typeof value === 'boolean' ? typeof v === 'boolean' : number(v, 0, key.endsWith('_sim') ? 1 : Infinity), 'semantic.' + key, '类型或范围无效');
  }
  check(Number.isInteger(cfg.logging.max_bytes) && number(cfg.logging.max_bytes, 4096, 10485760), 'logging.max_bytes', '需要 4096 到 10485760 的整数');
  check(Number.isInteger(cfg.logging.files) && number(cfg.logging.files, 2, 10), 'logging.files', '需要 2 到 10 的整数');
  check(json.object(cfg.courses) && Object.values(cfg.courses).every((v) => str(v) && !/[\\/]/.test(v) && !['.', '..'].includes(v)), 'courses', '需要课程代码到文件夹名的映射');
  check(Array.isArray(cfg.rules), 'rules', '需要数组');
  const ids = new Set();
  for (const [i, rule] of cfg.rules.entries()) {
    const p = 'rules[' + i + ']';
    check(json.object(rule), p, '需要对象');
    check(str(rule.id) && !ids.has(rule.id), p + '.id', '需要唯一名称');
    ids.add(rule.id);
    check(location(rule.dest, [...subs, 'course', 'project']), p + '.dest', '目标路径无效');
    check(rule.priority === undefined || Number.isFinite(rule.priority), p + '.priority', '需要数值');
    check(rule.stage_days == null || number(rule.stage_days, 0, 3650), p + '.stage_days', '暂存天数无效');
    check(rule.note === undefined || typeof rule.note === 'string', p + '.note', '需要文本');
    if (rule.match === undefined) continue;
    check(json.object(rule.match), p + '.match', '需要对象');
    for (const k of ['ext', 'name_any']) if (k in rule.match) check(strings(rule.match[k]), p + '.match.' + k, '需要文本数组');
    for (const k of ['size_min', 'size_max']) if (k in rule.match) check(number(rule.match[k]), p + '.match.' + k, '需要非负数');
    if (rule.match.size_min !== undefined && rule.match.size_max !== undefined) {
      check(rule.match.size_min <= rule.match.size_max, p + '.match.size_max', '不能小于 size_min');
    }
    if ('name_regex' in rule.match) {
      check(typeof rule.match.name_regex === 'string', p + '.match.name_regex', '需要文本');
      try { new RegExp(rule.match.name_regex, 'i'); } catch (_) { check(false, p + '.match.name_regex', '正则表达式无效'); }
    }
  }
  return cfg;
}

function loadConfig(onRecovery) {
  const cfg = json.load(RULES, { validate: normalize, create: () => base, onRecovery, event: 'config.recovery', preserveInvalid: true });
  if (json.read(RULES).schema_version === undefined) {
    json.save(RULES, cfg, normalize);
  }
  return cfg;
}

function saveConfig(cfg) {
  const next = normalize(cfg);
  json.save(RULES, next, normalize);
  return next;
}

module.exports = { loadConfig, saveConfig, normalize };
