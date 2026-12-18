'use strict';

const { binaryPath, moduleBinding, run } = require('./rust-core');
const { record } = require('./storage/events');

const kinds = moduleBinding().textKinds();
const IMAGY = new Set(kinds.images);
const OFFICY = new Set(kinds.office);
const TEXTY = new Set(kinds.plain);
const TEXTUTIL = new Set(kinds.textutil);

function isSensitive(file) {
  return moduleBinding().sensitiveTextPath(file);
}

function ocrAvailable() {
  return process.platform === 'darwin' && Boolean(binaryPath());
}

// Keep a single active extraction as before. Rust runs in an isolated process
// so a slow or malformed document does not interrupt window interactions.
let queue = Promise.resolve();
function extractText(file, limit = 4000, maxPages = 3) {
  if (isSensitive(file)) return Promise.resolve('');
  const next = queue.then(() => run({
    command: 'extract', path: file, limit, max_pages: maxPages,
  }, { timeout: 90000 })).catch((error) => {
    record('text.extract', error);
    return '';
  });
  queue = next;
  return next;
}

module.exports = { isSensitive, extractText, ocrAvailable, IMAGY, OFFICY, TEXTY, TEXTUTIL };
