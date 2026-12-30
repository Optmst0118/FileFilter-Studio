'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test, after } = require('node:test');

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'filefilter-test-'));
process.env.HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const { Engine, STATE, SUPPORT, RULES } = require('../engine/core');
const { extractText } = require('../engine/text');
const { record } = require('../engine/storage/events');
const { planMove, move, snapshot } = require('../engine/transfer');
const defaults = require('../engine/default-config.json');

const write = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, v); return p; };
const read = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));

function fixture() {
  fs.rmSync(home, { recursive: true, force: true });
  const downloads = path.join(home, 'Downloads');
  const dest = path.join(home, 'Destination');
  const bin = path.join(home, 'Pending');
  const trash = path.join(home, 'Trash');
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(trash, { recursive: true });
  const cfg = { ...defaults, version: undefined, staging_days: 0, min_age_seconds: 0, courses: {}, content_match: false,
    semantic: { enabled: false }, paths: { ...defaults.paths, pending_bin: bin }, maintenance: { empty_dir_min_age_days: 0 } };
  write(RULES, JSON.stringify(cfg));
  const oldRules = read(RULES);
  const trashItem = async (p) => fs.renameSync(p, path.join(trash, path.basename(p)));
  return { downloads, dest, bin, trash, oldRules, trashItem, engine: new Engine({ trash: trashItem }) };
}

test('automatic archiving requires an explicit opt-in, including missing legacy settings', () => {
  const {engine} = fixture();
  assert.equal(engine.autoArchive, false);
  delete engine.cfg.auto_archive;
  assert.equal(engine.autoArchive, false);
  engine.saveConfig({ auto_archive: true });
  assert.equal(engine.autoArchive, true);
});

test('dry-run is read-only; both due classes move and a collision preserves both versions', async () => {
  const { engine, downloads, dest, bin } = fixture();
  const src = write(path.join(downloads, 'assigned.txt'), 'file-A');
  const unassigned = write(path.join(downloads, 'unassigned.txt'), 'file-B');
  const clash = write(path.join(dest, 'assigned.txt'), 'file-A');
  await engine.scan();
  await engine.assign(src, dest);
  await engine.scan();
  const before = read(STATE);
  const { items, token } = engine.archivePreview();
  assert.equal(read(STATE), before);
  assert.deepEqual(fs.readdirSync(downloads).sort(), ['assigned.txt', 'unassigned.txt']);
  assert.equal(fs.existsSync(bin), false);
  assert.equal(fs.existsSync(engine.receiptsDir()), false);
  assert.deepEqual(items.map((p) => [p.kind, p.status]), [['due', 'conflict_renamed'], ['due_bin', 'planned']]);
  assert.equal(await engine.autoArchiveDue(engine.lastRows), null);
  const out = await engine.confirmArchive(token);
  assert.equal(out.count, 2);
  assert.equal(out.failed, 0);
  assert.equal(read(clash), 'file-A');
  assert.equal(read(path.join(dest, 'assigned_v2.txt')), 'file-A');
  assert.equal(read(path.join(bin, 'unassigned.txt')), 'file-B');
  const receipt = readJson(out.receipt);
  assert.equal(receipt.version, 2);
  assert.deepEqual(receipt.items.map((it) => it.status), ['conflict_renamed', 'moved']);

  write(src, 'another file');
  write(path.join(downloads, 'assigned_restored.txt'), 'already used');
  assert.equal((await engine.rollback(out.receipt)).ok, 2);
  assert.equal(read(src), 'another file');
  assert.equal(read(path.join(downloads, 'assigned_restored2.txt')), 'file-A');
  assert.equal(read(unassigned), 'file-B');
  assert.equal((await engine.rollback(out.receipt)).ok, 0);
});

test('changes to source, target or rules invalidate the preview without moving anything', async () => {
  const { engine, downloads, bin } = fixture();
  const src = write(path.join(downloads, 'pending.txt'), 'original');
  await engine.scan();
  const p1 = engine.archivePreview();
  write(src, 'different');
  await assert.rejects(() => engine.confirmArchive(p1.token), { ffCode: 'STALE_PREVIEW' });
  await engine.scan();
  const p2 = engine.archivePreview();
  const newTarget = write(path.join(bin, 'pending.txt'), 'intervening target');
  await assert.rejects(() => engine.confirmArchive(p2.token), { ffCode: 'STALE_PREVIEW' });
  const p3 = engine.archivePreview();
  write(RULES, read(RULES) + '\n');
  await assert.rejects(() => engine.confirmArchive(p3.token), { ffCode: 'CONFIG_CHANGED' });
  assert.equal(read(src), 'different');
  assert.equal(read(newTarget), 'intervening target');
  assert.equal(engine.listReceipts().length, 0);
});

test('archive batch records a late collision and continues, then restores without overwriting', async () => {
  const { engine, downloads } = fixture();
  write(path.join(downloads, 'one.txt'), 'one');
  write(path.join(downloads, 'two.txt'), 'two');
  await engine.scan();
  const preview = engine.archivePreview();
  const [first, second] = preview.items;
  const original = read(first.src);
  const archived = read(second.src);
  const progress = [];
  const report = await engine.confirmArchive(preview.token, (done, total, name) => {
    progress.push([done, total, name]);
    if (done === 1) write(first.dst, 'new occupant');
  });

  assert.deepEqual(progress, [
    [1, 2, path.basename(first.src)], [2, 2, path.basename(second.src)],
  ]);
  assert.deepEqual(report.moved, [{ src: second.src, dst: second.dst }]);
  assert.equal(report.failed, 1);
  assert.equal(read(first.src), original);
  assert.equal(read(first.dst), 'new occupant');
  assert.equal(read(second.dst), archived);
  assert.deepEqual(readJson(report.receipt).items.map((it) => it.status), ['failed', 'moved']);
  assert.ok(read(report.receipt.replace(/\.json$/, '.csv')).startsWith('\ufeff原路径,新路径,字节,状态\n'));
  assert.ok(engine.state.files[first.src]);
  assert.equal(engine.state.files[second.src], undefined);

  const secondParsed = path.parse(second.src);
  const restored = path.join(secondParsed.dir, secondParsed.name + '_restored2' + secondParsed.ext);
  write(second.src, 'new source occupant');
  write(path.join(secondParsed.dir, secondParsed.name + '_restored' + secondParsed.ext), 'earlier restored file');
  assert.deepEqual(await engine.rollback(report.receipt), { ok: 1, fail: 0, errors: [] });
  assert.equal(read(second.src), 'new source occupant');
  assert.equal(read(restored), archived);
  assert.equal(readJson(report.receipt).items[1].restored_to, restored);
});

test('a stopped batch keeps completed moves and recovers the queued file on restart', async () => {
  const { engine, downloads } = fixture();
  write(path.join(downloads, 'completed.txt'), 'completed');
  write(path.join(downloads, 'queued.txt'), 'queued');
  await engine.scan();
  const preview = engine.archivePreview();
  const [first, second] = preview.items;
  await assert.rejects(() => engine.confirmArchive(preview.token, (done) => {
    if (done === 2) throw new Error('interrupted before next file');
  }), /interrupted before next file/);
  const [receipt] = engine.listReceipts();
  assert.deepEqual(readJson(receipt.file).items.map((it) => it.status), ['moved', 'queued']);
  assert.ok(fs.existsSync(first.dst));
  assert.ok(fs.existsSync(second.src));
  assert.equal(engine.state.files[first.src], undefined);

  const restarted = new Engine();
  assert.ok(restarted.recoveries.includes('归档凭据'));
  assert.deepEqual(readJson(receipt.file).items.map((it) => it.status), ['moved', 'interrupted']);
  assert.ok(fs.existsSync(second.src));
});

test('automatic archiving uses the same plan; rollback refuses modified destinations', async () => {
  const { engine, downloads, bin } = fixture();
  engine.saveConfig({ auto_archive: true });
  const src = write(path.join(downloads, 'timed.txt'), 'original');
  const out = await engine.autoArchiveDue(await engine.scan());
  assert.equal(out.count, 1);
  assert.equal(fs.existsSync(src), false);
  write(path.join(bin, 'timed.txt'), 'updated after archive');
  const undone = await engine.rollback(out.receipt);
  assert.equal(undone.fail, 1);
  assert.equal(read(path.join(bin, 'timed.txt')), 'updated after archive');
  assert.equal(fs.existsSync(src), false);
});

test('invalid rules stay untouched; legacy migration retains user rules and old bytes', () => {
  const { engine, oldRules, bin } = fixture();
  assert.equal(engine.cfg.schema_version, 1);
  assert.equal(engine.cfg.paths.pending_bin, bin);
  assert.equal(read(RULES + '.bak'), oldRules);
  const cfg = readJson(RULES);
  cfg.rules[0].match.name_regex = '[';
  const raw = JSON.stringify(cfg);
  write(RULES, raw);
  assert.throws(() => new Engine(), /rules\[0\]\.match\.name_regex/);
  assert.equal(read(RULES), raw);
  assert.equal(read(RULES + '.bak'), oldRules);
});

test('damaged state recovers its backup and reconciles only accessible roots', async () => {
  const { engine, downloads, dest } = fixture();
  const src = write(path.join(downloads, 'survivor.txt'), 'safe');
  const missing = write(path.join(downloads, 'gone.txt'), 'will move');
  await engine.scan();
  await engine.assign(src, dest);
  const seen = engine.state.files[src].first_seen;
  await engine.assign(missing, dest);
  fs.unlinkSync(missing);
  write(STATE, 'invalid');
  const restored = new Engine();
  assert.ok(restored.recoveries.includes('state.json'));
  assert.equal(restored.state.files[src].assigned, dest);
  assert.equal(restored.state.files[src].first_seen, seen);
  assert.equal(restored.state.files[missing], undefined);
  assert.ok(fs.readdirSync(SUPPORT).some((n) => n.startsWith('state.json.damaged-')));
  write(STATE, 'invalid');
  write(STATE + '.bak', 'invalid');
  assert.throws(() => new Engine(), /state\.json/);
  assert.equal(read(STATE), 'invalid');
});

test('startup resolves a journal left between the filesystem move and receipt commit', async () => {
  const { engine, downloads, bin } = fixture();
  const src = write(path.join(downloads, 'interrupted.txt'), 'durable');
  await engine.scan();
  const [planned] = engine.archiveOps.build(engine.lastRows);
  const { file } = engine.archiveOps.open([{ ...planned, status: 'moving', candidate: planned.from, result: 'moved' }]);
  fs.mkdirSync(bin);
  fs.renameSync(src, planned.dst);
  const restarted = new Engine();
  assert.ok(restarted.recoveries.includes('归档凭据'));
  assert.equal(readJson(file).items[0].status, 'moved');
  assert.equal(restarted.state.files[src], undefined);
  assert.equal((await restarted.rollback(file)).ok, 1);
  assert.equal(read(src), 'durable');
});

test('startup cleans only the staged copy recorded by the interrupted transfer', () => {
  const { engine, downloads, dest } = fixture();
  const src = write(path.join(downloads, 'original.txt'), 'source');
  const stage = (id) => {
    const tmp = path.join(dest, '.ff-transfer-' + id);
    write(path.join(tmp, 'copy.txt'), 'staged by FileFilter');
    const st = fs.lstatSync(tmp, { bigint: true });
    return { src, dst: path.join(dest, 'original.txt'), tmp,
      tmpDevice: String(st.dev), tmpInode: String(st.ino), status: 'moving' };
  };
  const owned = stage('00000000-0000-4000-8000-000000000001');
  const replaced = stage('00000000-0000-4000-8000-000000000002');
  fs.renameSync(replaced.tmp, path.join(dest, 'moved-staging-volume-entry'));
  const unrelated = write(path.join(replaced.tmp, 'unrelated.txt'), 'keep me');
  const { file } = engine.archiveOps.open([owned, replaced]);

  const restarted = new Engine();
  assert.ok(restarted.recoveries.includes('归档凭据'));
  assert.deepEqual(readJson(file).items.map((item) => item.status), ['interrupted', 'interrupted']);
  assert.equal(fs.existsSync(owned.tmp), false);
  assert.equal(read(unrelated), 'keep me');
  assert.equal(read(src), 'source');
});

test('version 2 receipts with a pre-Rust directory signature can still be rolled back', async () => {
  const { engine, downloads, dest } = fixture();
  const folder = path.join(dest, 'Folder');
  for (const name of ['课件.txt', '🚀.txt', '\uE000.txt']) {
    const child = write(path.join(folder, 'nested', name), name);
    fs.utimesSync(child, 1743940281.135773, 1743940281.135773);
  }

  const legacyHash = createHash('sha256');
  function legacyVisit(location, relative) {
    const st = fs.lstatSync(location);
    legacyHash.update(JSON.stringify([relative, String(st.dev), String(st.ino), st.size, st.mtimeMs, st.mode]));
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(location).sort()) {
        legacyVisit(path.join(location, child), path.join(relative, child));
      }
    }
  }
  legacyVisit(folder, '');
  const src = path.join(downloads, 'Folder');
  const file = path.join(engine.receiptsDir(), '20260101-110000_分流.json');
  write(file, JSON.stringify({
    version: 2,
    items: [{ src, dst: folder, status: 'moved', placed: { sig: legacyHash.digest('hex') } }],
  }));

  assert.equal((await engine.rollback(file)).ok, 1);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(read(path.join(src, 'nested', '课件.txt')), '课件.txt');
});

test('old array receipts do not treat removed duplicates or Trash records as moves', async () => {
  const { engine, downloads, dest } = fixture();
  const duplicate = write(path.join(dest, 'duplicate.txt'), 'kept');
  const regular = write(path.join(dest, 'normal.txt'), 'restorable');
  const file = path.join(engine.receiptsDir(), '20260101-100000_分流.json');
  write(file, JSON.stringify([
    { src: path.join(downloads, 'duplicate.txt'), dst: duplicate, status: 'duplicate_removed' },
    { src: path.join(downloads, 'trashed.txt'), dst: 'macOS 废纸篓', status: 'trashed' },
    { src: path.join(downloads, 'normal.txt'), dst: regular, status: 'moved' },
  ]));
  assert.equal(engine.listReceipts()[0].irreversible, 1);
  assert.equal(engine.listReceipts()[0].in_trash, 1);
  assert.equal((await engine.rollback(file)).ok, 1);
  assert.equal(read(duplicate), 'kept');
  assert.equal(read(path.join(downloads, 'normal.txt')), 'restorable');
});

test('maintenance moves safe items to Trash, leaves packages and records outcomes', async () => {
  const { engine, trash } = fixture();
  const workspace = engine.expand(engine.cfg.paths.workspace);
  const cached = write(path.join(workspace, '.DS_Store'), 'cache');
  const inside = write(path.join(workspace, 'Protected.app', '.DS_Store'), 'protected');
  const empty = path.join(workspace, 'empty');
  fs.mkdirSync(empty);
  const out = await engine.maintenanceClean();
  assert.equal(out.count, 2);
  assert.equal(out.failed, 0);
  assert.equal(fs.existsSync(cached), false);
  assert.equal(read(inside), 'protected');
  assert.equal(read(path.join(trash, '.DS_Store')), 'cache');
  assert.ok(fs.statSync(path.join(trash, 'empty')).isDirectory());
  assert.equal(readJson(out.receipt).items.every((it) => it.status === 'maintenance_trashed'), true);
  assert.equal((await engine.rollback(out.receipt)).ok, 0);
});

test('protected target ancestors and symbolic-link sources are rejected', () => {
  const { downloads, dest } = fixture();
  const src = write(path.join(downloads, 'real.txt'), 'source');
  fs.symlinkSync(src, path.join(downloads, 'shortcut.txt'));
  assert.throws(() => planMove(src, path.join(dest, 'Tool.app', 'Contents'), new Set(), {}), { ffCode: 'PROTECTED_PATH' });
  assert.throws(() => planMove(path.join(downloads, 'shortcut.txt'), dest, new Set(), {}), { ffCode: 'UNSAFE_TYPE' });
  assert.equal(read(src), 'source');
});

test('a last-moment destination collision cannot overwrite either file', async () => {
  const { downloads, dest } = fixture();
  const src = write(path.join(downloads, 'race.txt'), 'source');
  const p = planMove(src, dest, new Set(), {});
  await assert.rejects(() => move(p, (patch) => {
    if (patch.candidate) write(p.dst, 'new target');
  }, { guards: {} }), { ffCode: 'TARGET_CHANGED' });
  assert.equal(read(src), 'source');
  assert.equal(read(p.dst), 'new target');
});

test('failed receipt or a changed file at the publish boundary keeps the source in place', async () => {
  const { downloads, dest } = fixture();
  const src = write(path.join(downloads, 'journal.txt'), 'source');
  const p = planMove(src, dest, new Set(), {});
  const journalError = new Error('receipt is read-only');
  await assert.rejects(() => move(p, (patch) => {
    if (patch.candidate) throw journalError;
  }), (error) => error === journalError);
  assert.equal(read(src), 'source');
  assert.equal(fs.existsSync(p.dst), false);

  await assert.rejects(() => move(p, (patch) => {
    if (patch.candidate) fs.appendFileSync(src, ' changed');
  }), { ffCode: 'FILE_CHANGED' });
  assert.equal(read(src), 'source changed');
  assert.equal(fs.existsSync(p.dst), false);
});

test('raw document cache is removed and sensitive types and paths do not reach extraction or logs', async () => {
  const { downloads } = fixture();
  const token = 'private-fixture-987654';
  const oldCache = write(path.join(SUPPORT, 'textcache.json'), token);
  const credential = write(path.join(downloads, 'credentials.txt'), token);
  const conf = write(path.join(downloads, 'preferences.yaml'), token);
  const normal = write(path.join(downloads, 'notes.txt'), token);
  const engine = new Engine();
  assert.equal(fs.existsSync(oldCache), false);
  assert.equal(await extractText(credential), '');
  assert.equal(await extractText(conf), '');
  assert.equal(await engine.textOf(normal), token);
  assert.equal(fs.existsSync(oldCache), false);
  record('fixture.error', Object.assign(new Error(normal + token), { code: 'EACCES' }));
  const contents = read(path.join(SUPPORT, 'events.jsonl'));
  assert.ok(contents.includes('EACCES'));
  assert.equal(contents.includes(token), false);
  assert.equal(contents.includes(home), false);
});

test('cross-volume copy preserves bytes and never retires the source on a failed move', {
  skip: !process.env.FF_TEST_VOLUME,
}, async () => {
  const { downloads, trashItem } = fixture();
  const root = fs.mkdtempSync(path.join(process.env.FF_TEST_VOLUME, 'ff-cross-'));
  try {
    const content = Buffer.alloc(8 * 1024 * 1024, 'safe');
    const src = write(path.join(downloads, 'large.txt'), content);
    const p = planMove(src, root, new Set(), {});
    assert.equal(p.crossVolume, true);
    const journal = {};
    if (process.env.FF_TEST_UNSUPPORTED === '1') {
      await assert.rejects(() => move(p, () => {}, { guards: {}, trash: trashItem }), { ffCode: 'UNSUPPORTED_VOLUME' });
      assert.deepEqual(fs.readFileSync(src), content);
      assert.deepEqual(fs.readdirSync(root), []);
      return;
    }
    const placed = await move(p, (patch) => Object.assign(journal, patch), {
      guards: {},
      trash: async (original) => {
        assert.ok(journal.tmpDevice && journal.tmpInode && journal.placed);
        assert.deepEqual(fs.readFileSync(p.dst), content);
        await trashItem(original);
      },
    });
    assert.equal(placed.bytes, content.length);
    assert.deepEqual(fs.readFileSync(p.dst), content);
    assert.equal(fs.existsSync(src), false);
    assert.ok(journal.placed);
    const badSrc = write(path.join(downloads, 'failed.txt'), 'keep both');
    const bad = planMove(badSrc, root, new Set(), {});
    await assert.rejects(() => move(bad, () => {}, { guards: {}, trash: async () => { throw new Error('not available'); } }));
    assert.equal(read(badSrc), 'keep both');
    assert.equal(read(bad.dst), 'keep both');
    assert.equal(fs.readdirSync(root).some((n) => n.startsWith('.ff-transfer-')), false);
    const dir = path.join(downloads, 'folder');
    write(path.join(dir, 'sub', 'test.txt'), 'nested content');
    const tree = planMove(dir, root, new Set(), {});
    await move(tree, () => {}, { guards: {}, trash: trashItem });
    assert.equal(fs.existsSync(dir), false);
    assert.equal(read(path.join(tree.dst, 'sub', 'test.txt')), 'nested content');
    assert.equal(snapshot(tree.dst, {}).bytes, 14);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive and withdrawal batches preserve the file across a mounted volume', {
  skip: !process.env.FF_TEST_VOLUME || process.env.FF_TEST_UNSUPPORTED === '1',
}, async () => {
  const { downloads, trash } = fixture();
  const root = fs.mkdtempSync(path.join(process.env.FF_TEST_VOLUME, 'ff-batch-'));
  try {
    const dest = path.join(root, 'Destination');
    fs.mkdirSync(dest);
    const settings = readJson(RULES);
    settings.paths.pending_bin = dest;
    write(RULES, JSON.stringify(settings));
    const engine = new Engine({ trash: async (src) => {
      const bucket = src.startsWith(root + path.sep) ? path.join(root, '.fixture-trash') : trash;
      fs.mkdirSync(bucket, { recursive: true });
      fs.renameSync(src, path.join(bucket, path.basename(src)));
    } });
    const source = write(path.join(downloads, 'cross-batch.txt'), 'archive bytes');
    await engine.scan();
    const preview = engine.archivePreview();
    assert.equal(preview.items[0].crossVolume, true);
    const batch = await engine.confirmArchive(preview.token);
    assert.equal(batch.count, 1);
    assert.equal(read(path.join(dest, path.basename(source))), 'archive bytes');
    assert.equal(read(path.join(trash, path.basename(source))), 'archive bytes');
    assert.equal(fs.existsSync(source), false);

    assert.deepEqual(await engine.rollback(batch.receipt), { ok: 1, fail: 0, errors: [] });
    assert.equal(read(source), 'archive bytes');
    assert.equal(read(path.join(root, '.fixture-trash', path.basename(source))), 'archive bytes');
    assert.equal(fs.existsSync(path.join(dest, path.basename(source))), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unchanged files reuse their analysis and suggestion acceptance rejects a changed file', async () => {
  const { engine, downloads, dest } = fixture();
  const first = write(path.join(downloads, 'first.txt'), 'first draft');
  const second = write(path.join(downloads, 'second.txt'), 'second draft');
  engine.saveConfig({ rules: [{ id: 'documents', priority: 1, match: { ext: ['txt'] }, dest }] });
  const originalClassify = engine.classify.bind(engine);
  const calls = [];
  engine.classify = (...args) => { calls.push(args[2]); return originalClassify(...args); };

  const initial = await engine.scan();
  assert.deepEqual(calls, [first, second]);
  assert.equal(initial[0].suggestion, dest);
  assert.equal(engine.recognitionSummary(initial).suggested, 2);
  assert.equal(engine.recognitionSummary(initial).modelUsed, 0);
  assert.equal(engine.explainFile(first).source, 'rule');

  calls.length = 0;
  await engine.scan();
  assert.deepEqual(calls, []);
  write(first, 'updated after seeing the suggestion');
  assert.throws(() => engine.acceptSuggestion(first, dest), { ffCode: 'STALE_SUGGESTION' });
  await engine.scan();
  assert.deepEqual(calls, [first]);
  assert.equal((await engine.acceptSuggestion(first, dest)).status, 'assigned');
});

test('one-click archive moves only matched files before expiry and can be undone', async () => {
  const { engine, downloads, dest } = fixture();
  const suggested = write(path.join(downloads, 'matched.txt'), 'matches the text rule');
  const assigned = write(path.join(downloads, 'manual.pdf'), 'assigned by the user');
  const unmatched = write(path.join(downloads, 'unmatched.pdf'), 'no match');
  const partial = write(path.join(downloads, 'downloading.part'), 'incomplete');
  const changed = write(path.join(downloads, 'changed.txt'), 'old match');
  const manualDest = path.join(path.dirname(dest), 'Manual');
  engine.saveConfig({ staging_days: 7, rules: [{ id: 'texts', priority: 1, match: { ext: ['txt'] }, dest }] });

  await engine.scan();
  await engine.assign(assigned, manualDest);
  const rows = await engine.scan();
  const expected = rows.flatMap((row) => {
    const to = engine.archiveOps.matchedTarget(row);
    return to ? [{ path: row.path, dest: to, version: row.scanIdentity }] : [];
  });
  assert.equal(engine.overview(rows).due, 0);
  assert.deepEqual(expected.map((item) => item.path).sort(), [assigned, changed, suggested].sort());
  write(changed, 'changed after matching; keep in Downloads');

  const archived = await engine.archiveMatched(expected);
  assert.equal(archived.count, 2);
  assert.equal(archived.failed, 1);
  assert.equal(read(path.join(dest, 'matched.txt')), 'matches the text rule');
  assert.equal(read(path.join(manualDest, 'manual.pdf')), 'assigned by the user');
  for (const untouched of [changed, unmatched, partial]) assert.equal(fs.existsSync(untouched), true);
  assert.equal((await engine.rollback(archived.receipt)).ok, 2);
  assert.equal(fs.existsSync(suggested), true);
  assert.equal(fs.existsSync(assigned), true);
});

test('adopting suggestions and archiving are separate, and the selected source scopes both', async () => {
  const { engine, downloads, dest } = fixture();
  const another = path.join(home, 'Another Inbox');
  const a = write(path.join(downloads, 'first.txt'), 'first');
  const b = write(path.join(another, 'second.txt'), 'second');
  const manual = write(path.join(another, 'needs-review.pdf'), 'unmatched');
  engine.setWatchDirs([downloads, another]);
  engine.saveConfig({ staging_days: 7, rules: [{ id: 'texts', priority: 1, match: { ext: ['txt'] }, dest }] });
  let rows = await engine.scan();
  assert.deepEqual(rows.filter((r) => r.adopted).map((r) => r.path), [a, b]);
  assert.equal(await engine.autoArchiveDue(rows), null);
  assert.equal(read(a), 'first');
  assert.equal(read(b), 'second');

  engine.saveConfig({ auto_adopt: false });
  rows = await engine.scan();
  assert.equal(rows.some((r) => engine.archiveOps.matchedTarget(r)), false);
  assert.equal((await engine.assignAll(another)).ok, 1);
  rows = await engine.scan();
  const expected = rows.filter((r) => engine.archiveOps.matchedTarget(r))
    .map((r) => ({ path: r.path, dest: r.dest, version: r.scanIdentity }));
  assert.deepEqual(expected.map((r) => r.path), [b]);
  const out = await engine.archiveMatched(expected);
  assert.equal(out.count, 1);
  assert.equal(read(a), 'first');
  assert.equal(read(manual), 'unmatched');

  const [entry] = engine.archiveOps.history();
  assert.equal(entry.folder, dest);
  assert.equal(entry.bytes, Buffer.byteLength('second'));
  assert.equal(entry.restored, false);
  assert.equal((await engine.rollback(out.receipt)).ok, 1);
  assert.equal(engine.archiveOps.history()[0].restored, true);
  assert.equal(read(b), 'second');
  engine.saveConfig({ staging_days: 0 });
  await engine.scan();
  assert.deepEqual(engine.archivePreview(downloads).items.map((r) => r.src), [a]);
});

test('manual semantic examples affect similar files and are never evidence for themselves', async () => {
  const { engine, downloads, dest } = fixture();
  const sample = write(path.join(downloads, 'travel itinerary.txt'), 'travel');
  const query = write(path.join(downloads, 'train itinerary.txt'), 'train');
  const competing = path.join(home, 'Notes');
  const sem = engine.semantic;
  engine.saveConfig({ semantic: { enabled: true } });
  sem.ready = () => true;
  sem.candidateDirs = () => [dest, competing];
  sem.profileText = (dir) => dir;
  sem.vector = async (input) => {
    if (input === dest) return [0, 1];
    if (input === competing) return [0.4, Math.sqrt(0.84)];
    return [1, 0];
  };
  await sem.prepareScan();
  assert.equal((await sem.rankFile(query, path.basename(query))).best.dir, competing);
  assert.equal(await sem.remember(sample, path.basename(sample), dest), true);
  assert.equal(sem.recentExamples()[0].name, path.basename(sample));
  const result = await sem.rankFile(query, path.basename(query));
  assert.equal(result.best.dir, dest);
  assert.equal(result.best.exampleUsed, true);
  assert.equal(result.best.example.score, 1);
  assert.equal((await sem.rankFile(sample, path.basename(sample))).best.dir, competing);
});

test('a folder containing another monitored source cannot be assigned or trashed', async () => {
  const { engine, downloads, dest } = fixture();
  const parent = path.join(downloads, 'Project');
  const nested = path.join(parent, 'Intake');
  const file = write(path.join(nested, 'draft.txt'), 'draft');
  engine.setWatchDirs([downloads, nested]);
  const rows = await engine.scan();
  assert.equal(rows.find((r) => r.path === parent).state, 'skipped');
  assert.equal(rows.find((r) => r.path === file).state, 'due_bin');
  assert.throws(() => engine.assign(parent, dest), { ffCode: 'WATCH_DIR' });
  assert.equal((await engine.trash([parent])).failed, 1);
  assert.equal(read(file), 'draft');
});

test('review policy survives restart, protects the file from archive, and expires', {
  skip: !require('../engine/rust-core').binaryPath(),
}, async () => {
  const { engine, downloads, dest, trashItem } = fixture();
  const file = write(path.join(downloads, 'matched.txt'), 'contents');
  engine.saveConfig({ staging_days: 7, rules: [{ id: 'text', priority: 1, match: { ext: ['txt'] }, dest }] });
  let [row] = await engine.scan();
  assert.equal(row.adopted, true);
  await engine.reviewFile(file, 'hold', row.scanIdentity);
  const restarted = new Engine({ trash: trashItem });
  [row] = await restarted.scan();
  assert.equal(row.state, 'held');
  assert.equal(restarted.archiveOps.matchedTarget(row), null);
  assert.equal(restarted.archivePreview().items.length, 0);
  assert.equal(restarted.state.files[file].review.hold_until > Date.now() / 1000 + 29 * 86_400, true);
  restarted.state.files[file].review.hold_until = Date.now() / 1000 - 1;
  [row] = await restarted.scan();
  assert.equal(row.adopted, true);
  await restarted.reviewFile(file, 'ignore', row.scanIdentity);
  [row] = await restarted.scan();
  assert.equal(row.review, 'ignored');
  assert.equal(row.state, 'skipped');
  write(file, 'changed since opening the menu');
  await assert.rejects(restarted.reviewFile(file, 'trash', row.scanIdentity), { ffCode: 'STALE_SCAN' });
  assert.equal(read(file), 'changed since opening the menu');
  [row] = await restarted.scan();
  await restarted.reviewFile(file, 'resume', row.scanIdentity);
  [row] = await restarted.scan();
  assert.equal(row.adopted, true);
});

test('the destination picker and semantic model exclude protected packages', async () => {
  const { engine } = fixture();
  const pictures = path.join(home, 'Pictures');
  const library = path.join(pictures, 'Local.PHOTOSLIBRARY');
  const nested = path.join(library, 'Internal');
  const screenshots = path.join(pictures, 'Screenshots');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(screenshots, { recursive: true });
  engine.state.examples.push({ dest: library });
  engine.state.targets[nested] = { use_count: 1 };
  assert.deepEqual((await engine.groups()).find((group) => group.key === 'picture').dirs, [screenshots]);
  const candidates = await engine.semantic.candidateDirs();
  assert(candidates.includes(screenshots));
  assert(!candidates.includes(library));
  assert(!candidates.includes(nested));
});

test('cloud assignments survive hydration and the selected batch reserves colliding filenames', async () => {
  const { engine, downloads, dest } = fixture();
  const cloud = path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs/Inbox');
  fs.mkdirSync(cloud, { recursive: true });
  engine.setWatchDirs([downloads, cloud]);
  engine.saveConfig({ staging_days: 7, auto_adopt: false, rules: [{ id: 'text', priority: 1, match: { ext: ['txt'] }, dest }] });
  const local = write(path.join(downloads, 'notes.txt'), 'local contents');
  const remote = write(path.join(cloud, 'notes.txt'), '');
  fs.truncateSync(remote, 32_768);
  assert.equal(fs.statSync(remote).blocks, 0);

  let rows = await engine.scan();
  const cloudRow = rows.find((row) => row.path === remote);
  assert.equal(cloudRow.state, 'cloud');
  assert.equal((await engine.assignAll('', [{ path: remote, version: cloudRow.scanIdentity }])).ok, 1);
  await engine.assign(local, dest);
  rows = await engine.scan();
  const plans = engine.prepareMatched(rows.map((row) => ({ path: row.path, version: row.scanIdentity, dest })));
  assert.throws(() => engine.archiveOps.readyPlans(plans), { ffCode: 'PLACEHOLDER' });
  assert.equal(read(local), 'local contents');
  const before = fs.statSync(remote);
  assert(engine.sameCloudFile({ dev: before.dev, ino: before.ino, birthtimeMs: before.birthtimeMs + .0005 }, engine.fileKey(before)));

  write(remote, 'downloaded contents');
  await engine.scan();
  assert.equal(engine.state.files[remote].assigned, dest);
  const result = await engine.archiveOps.execute(engine.archiveOps.readyPlans(plans));
  assert.equal(result.count, 2);
  assert.equal(read(path.join(dest, 'notes.txt')), 'local contents');
  assert.equal(read(path.join(dest, 'notes_v2.txt')), 'downloaded contents');
});

test('a whole folder keeps its contents and a verified Trash item can be restored independently', async () => {
  const { engine, downloads, dest } = fixture();
  const folder = path.join(downloads, 'Folder to keep');
  const member = write(path.join(folder, 'nested/report.txt'), 'keep bytes');
  write(path.join(folder, '.DS_Store'), 'Finder metadata');
  write(path.join(downloads, 'Do not move yet/file.txt'), 'other folder');
  let rows = await engine.scan();
  assert.equal(rows.find((row) => row.path === folder).state, 'pending');
  await engine.assign(folder, dest);
  rows = await engine.scan();
  const item = rows.find((row) => row.path === folder);
  assert.equal((await engine.archiveMatched([{ path: folder, dest, version: item.scanIdentity }])).count, 1);
  assert.equal(read(path.join(dest, path.basename(folder), 'nested/report.txt')), 'keep bytes');
  assert(!fs.existsSync(member));

  const junk = write(path.join(downloads, 'undo.txt'), 'restore bytes');
  const second = write(path.join(downloads, 'leave.txt'), 'hold in Trash');
  const nativeTrash = path.join(home, '.Trash');
  fs.mkdirSync(nativeTrash);
  engine.archiveOps.trash = async (source) => {
    const placed = path.join(nativeTrash, path.basename(source));
    fs.renameSync(source, placed);
    return placed;
  };
  const result = await engine.trash([junk, second]);
  assert.equal(result.count, 2);
  assert(engine.archiveOps.detail(result.receipt).every((item) => item.restorable));
  write(junk, 'collision bytes');
  assert.equal((await engine.rollback(result.receipt, 0)).ok, 1);
  assert.equal(read(junk), 'collision bytes');
  assert.equal(read(path.join(downloads, 'undo_restored.txt')), 'restore bytes');
  assert.equal(read(path.join(nativeTrash, 'leave.txt')), 'hold in Trash');
});

test('frequent destinations rank recent successful moves and group course homework', () => {
  const { engine, downloads, dest } = fixture();
  const course = path.join(home, 'Courses', 'Sample');
  const hw = path.join(course, '03_Homework');
  for (const dir of [hw, dest]) fs.mkdirSync(dir, {recursive:true});
  const now = Date.now();
  engine.archiveOps.history = () => [
    {folder: hw, date: now - 500}, {folder: course, date: now - 100},
    {folder: dest, date: now}, {folder: dest, date: now, restored: true},
    {folder: dest, date: now - 31 * 86400000}, {folder: downloads, date: now},
    {folder: path.join(home, 'missing'), date: now},
  ];
  assert.deepEqual(engine.frequentTargets(now).map(x => [x.path, x.count]), [[course, 2], [dest, 1]]);
});

test('iCloud request retries temporary errors and stalled downloads without polling the provider continuously', async () => {
  const { cloudRequester } = require('../engine/cloud-retry');
  let calls = 0, time = 0;
  const request = cloudRequester(async () => { if (++calls === 1) throw Error('offline'); }, () => time);
  await request('file');
  time = 400; await request('file');
  assert.equal(calls, 1);
  time = 1600; await request('file');
  time = 2000; await request('file');
  assert.equal(calls, 2);
  time = 32000; await request('file');
  assert.equal(calls, 3);
  const failing = cloudRequester(async () => { throw Error('unavailable'); }, () => time);
  await failing('file');
  time += 2000; await failing('file');
  time += 4000; await assert.rejects(failing('file'), /unavailable/);
});

test('iCloud drag tolerates a metadata refresh but rejects source replacement', async () => {
  const {engine, dest} = fixture();
  const cloud = path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs/Drag');
  fs.mkdirSync(cloud, {recursive:true});
  fs.mkdirSync(dest, {recursive:true});
  engine.setWatchDirs([cloud]);
  const src = write(path.join(cloud, 'sample.txt'), '');
  fs.truncateSync(src, 32768);
  const [row] = await engine.scan();
  fs.chmodSync(src, 0o600);
  const job = engine.prepareCloudMove(src, dest, row.scanIdentity);
  assert.equal(engine.downloadedCloudFile(job), null);
  fs.renameSync(src, src + '.old');
  write(src, 'replacement');
  assert.throws(() => engine.prepareCloudMove(src, dest, row.scanIdentity), {ffCode:'STALE_SCAN'});
  assert.throws(() => engine.downloadedCloudFile(job), {ffCode:'FILE_CHANGED'});
});

test('interactive inventory is actionable during recognition without planning incomplete items', async () => {
  const { engine, downloads, dest, trash } = fixture();
  const a = write(path.join(downloads, 'first.png'), 'first');
  const b = write(path.join(downloads, 'second.png'), 'second');
  const rows = await engine.scan(null, true);
  assert.equal(rows.length, 2);
  assert.equal(engine.pendingRecognition.length, 2);
  assert.deepEqual(engine.archiveOps.build(rows), []);
  let finish;
  engine.classify = () => new Promise(resolve => { finish = resolve; });
  const job = engine.pendingRecognition.find(job => job.file === a);
  const recognition = engine.recognize(job);
  await engine.assign(a, dest, { learn: false });
  await engine.trash([b]);
  assert.equal(read(path.join(trash, 'second.png')), 'second');
  const live = await engine.scan(null, true);
  assert.equal(live.length, 1);
  assert.equal(live[0].dest, dest);
  finish({ rule: 'default' });
  assert.equal(await recognition, true);
  assert.equal((await engine.scan(null, true))[0].dest, dest);
  assert.equal(engine.pendingRecognition.length, 0);
  assert.equal(read(a), 'first');
});

test('background recognition cannot reintroduce replaced files or invalidated results', async () => {
  const { engine, downloads } = fixture();
  const file = write(path.join(downloads, 'sample.png'), 'original');
  for (const change of [() => write(file, 'different size'), () => engine.clearCache()]) {
    await engine.scan(null, true);
    let finish;
    engine.classify = () => new Promise(resolve => { finish = resolve; });
    const pending = engine.recognize(engine.pendingRecognition[0]);
    change();
    finish({ rule: 'default' });
    assert.equal(await pending, false);
    assert.equal(engine.classifications.size, 0);
  }
});

test('a slow first root cannot delay the local preview or change configured ordering', async () => {
  const { engine, downloads, dest } = fixture();
  const rust = require('../engine/rust-core');
  const run = rust.run;
  const local = write(path.join(downloads,'local.txt'),'ready');
  const other = write(path.join(dest,'remote.txt'),'slow');
  engine.setWatchDirs([dest, downloads]);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  rust.run = async (request, options) => {
    if (request.folder === dest) await blocked;
    return run(request,options);
  };
  const fallback = setTimeout(release,2000);
  const partial = [];
  try {
    const rows = await engine.scan(null,true,rows => {
      partial.push(rows.map(row => row.path));
      assert.equal(engine.lastRows.length,0);
      release();
    });
    assert.deepEqual(partial,[[local]]);
    assert.deepEqual(rows.map(row => row.path),[other,local]);
  } finally { clearTimeout(fallback); release(); rust.run=run; }
});

test('a failed ledger write or file replacement during learning restores the last assignment', async () => {
  const {engine,downloads,dest}=fixture();
  const file=write(path.join(downloads,'stable.png'),'first');
  await engine.scan(null,true);
  const before=read(STATE);
  const save=engine.saveState;
  engine.saveState=()=>{throw new Error('synthetic disk error')};
  await assert.rejects(engine.assign(file,dest),/synthetic disk error/);
  engine.saveState=save;
  assert.equal(engine.state.files[file].assigned,undefined);
  assert.equal(engine.state.targets[dest],undefined);
  engine.semantic.remember=async()=>{write(file,'different bytes');return true};
  await assert.rejects(engine.assign(file,dest),{ffCode:'FILE_CHANGED'});
  assert.equal(engine.state.files[file].assigned,undefined);
  assert.equal(read(STATE),before);
  assert.equal(read(file),'different bytes');
});

test('removing a watch or disabling content matching invalidates in-flight classification', async () => {
  const {engine,downloads,dest}=fixture();
  const file=write(path.join(downloads,'review.pdf'),'original');
  fs.mkdirSync(dest,{recursive:true});
  engine.saveConfig({content_match:true});
  for (const invalidate of [()=>engine.saveConfig({content_match:false}),()=>engine.setWatchDirs([dest])]) {
    await engine.scan(null,true);
    let finish;
    engine.classify=()=>new Promise(resolve=>{finish=resolve});
    const work=engine.recognize(engine.pendingRecognition[0]);
    invalidate();
    finish({rule:'course-material',dest});
    assert.equal(await work,false);
    assert.equal(engine.classifications.has(file),false);
    assert.equal(engine.pendingRecognition.length,0);
  }
  assert.deepEqual(await engine.scan(null,true),[]);
  assert.equal(read(file),'original');
});

test('cloud placeholders remain metadata only, even when already due and reassigned', async () => {
  const {engine, dest}=fixture();
  const cloud=path.join(home,'Library/Mobile Documents/com~apple~CloudDocs/sample');
  const item=path.join(cloud,'测试 图片.png');
  const placeholder=write(path.join(cloud,'.测试 图片.png.icloud'),'cloud-stub');
  engine.setWatchDirs([cloud]);
  const [row]=await engine.scan(null,true);
  assert.equal(row.state,'cloud');
  assert.equal(row.dueState,null);
  assert.equal(row.dest,null);
  assert.deepEqual(engine.archiveOps.build([row]),[]);
  engine.classify=async(name,size,file,options)=>{
    assert.equal(file,item);
    assert.equal(options.nameOnly,true);
    return {rule:'default'};
  };
  assert.equal(await engine.recognize(engine.pendingRecognition[0]),true);
  await engine.assign(item,dest);
  assert.equal((await engine.scan(null,true))[0].dest,dest);
  await engine.assign(item,cloud);
  assert.equal((await engine.scan(null,true))[0].assigned,false);
  assert.deepEqual(Object.keys(engine.state.targets),[dest]);
  assert.equal(read(placeholder),'cloud-stub');
  assert(!fs.existsSync(item));
});

test('Office owner files stay in place and never enter extraction, suggestions or an archive', async () => {
  const {engine,downloads,dest}=fixture();
  const lock=write(path.join(downloads,'~$活动 文档.docx'),'owner metadata');
  const book=write(path.join(downloads,'~$data.XLSX'),'spreadsheet owner');
  const normal=write(path.join(downloads,'~开头.txt'),'ordinary file');
  const rows=await engine.scan(null,true);
  for (const file of [lock,book]) {
    assert.equal(rows.find(r=>r.path===file).state,'skipped');
    assert.equal(await extractText(file),'');
    assert.throws(()=>engine.assign(file,dest),{ffCode:'PROTECTED_SOURCE'});
  }
  assert.deepEqual(engine.pendingRecognition.map(job=>job.file),[normal]);
  assert.deepEqual(engine.archiveOps.build(rows),[]);
  assert.equal(read(lock),'owner metadata');
});

test('interactive inventory and assignment stay usable while Documents permission is pending', async () => {
  const {engine, downloads, dest} = fixture();
  const file = write(path.join(downloads, 'local.txt'), 'local');
  engine.saveConfig({semantic:{enabled:true}});
  engine.semantic.ready = () => true;
  const list = engine.listDirs.bind(engine);
  let release, started = false;
  const blocked = new Promise(resolve => { release = resolve; });
  engine.listDirs = async root => {
    if (root === path.join(home,'Documents')) {
      started = true;
      await blocked;
    }
    return list(root);
  };
  try {
    const [row] = await engine.scan(null,true);
    assert.equal(row.path,file);
    assert.equal(started,false);
    const pending = engine.semantic.prepareScan();
    assert.equal(started,true);
    await engine.assign(file,dest,{learn:false});
    assert.equal((await engine.scan(null,true))[0].dest,dest);
    engine.clearCache();
    release();
    assert.equal(await pending,false);
    assert.equal(engine.semantic.directoryStamp,null);
    assert.equal(await engine.semantic.prepareScan(),true);
    assert.equal((await engine.scan(null,true))[0].dest,dest);
    assert.equal(read(file),'local');
  } finally { release(); }
});
