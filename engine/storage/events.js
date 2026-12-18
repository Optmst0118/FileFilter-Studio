'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { SUPPORT } = require('./paths');

const file = path.join(SUPPORT, 'events.jsonl');
let limit = 1024 * 1024;
let copies = 3;
let lastEvent = '';
let lastAt = 0;

function configure(cfg) {
  limit = cfg.logging.max_bytes;
  copies = cfg.logging.files;
}

function record(event, err, level = 'error') {
  // Never forward messages, stack traces, subprocess output, or path arguments.
  const code = [err?.ffCode, err?.code].find((v) => typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(v));
  const key = event + ':' + code;
  if (key === lastEvent && Date.now() - lastAt < 5000) return;
  lastEvent = key;
  lastAt = Date.now();
  const line = JSON.stringify({ at: new Date().toISOString(), level, event, code: code || 'UNKNOWN' }) + '\n';
  try {
    fs.mkdirSync(SUPPORT, { recursive: true, mode: 0o700 });
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) + Buffer.byteLength(line) > limit) {
      fs.rmSync(file + '.' + (copies - 1), { force: true });
      for (let i = copies - 2; i >= 0; i -= 1) {
        const prev = i === 0 ? file : file + '.' + i;
        if (fs.existsSync(prev)) fs.renameSync(prev, file + '.' + (i + 1));
      }
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch (_) {
    process.stderr.write(line);
  }
}

module.exports = { configure, record, file };
