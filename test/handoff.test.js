import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createApp, readConfig, initializeCredentials, resetCredentials } from '../src/app.js';

const password = 'worker-test-password-123';
const origin = 'http://127.0.0.1';
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(52)]);
test('handoff login cookie, upload, public range streaming and session invalidation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-handoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: origin, MIN_FREE_BYTES: '0', MAX_UPLOAD_BYTES: '1024' });
  await initializeCredentials(root, 'admin', password);
  const service = createApp(config);
  const server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); service.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-origin' };
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/); assert.doesNotMatch(cookie, /Secure/); assert.match(cookie, /SameSite=Lax/); assert.match(cookie, /Max-Age=43200/);
  const session = cookie.split(';')[0];
  const sessionStatus = await fetch(`${base}/api/auth/session`, { headers: { Cookie: session } });
  assert.equal(sessionStatus.status, 200); assert.equal(sessionStatus.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await sessionStatus.json(), { authenticated: true });
  const body = new FormData(); body.append('file', new Blob([mp4], { type: 'video/mp4' }), 'sample.mp4');
  const uploaded = await fetch(`${base}/api/videos`, { method: 'POST', headers: { ...headers, Cookie: session }, body });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const video = await uploaded.json();
  const partial = await fetch(`${base}/api/videos/${video.id}/stream`, { headers: { Range: 'bytes=4-11' } });
  assert.equal(partial.status, 206); assert.equal(partial.headers.get('content-range'), 'bytes 4-11/64');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), mp4.subarray(4, 12));
  const download = await fetch(`${base}/api/videos/${video.id}/download`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), mp4);
  const changed = await fetch(`${base}/api/admin/password`, { method: 'POST', headers: { ...headers, Cookie: session, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: password, newPassword: 'rotated-worker-password-456' }) });
  assert.equal(changed.status, 200);
  const rejected = await fetch(`${base}/api/videos`, { method: 'POST', headers: { ...headers, Cookie: session }, body: new FormData() });
  assert.equal(rejected.status, 401);
  const invalidSession = await fetch(`${base}/api/auth/session`, { headers: { Cookie: session } });
  assert.equal(invalidSession.status, 401); assert.equal(invalidSession.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await invalidSession.json(), { authenticated: false });
  assert.equal(fs.existsSync(path.join(root, 'sqlite', 'videos.sqlite')), true);
  assert.equal(fs.existsSync(path.join(root, 'media', 'files', `${video.id}.mp4`)), true);
});

test('session status rejects missing and malformed cookies without caching', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: origin });
  await initializeCredentials(config, 'admin', password);
  const service = createApp(config); const server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); service.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/session`, { headers: { Cookie: 'video_up_session=garbage' } });
  assert.equal(response.status, 401); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { authenticated: false });
  const login = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
    method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const token = login.headers.get('set-cookie').split(';')[0].split('=')[1];
  const db = new Database(path.join(root, 'sqlite', 'videos.sqlite'));
  try { db.prepare('UPDATE sessions SET expires_at=0 WHERE token_hash=?').run(createHash('sha256').update(token).digest('hex')); }
  finally { db.close(); }
  const expired = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/session`, { headers: { Cookie: `video_up_session=${token}` } });
  assert.equal(expired.status, 401); assert.deepEqual(await expired.json(), { authenticated: false });
});

test('HTTPS origin always marks the session cookie Secure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-secure-cookie-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const httpsOrigin = 'https://videos.example.test';
  const config = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: httpsOrigin });
  await initializeCredentials(config, 'admin', password);
  const service = createApp(config); const server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); service.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`, {
    method: 'POST', headers: { Origin: httpsOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /; Secure(?:;|$)/);
});

test('configured credential tools target SQLITE_DIR and upload space checks MEDIA_DIR', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-separated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sqlite = path.join(root, 'database'); const media = path.join(root, 'objects');
  const config = readConfig({ DATA_DIR: root, SQLITE_DIR: sqlite, MEDIA_DIR: media, PUBLIC_ORIGIN: origin, MIN_FREE_BYTES: '0' });
  await initializeCredentials(config, 'admin', password);
  assert.ok(fs.existsSync(path.join(sqlite, 'videos.sqlite')));
  await resetCredentials(config, 'rotated-worker-password-456');
  const seen = [];
  const service = createApp(config, { statfs(dir) { seen.push(dir); return { bavail: 1000, bsize: 4096 }; } });
  const server = http.createServer(service.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); service.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'rotated-worker-password-456' }) });
  assert.equal(login.status, 200);
  const body = new FormData(); body.append('file', new Blob([mp4], { type: 'video/mp4' }), 'sample.mp4');
  const upload = await fetch(`${base}/api/videos`, { method: 'POST', headers: { Origin: origin, Cookie: login.headers.get('set-cookie').split(';')[0] }, body });
  assert.equal(upload.status, 201, await upload.text());
  assert.deepEqual(seen, [media]);
});

test('legacy DATA_DIR files migrate into separate configured directories', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-migrate-'));
  try {
    fs.mkdirSync(path.join(root, 'files')); fs.mkdirSync(path.join(root, 'staging'));
    fs.writeFileSync(path.join(root, 'files', 'old.mp4'), 'old');
    const config = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: origin });
    await initializeCredentials(root, 'admin', password);
    assert.equal(config.databaseDir, path.join(root, 'sqlite')); assert.equal(config.mediaDir, path.join(root, 'media'));
    assert.equal(fs.existsSync(path.join(root, 'media', 'files', 'old.mp4')), true);
    assert.equal(fs.existsSync(path.join(root, 'sqlite', 'videos.sqlite')), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('initialization tightens private directories and preserves explicitly managed directory modes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-modes-'));
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-custom-modes-'));
  const sqlite = path.join(customRoot, 'shared-sqlite'); const media = path.join(customRoot, 'shared-media');
  try {
    fs.mkdirSync(path.join(root, 'sqlite'), { mode: 0o777 });
    fs.mkdirSync(path.join(root, 'media', 'files'), { recursive: true, mode: 0o777 });
    fs.mkdirSync(path.join(root, 'media', 'staging'), { mode: 0o777 });
    await initializeCredentials(root, 'admin', password);
    const defaultConfig = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: origin });
    const dbPath = path.join(root, 'sqlite', 'videos.sqlite');
    fs.chmodSync(dbPath, 0o666);
    const opened = createApp(defaultConfig);
    opened.close();
    fs.mkdirSync(sqlite, { mode: 0o700 }); fs.chmodSync(sqlite, 0o777);
    fs.mkdirSync(media, { mode: 0o700 }); fs.chmodSync(media, 0o777);
    const config = readConfig({ DATA_DIR: customRoot, SQLITE_DIR: sqlite, MEDIA_DIR: media, PUBLIC_ORIGIN: origin });
    await initializeCredentials({ dataDir: customRoot, databaseDir: config.databaseDir, mediaDir: config.mediaDir }, 'admin', password);
    const mode = p => fs.statSync(p).mode & 0o777;
    assert.equal(mode(path.join(root, 'sqlite')), 0o700);
    assert.equal(mode(path.join(root, 'media', 'files')), 0o700);
    assert.equal(mode(path.join(root, 'media', 'staging')), 0o700);
    assert.equal(mode(dbPath), 0o600);
    assert.equal(mode(sqlite), 0o777);
    assert.equal(mode(media), 0o777);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(customRoot, { recursive: true, force: true }); }
});

test('legacy migration refuses an existing destination and retries without losing either file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-migrate-conflict-'));
  const source = path.join(root, 'files', 'same.mp4'); const target = path.join(root, 'media', 'files', 'same.mp4');
  try {
    fs.mkdirSync(path.dirname(source)); fs.mkdirSync(path.join(root, 'media', 'files'), { recursive: true });
    fs.writeFileSync(source, 'legacy-data'); fs.writeFileSync(target, 'existing-data');
    const config = readConfig({ DATA_DIR: root, PUBLIC_ORIGIN: origin });
    await assert.rejects(initializeCredentials(root, 'admin', password));
    assert.equal(fs.readFileSync(source, 'utf8'), 'legacy-data');
    assert.equal(fs.readFileSync(target, 'utf8'), 'existing-data');
    fs.unlinkSync(target);
    await initializeCredentials(root, 'admin', password);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'legacy-data');
    assert.equal(fs.existsSync(path.join(config.databaseDir, 'videos.sqlite')), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('legacy migration copies and fsyncs files across devices before unlinking sources', async t => {
  const mount = '/dev/shm';
  try { fs.accessSync(mount, fs.constants.W_OK); } catch { t.skip('no writable second filesystem available'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-up-migrate-cross-'));
  const media = fs.mkdtempSync(path.join(mount, 'video-up-migrate-cross-'));
  const source = path.join(root, 'files', 'cross.mp4'); const target = path.join(media, 'files', 'cross.mp4');
  try {
    fs.mkdirSync(path.dirname(source)); fs.writeFileSync(source, 'cross-device-data');
    fs.mkdirSync(path.join(media, 'files')); fs.writeFileSync(target, 'keep-existing');
    const storage = { dataDir: root, databaseDir: path.join(root, 'sqlite'), mediaDir: media };
    await assert.rejects(initializeCredentials(storage, 'admin', password));
    assert.equal(fs.readFileSync(source, 'utf8'), 'cross-device-data');
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep-existing');
    fs.unlinkSync(target);
    await initializeCredentials(storage, 'admin', password);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'cross-device-data');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(media, { recursive: true, force: true }); }
});
