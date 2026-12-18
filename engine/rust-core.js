'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');

const project = path.join(__dirname, '..');
const packagedCore = path.join(project, 'assets', 'filefilter-core');
const release = path.join(project, 'native', 'filefilter-core', 'target', 'release');
const developmentCore = path.join(release, 'filefilter-core');

function binaryPath() {
  if (fs.existsSync(packagedCore)) return packagedCore;
  if (fs.existsSync(developmentCore)) return developmentCore;
  return null;
}

function run(request, { timeout = 6000 } = {}) {
  const binary = binaryPath();
  if (!binary) return Promise.reject(new Error('Rust 核心尚未编译'));
  return new Promise((resolve, reject) => {
    const child = execFile(binary, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, output) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', () => {}); // execFile reports process startup and timeout errors.
    child.stdin.end(JSON.stringify(request));
  });
}

function moduleBinding() {
  const packaged = packagedCore + '.node';
  return require(fs.existsSync(packaged) ? packaged : path.join(release, 'filefilter-core.node'));
}

module.exports = { binaryPath, run, moduleBinding };
