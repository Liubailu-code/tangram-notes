import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDatabase, Store } from '../server/store.mjs';
import { enqueueJob } from '../server/jobs.mjs';

mkdirSync('.tmp', { recursive: true });
const root = mkdtempSync(resolve('.tmp/restart-check-'));
const db = openDatabase(join(root, 'tangram.db'));
const store = new Store({ db });
const noteId = store.apply({ type: 'node.create', title: '崩溃时尚未处理的笔记', raw_text: '原始笔记\n不能丢失', status: 'inbox' })[0].target_id;
const interrupted = enqueueJob(db, 'advise', { nodeId: noteId }, { dedupeKey: 'recover-test' });
db.prepare("UPDATE jobs SET status='running', attempts=1 WHERE id=?").run(interrupted);
db.close();
let processHandle;
let base;
let count = 0;
const check = (name, value) => { assert.ok(value, name); console.log('ok ' + name); count++; };
async function launch() {
  processHandle = spawn(process.execPath, ['server/main.mjs'], { env: { ...process.env, TANGRAM_ROOT: root, PORT: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = await new Promise((resolveReady, reject) => {
    let text = '';
    const timeout = setTimeout(() => reject(new Error('Server startup timeout')), 10000);
    processHandle.on('error', reject);
    processHandle.on('exit', code => reject(new Error('Server exited: ' + code)));
    processHandle.stdout.on('data', chunk => {
      text += chunk;
      for (const line of text.split('\n')) {
        try { const item = JSON.parse(line); if (item.ready) { clearTimeout(timeout); resolveReady(item); return; } } catch {}
      }
    });
  });
  base = `http://127.0.0.1:${ready.port}`;
}
async function stop() {
  if (!processHandle || processHandle.exitCode != null) return;
  const done = new Promise(resolveDone => processHandle.once('exit', resolveDone));
  processHandle.kill();
  await done;
}
async function req(path, body) {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data;
}
async function until(fn) {
  const end = Date.now() + 15000;
  do { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } while (Date.now() < end);
  throw new Error('Timed out waiting for worker');
}
try {
  await launch();
  await until(async () => (await req('/api/jobs')).jobs.find(j => j.id === interrupted)?.status === 'done');
  check('server recovers interrupted work from persisted running state', (await req('/api/jobs')).jobs.find(j => j.id === interrupted)?.attempts === 2);
  check('recovering background work retains original text', (await req(`/api/nodes/${noteId}`)).node.raw_text === '原始笔记\n不能丢失');
  const body = { requestId: 'restart-mixed-summary', summarize: true, items: [{ kind: 'text', text: '图文同存的原始内容\n这段话在 OCR 和总结后仍应存在。', group: 'one' }, { kind: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr9sAAAAASUVORK5CYII=', group: 'one' }] };
  const saved = await req('/api/capture', body);
  const id = saved.results[0].nodeId;
  check('capture acknowledges durable content immediately', saved.saved === true);
  await until(async () => (await req(`/api/nodes/${id}`)).node.summarized);
  const note = await req(`/api/nodes/${id}`);
  check('OCR and requested summary run after durable capture', note.node.summarized && note.derivations.length > 0);
  check('OCR and summary preserve original mixed text', note.node.raw_text.startsWith(body.items[0].text));
  await stop();
  await launch();
  check('process restart preserves saved notes and summary', (await req(`/api/nodes/${id}`)).node.summarized);
  check('process restart retains the idempotency receipt', (await req('/api/capture', body)).results[0].nodeId === id);
  const asset = (await req(`/api/nodes/${id}`)).assets[0];
  check('process restart retains original image bytes', Buffer.from(await (await fetch(base + asset.url)).arrayBuffer()).equals(Buffer.from(body.items[1].data, 'base64')));
  check('recovery and OCR retain event consistency', (await req('/api/health')).replay.ok);
  console.log(JSON.stringify({ passed: count, root }));
} finally { await stop(); }
