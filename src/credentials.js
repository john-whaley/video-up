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
  const lock = path.join(dataDir, 'instance.lock');
  if (fs.existsSync(lock)) throw Error('Refusing while service lock exists; stop the service and verify it is stopped');
  const prompt = readline.createInterface({ input: stdin, output: stderr, terminal: true });
  try {
    const username = mode === 'initialize' ? await prompt.question('Administrator username: ') : null;
    const password = await prompt.question('New password: ', { hideEchoBack: true });
    const confirmation = await prompt.question('Confirm password: ', { hideEchoBack: true });
    if (password !== confirmation) throw Error('Password confirmation does not match');
    if (mode === 'initialize') await initializeCredentials(dataDir, username, password);
    else await resetCredentials(dataDir, password);
    stderr.write(`Credentials ${mode === 'initialize' ? 'initialized' : 'reset'}. Start the service only after this command exits.\n`);
  } finally { prompt.close(); }
}
main().catch(error => fail(error.message));
