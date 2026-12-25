import { build } from './app.js';
import { config } from './config.js';

export async function serve(c, cleanup = async () => {}) {
  const backend = await build(c);
  const server = backend.app.listen(c.PORT, c.HOST, () => {
    console.log('Tomato Live listening on port ' + c.PORT + ' | /docs | eval=' + c.evalEnabled);
  });
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    server.close();
    await backend.close();
    await cleanup();
  }
  server.on('error', async error => {
    console.error('Server error', error.code);
    process.exitCode = 1;
    await stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return { ...backend, server, stop };
}

if (import.meta.main || process.argv[1]?.replaceAll('\\', '/').endsWith('/src/server.js')) {
  try {
    const c = config();
    await serve(c);
  } catch (error) {
    console.error('Startup failed:', error.name === 'Error' ? error.message : error.name + ' ' + (error.code ?? ''));
    process.exitCode = 1;
  }
}
