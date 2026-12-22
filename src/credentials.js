import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stderr } from 'node:process';
import { initializeCredentials, resetCredentials } from './app.js';

function fail(message) { stderr.write(`${message}\n`); process.exitCode = 1; }
async function main() {
  if (!stdin.isTTY) throw Error('Refusing non-TTY credential input');
  const [mode, dataDir] = process.argv.slice(2);
  if (!['initialize', 'reset'].includes(mode) || !dataDir || process.argv.length !== 4 || !path.isAbsolute(dataDir)) throw Error('Usage: node src/credentials.js initialize|reset ABSOLUTE_DATA_DIR');
  const secretPath = process.env.INITIAL_PASSWORD_FILE;
  if (!secretPath || !path.isAbsolute(secretPath)) throw Error('Set INITIAL_PASSWORD_FILE to an absolute external secret file path');
  const secretStat = fs.lstatSync(secretPath);
  if (!secretStat.isFile() || secretStat.isSymbolicLink() || secretStat.size > 512 || (secretStat.mode & 0o077) !== 0) throw Error('Password secret must be a private regular file');
  const password = fs.readFileSync(secretPath, 'utf8').replace(/\r?\n$/, '');
  const lock = path.join(dataDir, 'instance.lock');
  if (fs.existsSync(lock)) throw Error('Refusing while service lock exists; stop the service and verify it is stopped');
  const prompt = readline.createInterface({ input: stdin, output: stderr, terminal: true });
  try {
    const username = mode === 'initialize' ? await prompt.question('Administrator username: ') : null;
    const storage = process.env.SQLITE_DIR || process.env.MEDIA_DIR
      ? { dataDir, databaseDir: process.env.SQLITE_DIR, mediaDir: process.env.MEDIA_DIR }
      : dataDir;
    if (mode === 'initialize') await initializeCredentials(storage, username, password);
    else await resetCredentials(storage, password);
    stderr.write(`Credentials ${mode === 'initialize' ? 'initialized' : 'reset'}. Start the service only after this command exits.\n`);
  } finally { prompt.close(); }
}
main().catch(error => fail(error.message));
