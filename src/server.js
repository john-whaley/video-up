import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp, readConfig } from './app.js';

export function start(env = process.env) {
  const config = readConfig(env);
  const service = createApp(config);
  const server = createServer(service.app);
  server.requestTimeout = config.uploadTimeoutMs + 10000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.listen(config.port, config.listenHost, () => console.log(`video-up listening on ${config.listenHost}:${config.port}`));
  server.on('error', () => { console.error('Server startup failed'); service.close(); process.exitCode = 1; });
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    server.close(() => { service.close(); });
    server.closeIdleConnections();
    setTimeout(() => { server.closeAllConnections(); }, 10000).unref();
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return { server, ...service };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { start(); } catch { console.error('Startup failed: check credentials, configuration and data directory; no secrets logged'); process.exitCode = 1; }
}
