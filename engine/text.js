'use strict';

const path = require('node:path');
const { binaryPath, moduleBinding, run } = require('./rust-core');
const { record } = require('./storage/events');

const kinds = moduleBinding().textKinds();
const IMAGY = new Set(kinds.images);
const OFFICY = new Set(kinds.office);
const TEXTY = new Set(kinds.plain);
const TEXTUTIL = new Set(kinds.textutil);

// Office creates an owner file next to the open document. It is not an OOXML archive.
function isOfficeLock(file) {
  return /^~\$.*\.(?:doc[xm]?|dot[xm]?|xls[xmb]?|xlt[xm]?|ppt[xm]?|pps[xm]?|pot[xm]?)$/i.test(path.basename(file));
}

function isSensitive(file) {
  return isOfficeLock(file) || moduleBinding().sensitiveTextPath(file);
}

function ocrAvailable() {
  return process.platform === 'darwin' && Boolean(binaryPath());
}

// At most two Vision/PDFKit helpers, including syllabus extraction.
const lanes = [Promise.resolve(), Promise.resolve()];
let index = 0;
function extractText(file, limit = 4000, maxPages = 3) {
  if (isSensitive(file)) return Promise.resolve('');
  const lane = index++ % lanes.length;
  return lanes[lane] = lanes[lane].then(() => run({
    command: 'extract', path: file, limit, max_pages: maxPages,
  }, { timeout: 90000 })).catch(error => {
    record('text.extract', error);
    return '';
  });
}

module.exports = { isOfficeLock, isSensitive, extractText, ocrAvailable, IMAGY, OFFICY, TEXTY, TEXTUTIL };
