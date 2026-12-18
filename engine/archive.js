'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const events = require('./storage/events');
const files = require('./transfer');
const { moduleBinding } = require('./rust-core');
const { isICloudDrivePath } = require('./storage/paths');

const VERSION = 2;
function receiptDate(name, created, mtime) {
  const recorded = Date.parse(created);
  if (Number.isFinite(recorded)) return recorded;
  const stamp = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  return stamp ? new Date(+stamp[1], +stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]).getTime() : mtime;
}

const dateId = () => {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-'
    + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + randomUUID().replace(/-/g, '').slice(0, 12);
};

class Archive {
  constructor(engine, trash) {
    this.engine = engine;
    this.trash = trash;
    this.previews = new Map();
  }

  get dir() { return path.resolve(this.engine.expand(this.engine.cfg.paths.receipts)); }
  get guards() { return this.engine.cfg.guards; }

  list() {
    try {
      return moduleBinding().receiptNames(this.dir);
    } catch (err) {
      if (err.code !== 'ENOENT') events.record('receipt.list', err);
      return [];
    }
  }

  read(file) {
    try {
      return JSON.parse(moduleBinding().readReceipt(this.dir, file));
    } catch (_) {
      throw files.issue('INVALID_RECEIPT', '凭据文件无效');
    }
  }

  persist(file, data) {
    moduleBinding().writeReceipt(this.dir, file, JSON.stringify(data, null, 2) + '\n');
  }

  projectReceipts(history) {
    const event = history ? 'receipt.history' : 'receipt.read';
    try {
      const { records, invalid } = JSON.parse(moduleBinding().receiptProjection(this.dir, history));
      if (invalid) events.record(event, { ffCode: 'INVALID_RECEIPT' }, 'warn');
      return records;
    } catch (err) {
      events.record(event, err);
      return [];
    }
  }

  summaries() {
    return this.projectReceipts(false).map(({ mtime, created_at, ...summary }) => {
      const date = receiptDate(summary.name, created_at, mtime);
      return { ...summary, date, when: new Date(date).toLocaleString('zh-CN', { hour12: false }) };
    });
  }

  detail(file) {
    const { items } = this.read(file);
    return items.map((item, index) => {
      const trash = ['trash', 'maintenance'].includes(item.kind) || /trashed$/.test(item.status);
      const moved = ['moved', 'conflict_renamed', 'maintenance_moved'].includes(item.status);
      const trashed = ['trashed', 'maintenance_trashed'].includes(item.status);
      const destination = path.isAbsolute(item.dst) ? item.dst : null;
      let exists = false;
      if (destination && (moved || trashed)) {
        try { exists = Boolean(files.stat(destination)); } catch (_) { /* Volume unavailable. */ }
      }
      return { index, name: path.basename(item.src), source: item.src, destination, trash,
        status: item.status, bytes: item.bytes, restoredTo: item.restored_to,
        restorable: exists && (moved || (trashed && Boolean(item.placed?.sig))),
        reason: item.reason || ((moved || trashed) && !exists
          ? (destination ? '文件已移动或当前位置不可用' : '旧记录未保存废纸篓位置') : null) };
    });
  }

  history() {
    return this.projectReceipts(true).flatMap(({ name, created_at, mtime, items }) => {
      const date = receiptDate(name, created_at, mtime);
      return items.map((item) => ({ date, ...item }));
    });
  }

  matchedTarget(row) {
    if (row.state === 'skipped' || row.state === 'held') return null;
    const dest = row.assigned ? row.dest : row.adopted ? row.suggestion : null;
    return this.engine.destinationFor({ dest }, row.path);
  }

  build(rows, { immediate = false } = {}) {
    const used = new Set();
    const watched = new Set(this.engine.watchDirs());
    const targets = immediate
      ? rows.flatMap((r) => {
        const dest = this.matchedTarget(r);
        return dest ? [{ row: r, dest, kind: r.assigned ? 'matched_assigned' : 'matched_suggested' }] : [];
      })
      : rows.filter((r) => ['due', 'due_bin'].includes(r.dueState || r.state))
        .map((r) => ({ row: r, dest: r.dest, kind: r.dueState || r.state }));
    return targets.map(({ row: r, dest, kind }) => {
      const rec = this.engine.state.files[r.path];
      const base = { src: r.path, dst: dest, targetDir: dest, kind, rule: r.rule, record: JSON.stringify(rec) };
      try {
        if (!rec || !watched.has(path.dirname(r.path)) || watched.has(r.path) || watched.has(dest)) throw files.issue('STALE_SCAN', '扫描结果已变化');
        if (!this.engine.destinationGroup(dest)) throw files.issue('COURSE_REQUIRED', '请选择对应课程下的作业文件夹');
        const assigned = kind === 'due' || kind === 'matched_assigned';
        const pinned = this.engine.destinationGroup(rec.assigned) ? rec.assigned : null;
        if (assigned ? pinned !== dest : pinned) {
          throw files.issue('STALE_SCAN', '分配已变化，请先刷新');
        }
        if (r.state === 'cloud') {
          return { ...base, status: 'download', cloud: this.engine.prepareCloudMove(r.path, dest, r.scanIdentity) };
        }
        const st = files.stat(r.path);
        if (!st || (st.isDirectory() ? 0 : st.size) !== rec.size || Math.floor(st.mtimeMs / 1000) !== rec.mtime
          || (r.scanIdentity && r.scanIdentity !== this.engine.scanIdentity(st))) {
          throw files.issue('STALE_SCAN', '源文件已变化，请先刷新');
        }
        const guard = this.engine.guard(r.path, st);
        if (guard) throw files.issue('PROTECTED_SOURCE', guard);
        try {
          return { ...base, ...files.planMove(r.path, path.resolve(dest), used, this.guards) };
        } catch (error) {
          if (error.ffCode !== 'PLACEHOLDER' || !r.is_dir || !isICloudDrivePath(r.path)) throw error;
          return { ...base, status: 'download', cloud: this.engine.prepareCloudMove(r.path, dest, r.scanIdentity) };
        }
      } catch (err) {
        return { ...base, status: 'blocked', blockedCloud: r.state === 'cloud', reason: files.failure(err), bytes: r.size };
      }
    });
  }

  scope(rows, source) {
    return source ? rows.filter((r) => path.dirname(r.path) === source) : rows;
  }

  preview(rows, source) {
    this.prunePreviews();
    const token = randomUUID();
    const items = this.build(this.scope(rows, source));
    this.previews.set(token, { items, source, until: Date.now() + 5 * 60 * 1000, cfg: JSON.stringify(this.engine.cfg) });
    return { token, items: items.map(({ src, dst, status, kind, reason, crossVolume }) => ({ src, dst, status, kind, reason, crossVolume })) };
  }

  prunePreviews() {
    for (const [token, p] of this.previews) if (p.until <= Date.now()) this.previews.delete(token);
  }

  reviewing() { this.prunePreviews(); return this.previews.size > 0; }
  cancel(token) { this.previews.delete(token); }

  takePreview(token, rows) {
    this.prunePreviews();
    const p = this.previews.get(token);
    this.cancel(token);
    if (!p || p.cfg !== JSON.stringify(this.engine.cfg) || JSON.stringify(p.items) !== JSON.stringify(this.build(this.scope(rows, p.source)))) {
      throw files.issue('STALE_PREVIEW', '归档清单已变化，请重新预览');
    }
    return p.items;
  }

  async confirm(token, rows, onProgress) {
    return this.execute(this.takePreview(token, rows), onProgress);
  }

  readyPlans(plans) {
    const needsDownload = plans.some((plan) => plan.cloud);
    const used = new Set(plans.filter((plan) => !plan.cloud && plan.status !== 'blocked')
      .map((plan) => plan.dst.normalize('NFC').toLowerCase()));
    if (plans.some((plan) => plan.blockedCloud)) {
      throw files.issue('STALE_SCAN', '有云端项目暂时无法归档，本批文件仍在原位');
    }
    return plans.map((plan) => {
      if (!needsDownload || plan.status === 'blocked') return plan;
      const row = this.engine.lastRows.find((item) => item.path === plan.src);
      const record = this.engine.state.files[plan.src];
      const assigned = ['due', 'matched_assigned'].includes(plan.kind);
      const pinned = this.engine.destinationGroup(record?.assigned) ? record.assigned : null;
      if (['held', 'skipped'].includes(row?.state) || (assigned ? pinned !== plan.targetDir : pinned
        || (plan.kind === 'matched_suggested' && (record?.ignore_suggestion || this.matchedTarget(row || {}) !== plan.targetDir)))) {
        throw files.issue('STALE_SCAN', '下载期间归档去向已变化，请重试');
      }
      if (!plan.cloud) {
        const parent = files.directory(plan.targetDir, this.guards);
        const parentStat = files.stat(parent);
        if (parent !== plan.parent || String(parentStat?.ino) !== plan.parentInode || parentStat?.dev !== plan.parentDev
          || files.snapshot(plan.src, this.guards).sig !== plan.from.sig) {
          throw files.issue('STALE_SCAN', '下载期间本地文件或去向已变化，请重试');
        }
        return plan;
      }
      return this.engine.planDownloadedCloudMove(plan.cloud, used, plan.kind);
    });
  }

  open(items) {
    files.directory(this.dir, this.guards);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, dateId() + '_分流.json');
    const data = { version: VERSION, created_at: new Date().toISOString(), items };
    const persist = () => this.persist(file, data);
    persist();
    return { file, data, persist };
  }

  host(event, onProgress) {
    return async ({ progress, trash, failureCode }) => {
      if (failureCode) {
        const error = files.translate(new Error(failureCode));
        events.record(event, error);
        return { failure: files.failure(error) };
      }
      try {
        if (progress) onProgress?.(progress.done, progress.total, progress.name);
        if (trash) {
          const location = await this.trash(trash);
          return typeof location === 'string' ? { trashPath: location } : {};
        }
        return {};
      } catch (error) {
        if (trash) events.record(event, error);
        return { failure: progress ? error.message : files.failure(error) };
      }
    };
  }

  async execute(plans, onProgress) {
    if (!plans.length) return { count: 0, failed: 0, receipt: null };
    if (plans.some((plan) => plan.cloud)) throw files.issue('PLACEHOLDER', '归档前需要完成 iCloud 下载');
    const file = path.join(this.dir, dateId() + '_分流.json');
    const { completed, failed, moved, reason, blocked, csvError, fatal } = await moduleBinding().executeArchive(
      this.dir, file, new Date().toISOString(), JSON.stringify(plans), this.guards, Boolean(this.trash), Boolean(onProgress), this.host('archive.move', onProgress));
    for (const source of completed) delete this.engine.state.files[source];
    if (blocked) events.record('archive.blocked', { ffCode: 'PROTECTED_OR_CHANGED' }, 'warn');
    if (csvError) events.record('receipt.csv');
    this.engine.saveState();
    if (fatal) throw new Error(fatal);
    return { count: completed.length, failed, moved, reason, receipt: file };
  }

  recover() {
    let changed = false;
    for (const name of this.list()) {
      const file = path.join(this.dir, name);
      try {
        const result = moduleBinding().recoverReceipt(this.dir, file, this.guards);
        if (!result.changed) continue;
        if (result.csvError) events.record('receipt.csv');
        changed = true;
        events.record('receipt.recovery', { ffCode: 'INTERRUPTED_OPERATION' }, 'warn');
      } catch (err) {
        events.record('receipt.recovery', err);
        changed = true;
      }
    }
    return changed;
  }

  async rollback(file, item) {
    if (item != null && (!Number.isInteger(item) || item < 0 || item > 0xffffffff)) {
      throw files.issue('INVALID_RECEIPT', '凭据项目无效');
    }
    const { ok, fail, errors, csvError } = await moduleBinding().rollbackArchive(
      this.dir, file, this.guards, this.engine.watchDirs(), Boolean(this.trash), item, this.host('receipt.rollback'));
    if (csvError) events.record('receipt.csv');
    return { ok, fail, errors };
  }

  async trashItems(paths, { maintenance = false } = {}) {
    if (!this.trash) throw files.issue('TRASH_UNAVAILABLE', 'macOS 废纸篓不可用');
    if (!paths.length) return { count: 0, failed: 0, removedDs: 0, removedDirs: 0, receipt: null };
    const file = path.join(this.dir, dateId() + '_分流.json');
    const { completed, failed, removedDs, removedDirs, csvError, fatal } = await moduleBinding().executeTrash({
      dir: this.dir, file, createdAt: new Date().toISOString(), paths, watch: this.engine.watchDirs(), guards: this.guards, maintenance,
    }, this.host(maintenance ? 'maintenance.trash' : 'file.trash'));
    for (const source of completed) delete this.engine.state.files[source];
    if (csvError) events.record('receipt.csv');
    this.engine.saveState();
    if (fatal) throw new Error(fatal);
    return { count: completed.length, failed, removedDs, removedDirs, receipt: file };
  }
}

module.exports = { Archive };
