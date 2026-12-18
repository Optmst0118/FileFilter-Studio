'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const cfg = require('../engine/default-config.json');
const embedder = require('../engine/embedder');
const {extractText} = require('../engine/text');
const fixture = name => path.join(__dirname, 'fixtures', name);

test('public defaults start with empty indexes and manual archiving', () => {
  assert.deepEqual(cfg.courses, {});
  assert.deepEqual(cfg.topics, []);
  assert.equal(cfg.auto_archive, false);
  for (const rule of cfg.rules) assert.deepEqual(Object.keys(rule.match), ['ext']);
  for (const folder of Object.values(cfg.paths)) assert.ok(folder.startsWith('~/Documents/FileFilter/'));
});

test('PDF extraction respects the page boundary', async () => {
  const first = await extractText(fixture('catalog.pdf'), 1200, 1);
  assert.match(first,/PAPER LANTERN/i);
  assert.doesNotMatch(first,/GREEN BOTTLE/i);
  assert.match(await extractText(fixture('catalog.pdf'), 1200, 2),/GREEN BOTTLE/i);
});

test('Vision reads a synthetic label', async () => {
  assert.match(await extractText(fixture('label.png'), 1200, 1), /PAPER LANTERN/i);
});

test('optional local model outputs stable unit vectors', {skip: !embedder.available()}, async () => {
  const v = await embedder.embed('Paper lantern');
  assert.equal(v.length, 384);
  assert.ok(Math.abs(v.reduce((a,x) => a+x*x,0)-1)<1e-5);
  assert.deepEqual(await embedder.embed('Paper lantern'), v);
});
