'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getSystemErrorName } = require('node:util');
const { moduleBinding } = require('../rust-core');
const { record } = require('./events');

function checkIo(error, operation) {
  if (!error) return;
  const code = getSystemErrorName(-error);
  throw Object.assign(new Error(operation + '失败（' + code + '）'), { code });
}

function syncDir(dir) {
  checkIo(moduleBinding().syncDir(dir), '同步目录');
}

function writeFile(file, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  checkIo(moduleBinding().writeAtomic(file, bytes), '写入');
}

function parse(raw, file) {
  try { return JSON.parse(raw); } catch (err) {
    const where = /position (\d+)/.exec(err.message)?.[1];
    const error = new Error(path.basename(file) + '：JSON 格式错误' + (where ? '（位置 ' + where + '）' : ''));
    error.ffCode = 'INVALID_JSON';
    throw error;
  }
}

function read(file, validate = (v) => v) {
  return validate(parse(fs.readFileSync(file, 'utf8'), file));
}

function save(file, data, validate = (v) => v, { backup = true } = {}) {
  validate(data);
  const raw = JSON.stringify(data, null, 2) + '\n';
  let old;
  try { old = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (old === raw) return;
  if (backup && old !== undefined) {
    validate(parse(old, file));
    writeFile(file + '.bak', old);
  } else if (backup && !fs.existsSync(file + '.bak')) {
    writeFile(file + '.bak', raw);
  }
  writeFile(file, raw);
}

function load(file, { validate, create, event, onRecovery = () => {}, preserveInvalid = false }) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = validate(parse(raw, file));
    if (!fs.existsSync(file + '.bak')) writeFile(file + '.bak', raw);
    return data;
  } catch (err) {
    if (preserveInvalid && err.code !== 'ENOENT') throw err;
    let recovered;
    try { recovered = read(file + '.bak', validate); } catch (backupErr) {
      if (err.code === 'ENOENT' && backupErr.code === 'ENOENT' && create) {
        const value = create();
        save(file, value, validate);
        return value;
      }
      throw new Error(path.basename(file) + ' 无法读取：' + (err.message || '备份不可用'), { cause: err });
    }
    if (err.code !== 'ENOENT') {
      writeFile(file + '.damaged-' + randomUUID(), fs.readFileSync(file));
    }
    save(file, recovered, validate, { backup: false });
    record(event, { ffCode: 'BACKUP_RESTORED' }, 'warn');
    onRecovery(path.basename(file));
    return recovered;
  }
}

function object(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function loadCache(file, validate, fallback, event) {
  try { return read(file, validate); } catch (err) {
    if (err.code !== 'ENOENT') record(event, err, 'warn');
    return fallback;
  }
}

module.exports = { syncDir, writeFile, read, save, load, object, loadCache };
