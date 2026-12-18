'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { moduleBinding } = require('./rust-core');

const MODEL = 'all-MiniLM-L6-v2';
const MODEL_REVISION = 'all-MiniLM-L6-v2-onnx-int8-v1';
const MODEL_ROOT = path.join(__dirname, '..', 'assets', 'models');
const LIBRARY = 'libonnxruntime.1.14.0.dylib';

function libraryPath() {
  const bundled = path.join(MODEL_ROOT, '..', LIBRARY);
  if (fs.existsSync(bundled)) return bundled;
  try {
    const vendor = path.dirname(require.resolve('onnxruntime-node/package.json'));
    return path.join(vendor, 'bin', 'napi-v3', 'darwin', process.arch, LIBRARY);
  } catch (_) {
    return null;
  }
}

function available() {
  const library = libraryPath();
  const model = path.join(MODEL_ROOT, MODEL);
  return Boolean(library && fs.existsSync(library)
    && fs.existsSync(path.join(model, 'tokenizer.json'))
    && fs.existsSync(path.join(model, 'onnx', 'model_quantized.onnx')));
}

async function embed(text) {
  try {
    const library = libraryPath();
    if (!library) throw new Error('本地模型运行库不可用');
    return await moduleBinding().minilmEmbed(MODEL_ROOT, library, String(text || ''));
  } catch (error) {
    error.ffCode = 'MODEL_FAILED';
    throw error;
  }
}

function key(text) {
  return crypto.createHash('sha1').update(MODEL_REVISION + '|' + String(text || '')).digest('hex');
}

module.exports = { available, embed, key, MODEL, MODEL_REVISION, MODEL_ROOT };
