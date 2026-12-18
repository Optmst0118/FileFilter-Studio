'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { getSystemErrorName } = require('node:util');
const rust = require('./rust-core');

function issue(code, message) { return Object.assign(new Error(message), { ffCode: code }); }
function stat(p) { return fs.lstatSync(p, { throwIfNoEntry: false }); }
function within(p, root) { return p === root || p.startsWith(root === '/' ? '/' : root + path.sep); }
const protectedPackages = ['.app', '.vst3', '.component', '.bundle', '.framework', '.pkg',
  '.vst', '.aaxplugin', '.photoslibrary', '.logicx', '.fcpbundle'];

function isProtectedPackage(file, guards) {
  const configured = guards?.skip_suffix || [];
  return file.toLowerCase().split(path.sep).some((part) =>
    protectedPackages.some((suffix) => part.endsWith(suffix))
    || configured.some((suffix) => part.endsWith(suffix.toLowerCase())));
}

function validatePath(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.resolve(p) !== p || p === '/') {
    throw issue('UNSAFE_PATH', '路径无效');
  }
}

const pathErrors = {
  UNSAFE_PATH: '路径无效',
  SAME_DESTINATION: '目标与来源重叠',
  FILE_CHANGED: '文件已变化，请重新预览',
  TARGET_OCCUPIED: '目标已被占用，请重新预览',
  TARGET_CHANGED: '目标目录已变化，请重新预览',
  UNSUPPORTED_VOLUME: '此卷不支持安全搬运，原文件已保留',
  PLACED_CHANGED: '目标文件已变化，已停止搬运',
  TRASH_UNAVAILABLE: '跨卷搬运需要 macOS 废纸篓可用',
  COPY_MISMATCH: '复制校验失败，原文件已保留',
  COPY_FAILED: '无法复制文件，原文件已保留',
  ROLLBACK_SAME_PATH: '来源和去向相同',
  ARCHIVE_CHANGED: '归档文件已变化或不存在',
  WATCH_DIR: '无法移动监视文件夹',
  TRASH_WATCH_DIR: '无法丢弃监视文件夹',
  MAINTENANCE_CHANGED: '清理对象已变化',
  PROTECTED_PATH: '路径包含受保护目录',
  CLOUD_UNAVAILABLE: '云盘目录未挂载',
  UNSAFE_PARENT: '上级路径不是普通目录',
  MISSING: '文件已不存在',
  UNSAFE_TYPE: '不搬动链接或特殊文件',
  PLACEHOLDER: '文件未下载到本机',
  PROTECTED_PACKAGE: '路径包含应用包或资源库',
  UNFINISHED: '路径包含未完成的下载',
};

function translate(error) {
  const code = error.message;
  const aliases = { TARGET_OCCUPIED: 'TARGET_CHANGED', PLACED_CHANGED: 'TARGET_CHANGED', ROLLBACK_SAME_PATH: 'INVALID_RECEIPT', TRASH_WATCH_DIR: 'WATCH_DIR' };
  if (Object.hasOwn(pathErrors, code)) return issue(aliases[code] || code, pathErrors[code]);
  if (/^IO:\d+$/.test(code)) error.code = getSystemErrorName(-Number(code.slice(3)));
  return error;
}

function verifyWith(check, p, guards = {}) {
  try {
    return rust.moduleBinding()[check](p, guards);
  } catch (error) {
    throw translate(error);
  }
}

function directory(p, guards) {
  if (p === '/') return p;
  validatePath(p);
  return verifyWith('checkedDirectory', p, guards);
}

function snapshot(p, guards) {
  return verifyWith('fingerprint', p, guards);
}

function matches(a, b) { return a && b && a.sig === b.sig; }
function uniquePath(p, used, suffix) {
  const ext = path.extname(p);
  const stem = p.slice(0, p.length - ext.length);
  const key = (v) => v.normalize('NFC').toLowerCase();
  let dst = p;
  for (let i = 2; stat(dst) || used.has(key(dst)); i += 1) dst = stem + suffix(i) + ext;
  used.add(key(dst));
  return dst;
}

function planMove(src, dir, used, guards) {
  validatePath(src);
  validatePath(dir);
  if (dir === path.dirname(src) || within(dir, src)) throw issue('SAME_DESTINATION', '目标与来源重叠');
  directory(path.dirname(src), guards);
  const parent = directory(dir, guards);
  const from = snapshot(src, guards);
  const name = path.join(dir, path.basename(src));
  const dst = uniquePath(name, used, (i) => '_v' + i);
  return { src, dst, from, status: name === dst ? 'planned' : 'conflict_renamed',
    crossVolume: from.dev !== stat(parent).dev, bytes: from.bytes,
    parent, parentInode: String(stat(parent).ino), parentDev: stat(parent).dev };
}

async function move(item, update, { guards = {}, trash } = {}) {
  let hostError;
  const dispatch = async ({ journal, trash: retire }) => {
    try {
      if (journal) update(journal);
      else await trash(retire);
      return true;
    } catch (error) {
      hostError = error;
      return false;
    }
  };
  try {
    return await rust.moduleBinding().executeMove(item, guards, Boolean(trash), dispatch);
  } catch (error) {
    throw hostError || translate(error);
  }
}

function failure(err) {
  return err.ffCode ? err.message : '文件操作失败' + (err.code && /^[A-Z_]+$/.test(err.code) ? '（' + err.code + '）' : '');
}

module.exports = { stat, within, validatePath, directory, snapshot, planMove, uniquePath, move, issue, failure, translate, isProtectedPackage };
