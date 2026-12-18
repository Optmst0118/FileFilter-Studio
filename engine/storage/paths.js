'use strict';
const path = require('node:path');
const os = require('node:os');
const STUDIO = require('../../package.json').filefilterChannel === 'studio';

const HOME = process.env.HOME || os.homedir();
const APP_NAME = STUDIO ? 'FileFilter Studio' : 'filefilter';
const BUNDLE_ID = STUDIO ? 'io.github.optmst0118.filefilter.studio' : 'io.github.optmst0118.filefilter';
const SUPPORT = path.join(HOME, 'Library', 'Application Support', APP_NAME + ' Public');
const LEGACY = path.join(SUPPORT, 'legacy-import');
const ICLOUD = path.join(HOME, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
function isICloudDrivePath(value) {
  if (typeof value !== 'string') return false;
  const resolved = path.resolve(value);
  return resolved === ICLOUD || resolved.startsWith(ICLOUD + path.sep);
}
module.exports = { HOME, SUPPORT, LEGACY, STUDIO, APP_NAME, BUNDLE_ID,
  RULES: path.join(SUPPORT, 'rules.json'), STATE: path.join(SUPPORT, 'state.json'), isICloudDrivePath };
