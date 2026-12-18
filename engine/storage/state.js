'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { STATE } = require('./paths');
const { randomUUID } = require('node:crypto');
const { moduleBinding } = require('../rust-core');
const { record } = require('./events');

const initial = () => ({ version: 1, files: {}, learned: { by_course: {}, by_ext: {} }, targets: {}, examples: [] });

const serialized = (state) => JSON.stringify(state, null, 2) + '\n';

function loadState(onRecovery = () => {}) {
  const result = moduleBinding().loadState(STATE, serialized(initial()), randomUUID());
  if (result.recovered) {
    record('state.recovery', { ffCode: 'BACKUP_RESTORED' }, 'warn');
    onRecovery(path.basename(STATE));
  }
  return { ...initial(), ...JSON.parse(result.raw), version: 1 };
}

function saveState(state) { moduleBinding().saveState(STATE, serialized(state)); }

function reconcile(state, dirs) {
  let changed = false;
  // Only prune after listing a watched root successfully. Missing mounts/permissions
  // must not erase assignment history. Stale rows are never used to plan a move.
  for (const dir of dirs) {
    let names;
    try { names = new Set(fs.readdirSync(dir)); } catch (err) {
      record('state.reconcile', err, 'warn');
      continue;
    }
    for (const p of Object.keys(state.files)) {
      const placeholder = state.files[p]?.placeholder;
      if (path.dirname(p) === dir && !names.has(path.basename(p))
        && !(typeof placeholder === 'string' && path.dirname(placeholder) === dir && names.has(path.basename(placeholder)))) {
        delete state.files[p];
        changed = true;
      }
    }
  }
  return changed;
}

module.exports = { loadState, saveState, reconcile };
