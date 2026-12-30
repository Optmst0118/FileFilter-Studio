'use strict';
// Exercise the actual renderer and IPC against an isolated signed bundle. No real files.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const bundle = process.env.FF_BUNDLE || path.join(root, 'dist/FileFilter Studio.app');
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ff-flow-selection-'));
const support = path.join(home, 'Library/Application Support/FileFilter Studio Public');
const source = path.join(home, 'Downloads'), dest = path.join(home, 'Destination');
const paths = Object.fromEntries(['workspace', 'library', 'inbox', 'receipts', 'onedrive', 'pending_bin'].map(key => [key, path.join(home, key)]));
let app;
(async () => {
  for (const d of [support, source, dest, ...Object.values(paths)]) fs.mkdirSync(d, {recursive: true});
  for (const name of ['alpha.txt','beta.txt','seed.txt','last.txt']) fs.writeFileSync(path.join(source,name), 'isolated sample ' + name);
  const base = require('../engine/default-config.json');
  fs.writeFileSync(path.join(support,'rules.json'),JSON.stringify({...base, paths, watch_dirs:[source], default_dest: paths.pending_bin, rules:[], courses:{}, topics:[], min_age_seconds:0, staging_days:7, auto_adopt:false, auto_archive:false, content_match:false, semantic:{enabled:false}}));
  fs.writeFileSync(path.join(support,'dock.json'),'{"visible":false}');
  app = await _electron.launch({executablePath:path.join(bundle,'Contents/MacOS/filefilter'),env:{...process.env, HOME:home, FF_ALLOW_MULTI:'1'}, timeout:30000});
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),path.join(support,'Electron'));
  const page = await app.firstWindow({timeout:15000});
  const errors=[]; page.on('pageerror', e => errors.push(String(e)));
  await page.waitForFunction(()=>state.rows.length===4 && state.snapshots.inbox.scannedAt && !state.snapshots.inbox.recognizing,null,{timeout:30000});
  await page.evaluate(async ({source,dest}) => {
    const row = state.rows.find(r => r.path === source + '/seed.txt');
    await ff.assign({path:row.path,version:row.version,dest}); await refresh();
  },{source,dest});
  await page.click('#flow-pending');
  const target = page.locator('.flow-target[data-flow-drop="folder"]');
  await target.waitFor();
  const card = name => page.locator('#screen-files [data-flow-file]').filter({hasText:name});
  const selection = () => page.evaluate(()=>({pending:state.flowPending,folder:state.flowFolder,drawer:state.flowDrawer,text:document.querySelector('#screen-folder').textContent,count:Number(document.querySelector('#screen-count').textContent),view:state.view}));
  const expectPending=async (count, drawer=null) => {
    const actual=await selection();
    assert.deepEqual(actual,{pending:true,folder:null,drawer,text:'待分配',count,view:'inbox'});
  };
  await expectPending(3);
  // Native dragging can emit a compatibility click at the release target.
  await card('alpha.txt').dragTo(target);
  await page.waitForFunction(()=>!editing.size && state.rows.find(r=>r.name==='alpha.txt')?.assigned);
  await expectPending(2);
  await target.dispatchEvent('click',{button:0,detail:1});
  await expectPending(2);
  // Intentional fresh click remains working, not blocked by drag protection.
  await target.click();
  assert.equal((await selection()).folder,dest);
  await page.click('#flow-pending');
  await expectPending(2);
  // Dragging and one-click physical archive both leave pending inspection active.
  await card('beta.txt').dragTo(target);
  await page.waitForFunction(()=>!editing.size && state.rows.find(r=>r.name==='beta.txt')?.assigned);
  await expectPending(1);
  await page.click('#archive-matched-button');
  await page.waitForFunction(()=>state.rows.length===1 && !state.action,null,{timeout:15000});
  await expectPending(1);
  for (const n of ['seed.txt','alpha.txt','beta.txt']) assert(fs.existsSync(path.join(dest,n)));
  assert(fs.existsSync(path.join(source,'last.txt')));
  // Last pending item may be routed without auto-switching or silently closing its drawer.
  await page.click('.pending-node .flow-screen-arrow');
  await expectPending(1,'pending');
  await page.evaluate(async ({dest}) => {
    state.boardTargets.add(dest); routingGroup=null; renderFlow({immediate:true});
  },{dest});
  await page.locator('#flow-file-list [data-flow-file]').dragTo(target);
  await page.waitForFunction(()=>!editing.size && state.rows.find(r=>r.name==='last.txt')?.assigned);
  await expectPending(0,'pending');
  assert.deepEqual(errors,[]);
  console.log('PASS: pending inbox scope retained after consecutive routes, trailing drop click, physical archive and last pending drawer item; explicit navigation still works');
})().catch(e => { console.error(e); process.exitCode=1; }).finally(async () => { if(app) await app.close(); fs.rmSync(home,{recursive:true,force:true}); });
