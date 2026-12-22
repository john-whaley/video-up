import express from 'express';
import Busboy from 'busboy';
import Database from 'better-sqlite3';
import { randomUUID, randomBytes, createHash, timingSafeEqual, scrypt as scryptCallback } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const runFile = promisify(execFile);

const MAX = 2 ** 31;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const adminPage = fileURLToPath(new URL('../views/admin.html', import.meta.url));
const PASSWORD_MIN = 15;
const PASSWORD_MAX = 256;
const PASSWORD_BODY_MAX = 4096;
const LEGACY_SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const SESSIONS = new Map();
const LISTEN_MODES = Object.freeze({ loopback: '127.0.0.1', container: '0.0.0.0' });
function problem(status, message) { return Object.assign(new Error(message), { status }); }
function number(value, fallback, min, max) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error('Invalid configuration');
  return n;
}
export function readConfig(env) {
  const origin = new URL(env.PUBLIC_ORIGIN);
  if (!['https:', 'http:'].includes(origin.protocol) || origin.origin !== env.PUBLIC_ORIGIN || origin.username || origin.password || (origin.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))) throw Error('HTTPS origin required');
  const legacyRoot = env.DATA_DIR;
  const databaseDir = env.SQLITE_DIR || (legacyRoot && path.join(legacyRoot, 'sqlite'));
  const mediaDir = env.MEDIA_DIR || (legacyRoot && path.join(legacyRoot, 'media'));
  if (![databaseDir, mediaDir].every(v => v && path.isAbsolute(v))) throw Error('Absolute SQLITE_DIR and MEDIA_DIR required');
  if (path.resolve(databaseDir) === path.resolve(mediaDir)) throw Error('SQLite and media directories must be separate');
  const listenMode = env.LISTEN_MODE === undefined ? 'loopback' : env.LISTEN_MODE;
  if (!Object.hasOwn(LISTEN_MODES, listenMode)) throw Error('Invalid listen mode');
  return {
    origin: origin.origin, databaseDir: path.resolve(databaseDir), mediaDir: path.resolve(mediaDir),
    dataDir: legacyRoot ? path.resolve(legacyRoot) : path.dirname(path.resolve(databaseDir)),
    // HOST is deliberately ignored. Only a narrow topology enum can opt into container networking.
    listenHost: LISTEN_MODES[listenMode], listenMode, port: number(env.PORT, 3000, 1, 65535),
    maxBytes: number(env.MAX_UPLOAD_BYTES, MAX, 1, MAX),
    uploadTimeoutMs: number(env.UPLOAD_TIMEOUT_MS, 3600000, 100, 86400000),
    minFreeBytes: number(env.MIN_FREE_BYTES, 268435456, 0, Number.MAX_SAFE_INTEGER)
  };
}
function validPassword(value) {
  return typeof value === 'string' && [...value].length >= PASSWORD_MIN && [...value].length <= PASSWORD_MAX && !/[\x00-\x1f\x7f-\x9f]/u.test(value);
}
export async function passwordHash(password) {
  if (!validPassword(password)) throw Error('Invalid password');
  return argonHash(password, { memoryCost: 65536, timeCost: 3, parallelism: 1 });
}
export async function verifyPassword(password, encoded) {
  if (typeof encoded !== 'string') return false;
  if (encoded.startsWith('$argon2id$')) {
    try { return await argonVerify(encoded, password); } catch { return false; }
  }
  try {
    const value = JSON.parse(encoded);
    if (value.kdf !== 'scrypt' || value.version !== 1 || value.N !== LEGACY_SCRYPT.N || value.r !== LEGACY_SCRYPT.r || value.p !== LEGACY_SCRYPT.p) return false;
    const salt = Buffer.from(value.salt, 'base64'), expected = Buffer.from(value.derived, 'base64');
    const actual = await new Promise((resolve, reject) => scryptCallback(password, salt, expected.length, LEGACY_SCRYPT, (error, result) => error ? reject(error) : resolve(result)));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}
function storagePaths(root) { return { databaseDir: path.join(root, 'sqlite'), mediaDir: path.join(root, 'media') }; }
function storageConfig(value) {
  if (typeof value === 'string') {
    const root = path.resolve(value);
    return { root, ...storagePaths(root) };
  }
  const root = path.resolve(value.dataDir || value.legacyRoot || path.dirname(path.resolve(value.databaseDir)));
  const defaults = value.legacyRoot || value.dataDir ? storagePaths(root) : {};
  const databaseValue = value.databaseDir || defaults.databaseDir;
  const mediaValue = value.mediaDir || defaults.mediaDir;
  if (!databaseValue || !mediaValue) throw Error('Database and media directories are required');
  const databaseDir = path.resolve(databaseValue);
  const mediaDir = path.resolve(mediaValue);
  return { root, databaseDir, mediaDir };
}
function relocate(source, target) {
  // link() is an atomic no-replace operation on the same filesystem. Unlike
  // rename(), it cannot silently replace an existing user's destination.
  try {
    fs.linkSync(source, target);
    fs.unlinkSync(source);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(target, 'r');
    try { fs.fsyncSync(fd); } catch (syncError) {
      fs.unlinkSync(target);
      throw syncError;
    } finally { fs.closeSync(fd); }
    fs.unlinkSync(source);
  }
}
function ensureDirectory(dir, privateMode) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe storage directory');
  // Tighten directories managed as private app state. Explicit SQLITE_DIR and
  // MEDIA_DIR parents may be operator-managed shared mounts; preserve their mode.
  if (privateMode && (stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}
function initializeDirs(root, configured = storagePaths(root)) {
  const paths = configured;
  ensureDirectory(root, true);
  const privateDb = path.resolve(paths.databaseDir) === path.join(path.resolve(root), 'sqlite');
  const privateMedia = path.resolve(paths.mediaDir) === path.join(path.resolve(root), 'media');
  ensureDirectory(paths.databaseDir, privateDb);
  ensureDirectory(paths.mediaDir, privateMedia);
  ensureDirectory(path.join(paths.mediaDir, 'files'), true);
  ensureDirectory(path.join(paths.mediaDir, 'staging'), true);
  ensureDirectory(path.join(paths.mediaDir, 'covers'), true);
  const oldDb = path.join(root, 'videos.sqlite'), newDb = path.join(paths.databaseDir, 'videos.sqlite');
  if (fs.existsSync(oldDb) && !fs.existsSync(newDb)) relocate(oldDb, newDb);
  for (const suffix of ['-wal', '-shm']) {
    const oldSidecar = `${oldDb}${suffix}`, newSidecar = `${newDb}${suffix}`;
    if (fs.existsSync(oldSidecar) && !fs.existsSync(newSidecar)) relocate(oldSidecar, newSidecar);
  }
  for (const dir of ['files', 'staging']) {
    const oldPath = path.join(root, dir), nextPath = path.join(paths.mediaDir, dir);
    if (fs.existsSync(oldPath) && fs.readdirSync(oldPath).length) {
      for (const name of fs.readdirSync(oldPath)) relocate(path.join(oldPath, name), path.join(nextPath, name));
      fs.rmdirSync(oldPath);
    }
  }
  return paths;
}
export async function initializeCredentials(dataDir, username, password) {
  if (!username || username.includes(':') || /[\r\n]/.test(username) || !validPassword(password)) throw Error('Invalid credentials');
  const storage = storageConfig(dataDir);
  const { root, databaseDir } = initializeDirs(storage.root, storage);
  const databasePath = path.join(databaseDir, 'videos.sqlite');
  if (fs.existsSync(databasePath) && (!fs.lstatSync(databasePath).isFile() || fs.lstatSync(databasePath).isSymbolicLink())) throw Error('Unsafe database');
  if (fs.existsSync(databasePath)) fs.chmodSync(databasePath, 0o600);
  const db = new Database(databasePath);
  fs.chmodSync(databasePath, 0o600);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS videos (id TEXT PRIMARY KEY, name TEXT NOT NULL, ext TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('uploading','ready')))`);
    db.exec(`CREATE TABLE IF NOT EXISTS credentials (id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, password_version INTEGER NOT NULL, changed_at TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS credential_audit (id INTEGER PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('initialized','reset')), username TEXT NOT NULL, occurred_at TEXT NOT NULL)`);
    if (db.prepare('SELECT 1 FROM credentials WHERE id=1').get()) throw Error('Credentials already initialized; use offline recovery after stopping service');
    const changedAt = new Date().toISOString();
    db.prepare('INSERT INTO credentials(id,username,password_hash,password_version,changed_at) VALUES (1,?,?,1,?)').run(username, await passwordHash(password), changedAt);
    db.prepare('INSERT INTO credential_audit(action,username,occurred_at) VALUES (?,?,?)').run('initialized', username, changedAt);
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; } finally { db.close(); }
}
export async function resetCredentials(dataDir, password) {
  if (!validPassword(password)) throw Error('Invalid password');
  const { root, databaseDir } = storageConfig(dataDir);
  if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) throw Error('Safe initialized data directory required');
  const databasePath = path.join(databaseDir, 'videos.sqlite');
  if (!fs.existsSync(databasePath) || fs.lstatSync(databasePath).isSymbolicLink()) throw Error('Credentials are not initialized; use initialize instead');
  const newHash = await passwordHash(password);
  const db = new Database(databasePath);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS credential_audit (id INTEGER PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('initialized','reset')), username TEXT NOT NULL, occurred_at TEXT NOT NULL)`);
    const current = db.prepare('SELECT username,password_version FROM credentials WHERE id=1').get();
    if (!current) throw Error('Credentials are not initialized; use initialize instead');
    const changedAt = new Date().toISOString();
    db.prepare('UPDATE credentials SET password_hash=?,password_version=?,changed_at=? WHERE id=1').run(newHash, current.password_version + 1, changedAt);
    db.prepare('INSERT INTO credential_audit(action,username,occurred_at) VALUES (?,?,?)').run('reset', current.username, changedAt);
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; } finally { db.close(); }
}
export function createApp(config, hooks = {}) {
  const root = config.dataDir;
  const databaseDir = config.databaseDir;
  const mediaDir = config.mediaDir;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw Error('Data directory may not be a symbolic link');
  const lock = path.join(root, 'instance.lock');
  const ownLock = JSON.stringify({ pid: process.pid, host: os.hostname(), token: randomUUID() });
  try {
    fs.writeFileSync(lock, ownLock, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = fs.readFileSync(lock, 'utf8');
    const old = JSON.parse(previous);
    if (old.host !== os.hostname() || !Number.isSafeInteger(old.pid) || old.pid < 1) throw Error('Data directory locked');
    try { process.kill(old.pid, 0); throw Error('Data directory locked'); }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
    const recoveryLock = path.join(root, 'lock-recovery');
    fs.mkdirSync(recoveryLock); // Serialize stale-lock replacement between simultaneous starts.
    try {
      if (fs.readFileSync(lock, 'utf8') !== previous) throw Error('Data directory lock changed');
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, ownLock, { flag: 'wx', mode: 0o600 });
    } finally { fs.rmdirSync(recoveryLock); }
  }
  let db;
  const unlock = () => { if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === ownLock) fs.unlinkSync(lock); };
  try {
    const resolved = initializeDirs(root, { databaseDir, mediaDir });
    if (resolved.databaseDir !== databaseDir || resolved.mediaDir !== mediaDir) throw Error('Configured storage dirs do not match migration root');
    for (const dir of ['files', 'staging']) {
      const p = path.join(mediaDir, dir);
      ensureDirectory(p, true);
    }
    ensureDirectory(path.join(mediaDir, 'covers'), true);
    const databasePath = path.join(databaseDir, 'videos.sqlite');
    if (fs.existsSync(databasePath) && fs.lstatSync(databasePath).isSymbolicLink()) throw Error('Unsafe database');
    db = new Database(databasePath);
    fs.chmodSync(databasePath, 0o600);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, ext TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('uploading','ready')))`);
    const videoColumns = new Set(db.prepare('PRAGMA table_info(videos)').all().map(column => column.name));
    if (!videoColumns.has('duration_seconds')) db.exec('ALTER TABLE videos ADD COLUMN duration_seconds REAL');
    if (!videoColumns.has('cover_status')) db.exec("ALTER TABLE videos ADD COLUMN cover_status TEXT NOT NULL DEFAULT 'pending' CHECK(cover_status IN ('pending','ready','failed'))");
    db.exec(`CREATE TABLE IF NOT EXISTS credentials (
      id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, password_version INTEGER NOT NULL,
      changed_at TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS credential_audit (
      id INTEGER PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('initialized','reset')),
      username TEXT NOT NULL, occurred_at TEXT NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, password_version INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
    if (!db.prepare('SELECT 1 FROM credentials WHERE id=1').get()) throw Error('Credentials are not initialized; run the offline TTY credential tool before starting service');
    for (const row of db.prepare('SELECT * FROM videos').all()) {
      if (!idPattern.test(row.id) || !['mp4', 'webm'].includes(row.ext)) throw Error('Invalid stored metadata');
      const filename = path.join(mediaDir, 'files', `${row.id}.${row.ext}`);
      if (row.state !== 'ready') {
        fs.rmSync(filename, { force: true });
        db.prepare('DELETE FROM videos WHERE id=?').run(row.id);
      } else if (!fs.existsSync(filename) || !fs.lstatSync(filename).isFile() || fs.lstatSync(filename).isSymbolicLink() || fs.statSync(filename).size !== row.size) {
        throw Error('Published file missing or inconsistent; restore backup');
      }
    }
    for (const name of fs.readdirSync(path.join(mediaDir, 'staging'))) {
      if (name.endsWith('.part') && idPattern.test(name.slice(0, -5))) fs.rmSync(path.join(mediaDir, 'staging', name), { force: true });
    }
  } catch (error) { db?.close(); unlock(); throw error; }

  const app = express();
  app.disable('x-powered-by');
  let active = false;
  let closed = false;
  let failures = [];
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    next();
  });
  function failedAuth(req, res, message = 'Administrator authentication required') {
    res.set('Cache-Control', 'no-store');
    const now = Date.now();
    failures = failures.filter(t => now - t < 60000);
    failures.push(now);
    if (failures.length > 10) return res.set({ 'Retry-After': '60', Connection: 'close' }).status(429).json({ error: 'Too many authentication failures; retry later' });
    return res.set('Connection', 'close').status(401).json({ error: message });
  }
  async function authenticate(req, res) {
    res.set('Cache-Control', 'no-store');
    const now = Date.now();
    failures = failures.filter(t => now - t < 60000);
    if (failures.length >= 10) { res.set({ 'Retry-After': '60', Connection: 'close' }).status(429).json({ error: 'Too many authentication failures; retry later' }); return null; }
    const token = (req.get('cookie') || '').split(';').map(v => v.trim()).find(v => v.startsWith('video_up_session='))?.slice('video_up_session='.length);
    const credential = db.prepare('SELECT username,password_hash,password_version FROM credentials WHERE id=1').get();
    const session = token && db.prepare('SELECT password_version,expires_at FROM sessions WHERE token_hash=?').get(createHash('sha256').update(token).digest('hex'));
    if (!credential || !session || session.expires_at <= Date.now() || session.password_version !== credential.password_version) { failedAuth(req, res); return null; }
    return { credential };
  }
  function auth(req, res, next) {
    authenticate(req, res).then(result => { if (result) next(); }).catch(next);
  }
  const list = db.prepare("SELECT id,name,ext,size,created_at,duration_seconds,cover_status FROM videos WHERE state='ready' ORDER BY created_at DESC,id DESC");
  const find = db.prepare("SELECT * FROM videos WHERE id=? AND state='ready'");
  app.get('/api/videos', (req, res) => res.set('Cache-Control', 'no-store').json(list.all().map(row => ({ id: row.id, name: row.name, ext: row.ext, size: row.size, created_at: row.created_at, coverUrl: row.cover_status === 'ready' ? `/api/videos/${row.id}/cover` : null, durationSeconds: row.duration_seconds == null ? null : row.duration_seconds, coverStatus: row.cover_status }))));
  // Liveness is process-only; readiness verifies initialized SQLite metadata is readable.
  app.get('/healthz', (req, res) => res.json({ status: 'ok' }));
  app.get('/readyz', (req, res) => {
    try {
      if (!db.prepare('SELECT password_version FROM credentials WHERE id=1').get()) throw Error('Credential metadata unavailable');
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ error: 'Storage unavailable' });
    }
  });
  app.post('/api/auth/login', passwordOriginGate, express.json({ limit: PASSWORD_BODY_MAX, strict: true }), async (req, res, next) => {
    try {
      const now = Date.now(); failures = failures.filter(t => now - t < 60000);
      if (failures.length >= 10) return res.set('Retry-After', '60').status(429).json({ error: 'Too many authentication failures; retry later' });
      const credential = db.prepare('SELECT password_hash,password_version FROM credentials WHERE id=1').get();
      if (!credential || typeof req.body?.password !== 'string' || !(await verifyPassword(req.body.password, credential.password_hash))) {
        failures.push(now); return res.set('Cache-Control', 'no-store').status(401).json({ error: 'Invalid password' });
      }
      if (!credential.password_hash.startsWith('$argon2id$')) {
        const upgraded = await passwordHash(req.body.password);
        db.prepare('UPDATE credentials SET password_hash=? WHERE id=1 AND password_version=? AND password_hash=?').run(upgraded, credential.password_version, credential.password_hash);
      }
      const token = randomBytes(32).toString('base64url'), expires = now + 12 * 60 * 60 * 1000;
      db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now);
      db.prepare('INSERT INTO sessions(token_hash,password_version,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), credential.password_version, expires);
      const secure = config.origin.startsWith('https:') ? '; Secure' : '';
      res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': `video_up_session=${token}; Path=/; Max-Age=43200; HttpOnly${secure}; SameSite=Lax` }).json({ authenticated: true });
    } catch (error) { next(error); }
  });
  app.get('/api/auth/session', (req, res) => {
    const token = (req.get('cookie') || '').split(';').map(v => v.trim()).find(v => v.startsWith('video_up_session='))?.slice('video_up_session='.length);
    const credential = db.prepare('SELECT password_version FROM credentials WHERE id=1').get();
    const session = token && db.prepare('SELECT password_version,expires_at FROM sessions WHERE token_hash=?').get(createHash('sha256').update(token).digest('hex'));
    const authenticated = Boolean(credential && session && session.expires_at > Date.now() && session.password_version === credential.password_version);
    res.set('Cache-Control', 'no-store').status(authenticated ? 200 : 401).json({ authenticated });
  });
  app.delete('/api/auth/session', passwordOriginGate, auth, (req, res) => {
    const token = (req.get('cookie') || '').split(';').map(v => v.trim()).find(v => v.startsWith('video_up_session='))?.slice('video_up_session='.length);
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(createHash('sha256').update(token).digest('hex'));
    const secure = config.origin.startsWith('https:') ? '; Secure' : '';
    res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': `video_up_session=; Path=/; Max-Age=0; HttpOnly${secure}; SameSite=Lax` }).json({ authenticated: false });
  });
  // Express decodes route parameters, including encoded letters and dots, before this check.
  // Keep the page outside the static tree so no static URL can expose it.
  app.get('/:page', (req, res, next) => {
    if (!['admin', 'admin.html'].includes(req.params.page.toLowerCase())) return next();
    res.set('Cache-Control', 'no-store').sendFile(adminPage);
  });
  app.get('/watch/:id', (req, res) => {
    if (!idPattern.test(req.params.id) || !find.get(req.params.id)) return res.sendStatus(404);
    res.sendFile(path.join(publicDir, 'watch.html'));
  });
  function media(download) { return (req, res, next) => {
    const row = idPattern.test(req.params.id) && find.get(req.params.id);
    if (!row) return res.sendStatus(404);
    const filename = path.join(mediaDir, 'files', `${row.id}.${row.ext}`);
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) return res.sendStatus(404);
    res.type(row.ext === 'mp4' ? 'video/mp4' : 'video/webm');
    const callback = error => { if (error && !res.headersSent) next(error); };
    if (download) res.download(filename, row.name, { acceptRanges: true, dotfiles: 'deny' }, callback);
    else res.sendFile(filename, { acceptRanges: true, dotfiles: 'deny' }, callback);
  }; }
  app.get(['/api/videos/:id/stream', '/media/:id'], media(false));
  app.get(['/api/videos/:id/download', '/download/:id'], media(true));
  const queued = new Set();
  const mediaQueue = [];
  let runningMedia = 0;
  function scheduleMedia(id) {
    if (closed || queued.has(id)) return;
    queued.add(id); mediaQueue.push(id); pumpMedia();
  }
  async function processMedia(id) {
    if (closed) return;
    const row = db.prepare("SELECT ext FROM videos WHERE id=? AND state='ready'").get(id);
    if (!row) return;
    const input = path.join(mediaDir, 'files', `${id}.${row.ext}`);
    const coverDir = path.join(mediaDir, 'covers');
    const temp = path.join(coverDir, `.${id}.${randomUUID()}.tmp.jpg`);
    try {
      let duration, cover;
      if (hooks.processMedia) ({ duration, cover } = await hooks.processMedia({ id, input, temp, ext: row.ext }));
      else {
        const probe = await runFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', input], { timeout: 120000, maxBuffer: 1024 * 1024 });
        duration = Number(probe.stdout.trim());
        if (!Number.isFinite(duration) || duration <= 0) throw Error('Invalid media duration');
        const seek = Math.min(1, duration * 0.1);
        await runFile('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(seek), '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', temp], { timeout: 120000, maxBuffer: 1024 * 1024 });
        cover = temp;
      }
      if (closed) return;
      if (!Number.isFinite(duration) || duration <= 0 || !cover || !fs.existsSync(cover)) throw Error('Media processing failed');
      const finalCover = path.join(coverDir, `${id}.jpg`);
      const fd = fs.openSync(cover, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      db.exec('BEGIN IMMEDIATE');
      try {
        const live = db.prepare("SELECT cover_status FROM videos WHERE id=? AND state='ready'").get(id);
        if (live?.cover_status === 'pending') {
          fs.rmSync(finalCover, { force: true }); // remove an orphan left by a crash before the SQLite commit
          fs.linkSync(cover, finalCover);
          if (process.platform !== 'win32') { const directory = fs.openSync(coverDir, 'r'); try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); } }
          db.prepare("UPDATE videos SET duration_seconds=?,cover_status='ready' WHERE id=? AND state='ready' AND cover_status='pending'").run(duration, id);
        }
        db.exec('COMMIT');
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    } catch {
      if (!closed) db.prepare("UPDATE videos SET cover_status='failed',duration_seconds=NULL WHERE id=? AND state='ready' AND cover_status='pending'").run(id);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  function pumpMedia() {
    while (!closed && runningMedia < 2 && mediaQueue.length) {
      const id = mediaQueue.shift(); runningMedia++;
      processMedia(id).catch(() => {}).finally(() => { runningMedia--; queued.delete(id); pumpMedia(); });
    }
  }
  function backfillMedia() {
    if (closed) return;
    const batch = db.prepare("SELECT id FROM videos WHERE state='ready' AND cover_status='pending' ORDER BY created_at,id LIMIT 20").all();
    for (const row of batch) scheduleMedia(row.id);
    if (batch.length === 20) setTimeout(backfillMedia, 25).unref();
  }
  setImmediate(backfillMedia);
  app.get('/api/videos/:id/cover', (req, res) => {
    const row = idPattern.test(req.params.id) && find.get(req.params.id);
    if (!row || row.cover_status !== 'ready') return res.sendStatus(404);
    const filename = path.join(mediaDir, 'covers', `${row.id}.jpg`);
    try { const stat = fs.lstatSync(filename); if (!stat.isFile() || stat.isSymbolicLink()) return res.sendStatus(404); }
    catch { return res.sendStatus(404); }
    res.type('image/jpeg').set('Cache-Control', 'public, max-age=31536000, immutable').sendFile(filename);
  });
  app.delete('/api/videos/:id', auth, passwordOriginGate, (req, res) => {
    if (!idPattern.test(req.params.id)) return res.sendStatus(404);
    const id = req.params.id;
    db.exec('BEGIN IMMEDIATE');
    try { db.prepare('DELETE FROM videos WHERE id=?').run(id); db.exec('COMMIT'); }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    // The row is gone before file cleanup, so a running worker cannot publish a cover afterwards.
    fs.rmSync(path.join(mediaDir, 'files', `${id}.mp4`), { force: true });
    fs.rmSync(path.join(mediaDir, 'files', `${id}.webm`), { force: true });
    fs.rmSync(path.join(mediaDir, 'covers', `${id}.jpg`), { force: true });
    res.sendStatus(204);
  });


  function passwordOriginGate(req, res, next) {
    // This is intentionally before every body parser: hostile cross-origin bodies are never consumed.
    if (req.get('origin') !== config.origin || req.get('sec-fetch-site') !== 'same-origin') return res.set({ 'Cache-Control': 'no-store', Connection: 'close' }).status(403).json({ error: 'Matching Origin and same-origin request required' });
    next();
  }
  app.post(['/api/admin/password', '/admin/password'], passwordOriginGate, express.json({ limit: PASSWORD_BODY_MAX, strict: true }), async (req, res, next) => {
    try {
      const authenticated = await authenticate(req, res);
      if (!authenticated) return;
      const { currentPassword, newPassword } = req.body || {};
      if (!(await verifyPassword(currentPassword, authenticated.credential.password_hash))) return res.status(401).json({ error: 'Current password is incorrect' });
      if (!validPassword(newPassword)) return res.status(400).json({ error: 'Password does not meet requirements' });
      // Derive outside the write transaction; compare-and-swap makes concurrent changes deterministic.
      const newHash = await passwordHash(newPassword);
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = db.prepare('SELECT password_hash,password_version FROM credentials WHERE id=1').get();
        if (!current || current.password_version !== authenticated.credential.password_version || current.password_hash !== authenticated.credential.password_hash) throw problem(409, 'Password was changed by another request; authenticate again');
        const update = db.prepare('UPDATE credentials SET password_hash=?,password_version=password_version+1,changed_at=? WHERE id=1 AND password_version=?').run(newHash, new Date().toISOString(), current.password_version);
        if (update.changes !== 1) throw problem(409, 'Password was changed by another request; authenticate again');
        db.prepare('DELETE FROM sessions').run();
        db.exec('COMMIT');
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
      const secure = config.origin.startsWith('https:') ? '; Secure' : '';
      res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': `video_up_session=; Path=/; Max-Age=0; HttpOnly${secure}; SameSite=Lax` }).status(200).json({ changed: true });
    } catch (error) { next(error); }
  });
  app.post('/api/videos', auth, async (req, res, next) => {
    if (req.get('origin') !== config.origin) return res.set('Connection', 'close').status(403).json({ error: 'Matching Origin header required' });
    if (active) return res.set({ 'Retry-After': '5', Connection: 'close' }).status(409).json({ error: 'Another upload is in progress' });
    const length = Number(req.get('content-length'));
    if (length > config.maxBytes + 65536) return res.set('Connection', 'close').status(413).json({ error: 'Upload too large' });
    active = true;
    const id = randomUUID();
    const temporary = path.join(mediaDir, 'staging', `${id}.part`);
    let finalPath, fileTask, input, parser, timer, rowInserted = false, published = false, finalLinked = false, temporaryOwned = false;
    let rejectUpload;
    try {
      const space = hooks.statfs ? hooks.statfs(mediaDir) : fs.statfsSync(mediaDir);
      if (space.bavail * space.bsize < config.minFreeBytes + (Number.isFinite(length) ? length : config.maxBytes)) throw problem(507, 'Insufficient disk space');
      // busboy 1.6.0 uses fixed multipart header limits; headerPairs is not configurable.
      try { parser = Busboy({ headers: req.headers, preservePath: true, defParamCharset: 'utf8', limits: { files: 1, fields: 0, parts: 2, fileSize: config.maxBytes + 1 } }); }
      catch { throw problem(400, 'Valid multipart/form-data is required'); }
      let seen = false, size = 0, header = Buffer.alloc(0), ext, name;
      const completion = new Promise((resolve, reject) => {
        rejectUpload = reject;
        timer = setTimeout(() => reject(problem(408, 'Upload timed out')), config.uploadTimeoutMs);
        req.once('aborted', onAborted);
        req.on('error', reject);
        // Keep listening through destroy(): busboy may emit another error while cleaning up.
        parser.on('error', () => reject(problem(400, 'Malformed or interrupted upload')));
        for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit']) parser.once(event, () => reject(problem(400, 'Exactly one video file is required')));
        parser.on('field', () => reject(problem(400, 'Unexpected form field')));
        parser.on('file', (field, stream, info) => {
          try {
          seen = true;
          input = stream;
          // Invalid files can be rejected before pipeline attaches its own error listeners.
          stream.on('error', error => reject(error.code || error.status ? error : problem(400, 'Malformed or interrupted upload')));
          name = info.filename;
          ext = path.extname(name || '').slice(1).toLowerCase();
          if (field !== 'file' || !name || Buffer.byteLength(name) > 240 || /[\x00-\x1f\x7f/\\]/.test(name) || !['mp4', 'webm'].includes(ext) || info.mimeType !== `video/${ext}`) {
            stream.resume(); reject(problem(415, 'Use one MP4 or WebM video with a safe filename and matching media type')); return;
          }
          finalPath = path.join(mediaDir, 'files', `${id}.${ext}`);
          db.prepare("INSERT INTO videos (id,name,ext,created_at,state) VALUES (?,?,?,?,'uploading')").run(id, name, ext, new Date().toISOString());
          rowInserted = true;
          stream.once('limit', () => reject(problem(413, 'Upload too large')));
          const meter = new Transform({ transform(chunk, encoding, done) {
            size += chunk.length;
            if (size > config.maxBytes) return done(problem(413, 'Upload too large'));
            if (header.length < 32) header = Buffer.concat([header, chunk.subarray(0, 32 - header.length)]);
            done(null, chunk);
          } });
          const output = hooks.createWriteStream ? hooks.createWriteStream(temporary) : fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
          output.once('open', () => { temporaryOwned = true; });
          fileTask = pipeline(stream, meter, output);
          fileTask.catch(reject);
          } catch (error) { stream.resume(); reject(error); }
        });
        parser.once('close', async () => {
          try {
            await fileTask;
            if (!seen || !rowInserted || size === 0) throw problem(400, 'A nonempty video is required');
            const valid = ext === 'mp4' ? header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp' : header.length >= 4 && header.readUInt32BE(0) === 0x1a45dfa3;
            if (!valid) throw problem(415, 'File header does not match MP4/WebM container');
            resolve({ size, name, ext });
          } catch (error) { reject(error); }
        });
      });
      let total = 0;
      function onData(chunk) { total += chunk.length; if (total > config.maxBytes + 65536) rejectUpload(problem(413, 'Upload too large')); }
      req.on('data', onData);
      req.pipe(parser);
      let result;
      try { result = await completion; } finally { req.off('data', onData); }
      // Durably finish file contents before publishing metadata. Both names are on the same filesystem.
      const fd = fs.openSync(temporary, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.linkSync(temporary, finalPath); // Atomic, exclusive: never overwrite an existing destination.
      finalLinked = true;
      fs.unlinkSync(temporary);
      if (process.platform !== 'win32') {
        for (const dir of ['files', 'staging']) {
          const directory = fs.openSync(path.join(mediaDir, dir), 'r');
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        }
      }
      hooks.beforePublish?.({ id, finalPath, db });
      db.prepare("UPDATE videos SET size=?,state='ready' WHERE id=?").run(result.size, id);
      published = true;
      scheduleMedia(id);
      res.status(201).json({ id, name: result.name, ext: result.ext, size: result.size });
    } catch (error) {
      res.set('Connection', 'close');
      req.unpipe(parser);
      input?.destroy();
      parser?.destroy();
      req.resume();
      await fileTask?.catch(() => {});
      if (!published) {
        try {
          if (temporaryOwned) fs.rmSync(temporary, { force: true });
          if (finalLinked) fs.rmSync(finalPath, { force: true });
          if (rowInserted) db.prepare('DELETE FROM videos WHERE id=?').run(id);
        } catch { console.error('Upload cleanup incomplete; startup recovery required'); }
      }
      next(error);
    } finally {
      clearTimeout(timer);
      req.off('aborted', onAborted);
      active = false;
    }
    function onAborted() { rejectUpload?.(problem(400, 'Upload interrupted')); }
  });
  app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'deny' }));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return res.destroy();
    const diskFull = ['ENOSPC', 'EDQUOT', 'SQLITE_FULL'].includes(error.code);
    const status = diskFull ? 507 : error.status >= 400 && error.status <= 599 ? error.status : 500;
    if (status === 500) console.error('Request failed; internal details omitted');
    const message = diskFull ? 'Insufficient disk space' : status === 500 ? 'Unable to complete request' : status === 404 ? 'Not found' : status === 416 ? 'Requested range not satisfiable' : error.message;
    res.status(status).json({ error: message });
  });
  return { app, close() { if (!closed) { closed = true; db.close(); unlock(); } } };
}
