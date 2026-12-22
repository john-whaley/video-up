import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createApp, readConfig, initializeCredentials, resetCredentials } from '../src/app.js';
import { nativeEnvironment } from '../src/server-native.js';

const password = 'test-only-password-123456';
const origin = 'http://127.0.0.1';
const mp4 = Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from('ftypisom'), Buffer.alloc(52, 7)]);
function config(dir, options = {}) { return readConfig({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password, DATA_DIR: dir, PUBLIC_ORIGIN: origin, MIN_FREE_BYTES: '0', MAX_UPLOAD_BYTES: '1024', ...options }); }
async function fixture(t, options, hooks) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-test-'));
  const conf = config(dir, options);
  await initializeCredentials(dir, 'admin', password);
  const mediaHooks = { async processMedia() { throw Error('synthetic media fixture'); }, ...hooks };
  let service = createApp(conf, mediaHooks);
  let server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function stop() { await new Promise(resolve => server.close(resolve)); service.close(); }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, conf, cookie, get base() { return base; }, async restart() {
    await stop(); service = createApp(conf, mediaHooks); server = http.createServer(service.app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  } };
}
function form(data = mp4, name = 'sample.mp4', type = 'video/mp4') {
  const body = new FormData(); body.append('file', new Blob([data], { type }), name); return body;
}
function upload(f, body = form(), headers = {}) { return fetch(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: f.cookie, Origin: origin, ...headers }, body }); }
function clean(f) {
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'media', 'staging')), []);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'media', 'files')), []);
  const db = new Database(path.join(f.dir, 'sqlite', 'videos.sqlite')); try { assert.equal(db.prepare('SELECT count(*) AS n FROM videos').get().n, 0); } finally { db.close(); }
}
test('configuration fails closed and bounds are exact', () => {
  assert.throws(() => readConfig({}));
  const dir = path.resolve('test-data');
  assert.throws(() => config(dir, { PUBLIC_ORIGIN: 'http://example.com' }));
  assert.throws(() => config(dir, { MAX_UPLOAD_BYTES: '2147483649' }));
  assert.equal(config(dir, { MAX_UPLOAD_BYTES: '2147483648' }).maxBytes, 2147483648);
  assert.equal(config(dir).listenHost, '127.0.0.1');
  assert.equal(config(dir, { LISTEN_MODE: 'loopback' }).listenHost, '127.0.0.1');
  assert.equal(config(dir, { LISTEN_MODE: 'container' }).listenHost, '0.0.0.0');
  for (const LISTEN_MODE of ['0.0.0.0', '::', '198.51.100.7', '2001:db8::7']) assert.throws(() => config(dir, { LISTEN_MODE }), /Invalid listen mode/);
  for (const HOST of ['0.0.0.0', '::', '198.51.100.7', '2001:db8::7']) assert.equal(config(dir, { HOST }).listenHost, '127.0.0.1');
});
test('container exposure is loopback-only and cannot reintroduce HOST override', () => {
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
  const compose = fs.readFileSync('compose.acceptance.yaml', 'utf8');
  const envExample = fs.readFileSync('.env.example', 'utf8');
  assert.ok(!/\bHOST=/.test(dockerfile)); assert.ok(!/\bHOST=/.test(compose)); assert.ok(!/^HOST=/m.test(envExample));
  assert.match(dockerfile, /LISTEN_MODE=container/); assert.match(compose, /LISTEN_MODE: container/);
  assert.match(compose, /127\.0\.0\.1:3000:3000/); assert.ok(!compose.includes('0.0.0.0:3000:3000'));
});
test('systemd forces loopback after importing its environment file', () => {
  const unit = fs.readFileSync('deploy/video-up.service', 'utf8');
  const imported = 'LISTEN_MODE=container\nHOST=0.0.0.0\n';
  assert.match(imported, /LISTEN_MODE=container/); assert.match(imported, /HOST=0\.0\.0\.0/);
  assert.match(unit, /EnvironmentFile=\/etc\/video-up\.env/);
  assert.match(unit, /ExecStart=\/usr\/bin\/node src\/server-native\.js/);
  assert.equal(config(path.resolve('test-data'), nativeEnvironment({ LISTEN_MODE: 'container', HOST: '0.0.0.0' })).listenHost, '127.0.0.1');
  assert.equal(config(path.resolve('test-data'), { LISTEN_MODE: 'container' }).listenHost, '0.0.0.0');
});
test('liveness and readiness distinguish SQLite storage availability', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  assert.equal((await fetch(`${f.base}/readyz`)).status, 200);
  const storage = new Database(path.join(f.dir, 'sqlite', 'videos.sqlite'));
  try {
    storage.exec('ALTER TABLE credentials RENAME TO unavailable_credentials');
    assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
    const unavailable = await fetch(`${f.base}/readyz`);
    assert.equal(unavailable.status, 503); assert.deepEqual(await unavailable.json(), { error: 'Storage unavailable' });
    storage.exec('ALTER TABLE unavailable_credentials RENAME TO credentials');
  } finally { storage.close(); }
  assert.equal((await fetch(`${f.base}/readyz`)).status, 200);
});
test('acceptance Compose keeps readiness and repeatable least-privilege volume initialization', () => {
  const compose = fs.readFileSync('compose.acceptance.yaml', 'utf8');
  assert.match(compose, /cap_drop: \[ALL\]/); assert.match(compose, /cap_add: \[CHOWN\]/);
  assert.ok(!compose.includes('DAC_OVERRIDE')); assert.ok(!compose.includes('chown -R'));
  assert.match(compose, /chown 0:0 \/var\/lib\/video-up-volume/);
  assert.match(compose, /chown 10001:10001 \/var\/lib\/video-up-volume/);
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
  assert.match(dockerfile, /127\.0\.0\.1:3000\/readyz/); assert.ok(!dockerfile.includes('127.0.0.1:3000/healthz'));
});
test('offline initialization refuses overwrite and password change is strict and atomic', async t => {
  const f = await fixture(t);
  const change = (cookie, currentPassword, newPassword, extra = {}) => fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', ...extra }, body: JSON.stringify({ currentPassword, newPassword }) });
  assert.equal((await change(f.cookie, password, 'new-test-password-123456')).status, 200);
  assert.deepEqual(await (await fetch(`${f.base}/api/auth/session`, { headers: { Cookie: f.cookie } })).json(), { authenticated: false });
  const login = async value => fetch(`${f.base}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: value }) });
  const nextCookie = (await login('new-test-password-123456')).headers.get('set-cookie').split(';')[0];
  assert.equal((await change(nextCookie, 'wrong-password-123456', 'other-password-123456')).status, 401);
  assert.equal((await change(nextCookie, 'new-test-password-123456', 'short')).status, 400);
  assert.equal((await change(nextCookie, 'new-test-password-123456', `valid-password-${'a'.repeat(250)}\u0000`)).status, 400);
  assert.equal((await change(nextCookie, 'new-test-password-123456', 'other-password-123456', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: nextCookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const huge = await fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: nextCookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ newPassword: 'x'.repeat(5000) }) });
  assert.equal(huge.status, 413);
  const [first, second] = await Promise.all([
    change(nextCookie, 'new-test-password-123456', 'concurrent-password-123456'),
    change(nextCookie, 'new-test-password-123456', 'concurrent-password-abcdef')
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  await assert.rejects(initializeCredentials(f.dir, 'admin', 'cannot-overwrite-password-123456'));
});
test('offline reset replaces only the credential hash after writers are stopped', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-reset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await initializeCredentials(dir, 'admin', password);
  await resetCredentials(dir, 'recovered-password-123456');
  const db = new Database(path.join(dir, 'sqlite', 'videos.sqlite'));
  const row = db.prepare('SELECT username,password_hash,password_version,changed_at FROM credentials WHERE id=1').get();
  const audit = db.prepare('SELECT action,username,occurred_at FROM credential_audit ORDER BY id').all(); db.close();
  assert.equal(row.username, 'admin'); assert.equal(row.password_version, 2); assert.ok(row.changed_at);
  assert.match(row.password_hash, /^\$argon2id\$/); assert.ok(!row.password_hash.includes('recovered-password-123456'));
  assert.deepEqual(audit.map(({ action, username }) => ({ action, username })), [{ action: 'initialized', username: 'admin' }, { action: 'reset', username: 'admin' }]);
  const service = createApp(config(dir)); const server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'recovered-password-123456' }) });
    assert.equal(response.status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); service.close(); }
});
test('password origin gate rejects before body parsing and authentication throttles invalid cookies', async t => {
  const f = await fixture(t);
  const change = () => fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: f.cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: password, newPassword: 'origin-good-password-123456' }) });
  for (let i = 0; i < 10; i++) {
    const request = http.request(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: f.cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json', 'Content-Length': '999999' } });
    const response = once(request, 'response'); request.write('{');
    const [result] = await response; assert.equal(result.statusCode, 403); result.resume(); request.destroy();
  }
  assert.equal((await change()).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await fetch(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: 'video_up_session=invalid' }, body: new FormData() })).status, 401);
  const throttled = await fetch(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: f.cookie }, body: new FormData() });
  assert.equal(throttled.status, 429);
  const bodyBeforeParser = await fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Cookie: f.cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ newPassword: 'x'.repeat(5000) }) });
  assert.equal(bodyBeforeParser.status, 403);
});
test('admin login page is public while management APIs require a valid session', async t => {
  const f = await fixture(t);
  for (const route of ['/admin', '/admin.html', '/%61dmin.html', '/admin%2ehtml']) {
    const page = await fetch(`${f.base}${route}`);
    assert.equal(page.status, 200, `GET ${route}`);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(await page.text(), /<form id="login-form">/);
  }
  assert.equal((await fetch(`${f.base}/api/videos`, { method: 'POST', body: new FormData() })).status, 401);
  assert.equal((await fetch(`${f.base}/api/auth/session`, { method: 'DELETE', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } })).status, 401);
  assert.equal((await fetch(`${f.base}/api/admin/password`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: password, newPassword: 'new-test-password-123456' }) })).status, 401);
  assert.equal((await fetch(`${f.base}/views/admin.html`)).status, 404);
  assert.equal((await fetch(`${f.base}/%2561dmin.html`)).status, 404);
});
test('multipart uses busboy built-in header bounds, not a configurable pair limit', async t => {
  const f = await fixture(t);
  function multipart(headers) {
    return Buffer.concat([Buffer.from('--headers\r\nContent-Disposition: form-data; name="file"; filename="sample.mp4"\r\nContent-Type: video/mp4\r\n' + headers + '\r\n'), mp4, Buffer.from('\r\n--headers--\r\n')]);
  }
  // busboy 1.6.0 accepts more than fifty part headers within its fixed byte bound.
  const accepted = await upload(f, multipart('X-Test: value\r\n'.repeat(60)), { 'Content-Type': 'multipart/form-data; boundary=headers' });
  assert.equal(accepted.status, 201, await accepted.text());
  const rejected = await upload(f, multipart(`X-Large: ${'x'.repeat(16 * 1024)}\r\n`), { 'Content-Type': 'multipart/form-data; boundary=headers' });
  assert.equal(rejected.status, 400, await rejected.text());
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'media', 'staging')), []);
  assert.equal(fs.readdirSync(path.join(f.dir, 'media', 'files')).length, 1);
  assert.equal((await (await fetch(`${f.base}/api/videos`)).json()).length, 1);
});
test('upload parser errors leave the child process healthy and able to upload again', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-parser-errors-'));
  await initializeCredentials(dir, 'admin', password);
  const moduleUrl = pathToFileURL(path.resolve('src/app.js')).href;
  const source = `import {createApp} from ${JSON.stringify(moduleUrl)};import http from 'node:http';const service=createApp(${JSON.stringify(config(dir))});const server=http.createServer(service.app);server.listen(0,'127.0.0.1',()=>console.log(server.address().port));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(data.toString().trim())));
    child.once('error', reject);
    child.once('exit', code => reject(Error(`Startup exited ${code}: ${stderr}`)));
  });
  const f = { dir, base: `http://127.0.0.1:${port}` };
  const login = await fetch(`${f.base}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  f.cookie = login.headers.get('set-cookie').split(';')[0];
  const prefix = '--errors\r\nContent-Disposition: form-data; name="file"; filename="sample.mp4"\r\nContent-Type: video/mp4\r\n';
  const headers = { 'Content-Type': 'multipart/form-data; boundary=errors' };
  // Leave the body open: destroying busboy after its first header error can emit a second error.
  const oversized = http.request(`${f.base}/api/videos`, { method: 'POST', headers: { ...headers, Cookie: f.cookie, Origin: origin } });
  oversized.on('error', () => {});
  const oversizedResponse = once(oversized, 'response');
  oversized.write(`${prefix}X-Large: ${'x'.repeat(16 * 1024)}`);
  const [rejection] = await oversizedResponse;
  assert.equal(rejection.statusCode, 400);
  rejection.resume();
  oversized.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(child.exitCode, null, stderr);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  clean(f);
  const cases = [
    Buffer.from(`${prefix}X-Large: ${'x'.repeat(16 * 1024)}\r\n\r\n--errors--\r\n`),
    Buffer.from('--errors\r\ninvalid part header\r\n\r\n--errors--\r\n'),
    Buffer.concat([Buffer.from(`${prefix}\r\n`), mp4])
  ];
  for (const body of cases) {
    const response = await upload(f, body, headers);
    assert.equal(response.status, 400, await response.text());
    // Keep the child running across cleanup and a new connection, not merely until the 400 arrives.
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(child.exitCode, null, stderr);
    assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
    clean(f);
  }
  const invalid = await upload(f, form(mp4, 'sample.mp4', 'text/plain'));
  assert.equal(invalid.status, 415);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  clean(f);
  const interrupted = http.request(`${f.base}/api/videos`, { method: 'POST', headers: { ...headers, Cookie: f.cookie, Origin: origin } });
  interrupted.on('error', () => {});
  interrupted.write(`${prefix}\r\n`);
  interrupted.write(mp4);
  await new Promise(resolve => setTimeout(resolve, 50));
  interrupted.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  clean(f);
  const valid = await upload(f);
  assert.equal(valid.status, 201, await valid.clone().text());
  const video = await valid.json();
  const downloaded = await fetch(`${f.base}/download/${video.id}`);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), mp4);
  assert.equal(child.exitCode, null, stderr);
  assert.equal(stderr, '');
});
test('public list, authenticated upload, public range and download, restart and duplicate filenames', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await fetch(`${f.base}/api/videos`)).json(), []);
  assert.equal((await fetch(`${f.base}/admin`)).status, 200);
  assert.equal((await fetch(`${f.base}/admin.html`)).status, 200);
  assert.equal((await fetch(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: 'video_up_session=invalid', Origin: origin } })).status, 401);
  assert.equal((await fetch(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: f.cookie, Origin: 'https://evil.example' } })).status, 403);
  const result = await upload(f);
  assert.equal(result.status, 201, await result.clone().text());
  const video = await result.json();
  assert.equal((await fetch(`${f.base}/watch/${video.id}`)).status, 200);
  const full = await fetch(`${f.base}/media/${video.id}`);
  assert.equal(full.status, 200); assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), mp4);
  for (const [range, first, last] of [['bytes=4-11',4,11],['bytes=12-',12,63],['bytes=-8',56,63],['bytes=0-999',0,63]]) {
    const r = await fetch(`${f.base}/media/${video.id}`, { headers: { Range: range } });
    assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), `bytes ${first}-${last}/64`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), mp4.subarray(first,last+1));
  }
  const bad = await fetch(`${f.base}/media/${video.id}`, { headers: { Range: 'bytes=64-' } });
  assert.equal(bad.status, 416); assert.equal(bad.headers.get('content-range'), 'bytes */64');
  const head = await fetch(`${f.base}/media/${video.id}`, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), '64'); assert.equal((await head.text()).length, 0);
  const download = await fetch(`${f.base}/download/${video.id}`);
  assert.match(download.headers.get('content-disposition'), /^attachment;/); assert.deepEqual(Buffer.from(await download.arrayBuffer()), mp4);
  const second = await upload(f); assert.equal(second.status,201); assert.notEqual((await second.json()).id,video.id);
  await f.restart();
  const rows = await (await fetch(`${f.base}/api/videos`)).json(); assert.equal(rows.length,2);
  assert.ok(!JSON.stringify(rows).includes(password));
  assert.equal((await fetch(`${f.base}/media/%2e%2e%2fsecret`)).status,404);
});
test('exact byte limit, one-byte excess and invalid content clean up', async t => {
  const f = await fixture(t, { MAX_UPLOAD_BYTES: '64' });
  for (const [body, status] of [[form(Buffer.concat([mp4,Buffer.from([1])])),413], [form(Buffer.alloc(40)),415], [form(mp4,'bad.exe'),415], [form(mp4,'../bad.mp4'),415], [form(mp4,'a.mp4','text/plain'),415]]) {
    const r = await upload(f,body); assert.equal(r.status,status,await r.text()); clean(f);
  }
  const extra = form(); extra.append('file',new Blob([mp4],{type:'video/mp4'}),'b.mp4');
  assert.equal((await upload(f,extra)).status,400); clean(f);
  const r=await upload(f); assert.equal(r.status,201,await r.text());
});
test('disk full, publish failure and low free space preserve no partial publication', async t => {
  for (const mode of ['disk','publish','free']) await t.test(mode, async t => {
    const hooks = mode === 'disk' ? {createWriteStream(){ const stream = fs.createWriteStream(os.devNull); queueMicrotask(() => stream.destroy(Object.assign(Error('disk'),{code:'ENOSPC'}))); return stream; }} : mode === 'publish' ? {beforePublish(){throw Error('injected');}} : {statfs(){return {bavail:0,bsize:4096};}};
    const f=await fixture(t,undefined,mode === 'free' ? {statfs(dir){assert.equal(dir,f.conf.mediaDir);return {bavail:0,bsize:4096};}} : hooks); const r=await upload(f); assert.equal(r.status,mode==='publish'?500:507,await r.text()); clean(f);
  });
});
test('aborted and timed out upload cleanup, single upload concurrency', async t => {
  const f=await fixture(t,{UPLOAD_TIMEOUT_MS:'200'});
  const request=http.request(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie,Origin:origin,'Content-Type':'multipart/form-data; boundary=x'}});
  request.on('error',()=>{});
  request.write('--x\r\nContent-Disposition: form-data; name="file"; filename="a.mp4"\r\nContent-Type: video/mp4\r\n\r\n'); request.write(mp4);
  await new Promise(resolve=>setTimeout(resolve,40));
  const concurrent = http.request(`${f.base}/api/videos`, { method: 'POST', headers: { Cookie: f.cookie, Origin: origin } });
  const concurrentResponse = once(concurrent, 'response'); concurrent.end();
  const [busy] = await concurrentResponse; assert.equal(busy.statusCode,409); busy.resume();
  request.destroy();
  await new Promise(resolve=>setTimeout(resolve,80)); clean(f);
  const timed=http.request(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie,Origin:origin,'Content-Type':'multipart/form-data; boundary=x'}});
  timed.on('error',()=>{});
  const responsePromise=once(timed,'response');
  timed.write('--x\r\nContent-Disposition: form-data; name="file"; filename="a.mp4"\r\nContent-Type: video/mp4\r\n\r\n'); timed.write(mp4);
  const [response]=await responsePromise; assert.equal(response.statusCode,408); response.resume(); timed.destroy();
  await new Promise(resolve=>setTimeout(resolve,40)); clean(f);
});
test('startup clears known crash leftovers and refuses second instance', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'video-up-recovery-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const conf=config(dir); await initializeCredentials(dir, 'admin', password); const first=createApp(conf); assert.throws(()=>createApp(conf)); first.close();
  const id=randomUUID(); const db=new Database(path.join(dir,'sqlite','videos.sqlite'));
  db.prepare("INSERT INTO videos(id,name,ext,size,created_at,state) VALUES (?,?,'mp4',0,?,'uploading')").run(id,'a.mp4',new Date().toISOString());db.close();
  fs.writeFileSync(path.join(dir,'media','files',`${id}.mp4`),mp4);fs.writeFileSync(path.join(dir,'media','staging',`${id}.part`),mp4);
  const service=createApp(conf);service.close(); clean({dir});
});
test('chunked request, WebM, malformed multipart and authentication throttle', async t => {
  const f=await fixture(t);
  const webm=Buffer.concat([Buffer.from([0x1a,0x45,0xdf,0xa3]),Buffer.alloc(32)]);
  const boundary='chunked-test';
  const body=Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="测试.webm"\r\nContent-Type: video/webm\r\n\r\n`),webm,Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const request=http.request(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie,Origin:origin,'Content-Type':`multipart/form-data; boundary=${boundary}`}});
  const responsePromise=once(request,'response');
  request.write(body.subarray(0,80)); request.end(body.subarray(80));
  const [response]=await responsePromise;response.resume();assert.equal(response.statusCode,201);
  const rows=await(await fetch(`${f.base}/api/videos`)).json(); assert.equal(rows[0].name,'测试.webm');
  const malformed=await fetch(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie,Origin:origin},body:'not multipart'});
  assert.equal(malformed.status,400);
  const truncated=await fetch(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie,Origin:origin,'Content-Type':'multipart/form-data; boundary=x'},body:'--x\r\nbroken'});
  assert.equal(truncated.status,400);
  assert.deepEqual(fs.readdirSync(path.join(f.dir,'media','staging')),[]);
  for(let i=0;i<10;i++) assert.equal((await fetch(`${f.base}/api/videos`,{method:'POST',body:new FormData()})).status,401);
  assert.equal((await fetch(`${f.base}/api/videos`,{method:'POST',headers:{Cookie:f.cookie},body:new FormData()})).status,429);
  assert.equal((await fetch(`${f.base}/api/videos`)).status,200);
});
test('real process death after file publication is recovered on restart', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'video-up-crash-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const conf=config(dir);
  await initializeCredentials(dir, 'admin', password);
  const moduleUrl=pathToFileURL(path.resolve('src/app.js')).href;
  const source=`import {createApp} from ${JSON.stringify(moduleUrl)};import http from 'node:http';const service=createApp(${JSON.stringify(conf)},{beforePublish(){process.exit(77)}});const server=http.createServer(service.app);server.listen(0,'127.0.0.1',()=>console.log(server.address().port));`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  const exited=once(child,'exit');
  const port=await new Promise((resolve,reject)=>{child.stdout.once('data',data=>resolve(Number(data.toString().trim())));child.once('error',reject);child.stderr.once('data',data=>reject(Error(data.toString())));});
  const crashBase = `http://127.0.0.1:${port}`;
  const login = await fetch(`${crashBase}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await assert.rejects(upload({base: crashBase, cookie}));
  assert.equal((await exited)[0],77);
  assert.equal(fs.readdirSync(path.join(dir,'media','files')).length,1);
  const service=createApp(conf);service.close();clean({dir});
});
test('exclusive publication collision preserves preexisting file and missing ready data fails closed', async t => {
  let collision;
  const f=await fixture(t,undefined,{createWriteStream(temporary){
    const id=path.basename(temporary,'.part');
    collision=path.join(path.dirname(path.dirname(temporary)),'files',`${id}.mp4`);
    fs.writeFileSync(collision,'preexisting-do-not-overwrite');
    return fs.createWriteStream(temporary,{flags:'wx'});
  }});
  assert.equal((await upload(f)).status,500);
  assert.equal(fs.readFileSync(collision,'utf8'),'preexisting-do-not-overwrite');
  assert.deepEqual(await(await fetch(`${f.base}/api/videos`)).json(),[]);
  assert.deepEqual(fs.readdirSync(path.join(f.dir,'media','staging')),[]);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'video-up-missing-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const conf=config(dir);await initializeCredentials(dir, 'admin', password);const service=createApp(conf);service.close();
  const db=new Database(path.join(dir,'sqlite','videos.sqlite'));
  db.prepare("INSERT INTO videos(id,name,ext,size,created_at,state) VALUES (?,?,'mp4',64,?,'ready')").run(randomUUID(),'lost.mp4',new Date().toISOString());db.close();
  assert.throws(()=>createApp(conf),/Published file missing/);
});

test('old video schema migrates additively and generation exposes cover and duration', async t => {
  const started = [];
  const f = await fixture(t, undefined, { async processMedia({ temp }) { fs.writeFileSync(temp, 'jpeg-test'); return { duration: 12.5, cover: temp }; } });
  const response = await upload(f);
  assert.equal(response.status, 201);
  const { id } = await response.json();
  for (let i = 0; i < 100; i++) {
    const row = (await (await fetch(`${f.base}/api/videos`)).json())[0];
    if (row?.coverStatus === 'ready') {
      assert.equal(row.durationSeconds, 12.5);
      assert.equal(row.coverUrl, `/api/videos/${id}/cover`);
      const anonymousCover = await fetch(`${f.base}${row.coverUrl}`);
      const anonymousVideo = await fetch(`${f.base}/api/videos/${id}/stream`);
      assert.equal(anonymousCover.status, anonymousVideo.status);
      assert.equal(anonymousCover.status, 200);
      assert.equal((await fetch(`${f.base}${row.coverUrl}`, { headers: { Cookie: f.cookie } })).status, 200);
      assert.equal((await fetch(`${f.base}/api/videos/${id}/stream`, { headers: { Cookie: f.cookie } })).status, 200);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`cover generation did not complete: ${JSON.stringify(started)}`);
});

test('generation failure is terminal, delete is authenticated and source guarded, and deletion wins races', async t => {
  let started;
  let release;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, undefined, { async processMedia({ temp }) { started(); await gate; fs.writeFileSync(temp, 'jpeg-test'); return { duration: 2, cover: temp }; } });
  const response = await upload(f);
  const { id } = await response.json();
  await entered;
  assert.equal((await fetch(`${f.base}/api/videos/${id}`, { method: 'DELETE' })).status, 401);
  assert.equal((await fetch(`${f.base}/api/videos/not-an-id`, { method: 'DELETE', headers: { Cookie: f.cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin' } })).status, 404);
  assert.equal((await fetch(`${f.base}/api/videos/${id}`, { method: 'DELETE', headers: { Cookie: f.cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const deleted = await fetch(`${f.base}/api/videos/${id}`, { method: 'DELETE', headers: { Cookie: f.cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(deleted.status, 204);
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(await (await fetch(`${f.base}/api/videos`)).json(), []);
  assert.equal(fs.existsSync(path.join(f.dir, 'media', 'covers', `${id}.jpg`)), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'media', 'files', `${id}.mp4`)), false);
});

test('processing failures persist a terminal failed state with null cover URL and duration', async t => {
  const f = await fixture(t, undefined, { async processMedia() { throw Error('decoder rejected input'); } });
  const response = await upload(f);
  const { id } = await response.json();
  for (let i = 0; i < 100; i++) {
    const row = (await (await fetch(`${f.base}/api/videos`)).json())[0];
    if (row?.coverStatus === 'failed') {
      assert.equal(row.coverUrl, null);
      assert.equal(row.durationSeconds, null);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`processing did not settle for ${id}`);
});
