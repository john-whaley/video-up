import { pathToFileURL } from 'node:url';
import { start } from './server.js';

export function nativeEnvironment(env = process.env) {
  // Do not let systemd's EnvironmentFile select container topology.
  return { ...env, LISTEN_MODE: 'loopback' };
}
export function startNative(env = process.env) {
  return start(nativeEnvironment(env));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { startNative(); } catch { console.error('Startup failed: check credentials, configuration and data directory; no secrets logged'); process.exitCode = 1; }
}
