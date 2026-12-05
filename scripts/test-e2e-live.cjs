#!/usr/bin/env node
'use strict';

const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const defaultLiveUrl = process.env.LATCH_TEST_URL || 'http://127.0.0.1:18089';

async function isServerAlive(url) {
  return new Promise(resolve => {
    try {
      const u = new URL(url);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: '/',
        method: 'GET',
        timeout: 1000,
      }, res => {
        resolve(true);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.end();
    } catch {
      resolve(false);
    }
  });
}

async function main() {
  const alreadyUp = await isServerAlive(defaultLiveUrl);
  if (alreadyUp) {
    console.log(`[test:e2e:live] Target server active at ${defaultLiveUrl}. Running live E2E tests...`);
    const proc = spawn(process.execPath, [path.join(rootDir, 'tests', 'e2e', 'runner.cjs'), '--live', ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, LATCH_TEST_URL: defaultLiveUrl },
    });
    proc.on('exit', code => process.exit(code ?? 1));
    return;
  }

  console.log('[test:e2e:live] Starting mock JVB and meet-signal binary...');

  // 1. Start mock JVB HTTP server for health check
  const jvbServer = http.createServer((req, res) => {
    if (req.url === '/about/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => jvbServer.listen(0, '127.0.0.1', resolve));
  const jvbPort = jvbServer.address().port;
  const jvbUrl = `http://127.0.0.1:${jvbPort}`;

  // 2. Pick ephemeral port for meet-signal
  const tempHttpServer = http.createServer();
  await new Promise(resolve => tempHttpServer.listen(0, '127.0.0.1', resolve));
  const signalPort = tempHttpServer.address().port;
  await new Promise(resolve => tempHttpServer.close(resolve));
  const targetSignalUrl = `http://127.0.0.1:${signalPort}`;

  // 3. Spawn meet-signal
  const signalEnv = {
    ...process.env,
    ADDR: `127.0.0.1:${signalPort}`,
    JVB_URL: jvbUrl,
    STATIC_DIR: path.join(rootDir, 'client', 'dist'),
  };

  const signalProc = spawn('go', ['run', './cmd/meet-signal'], {
    cwd: path.join(rootDir, 'meet-signal'),
    env: signalEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let killed = false;
  function cleanup() {
    if (killed) return;
    killed = true;
    try { signalProc.kill(); } catch {}
    try { jvbServer.close(); } catch {}
  }

  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { cleanup(); process.exit(143); });

  signalProc.stderr.on('data', d => {
    if (!killed && d.toString().includes('FAIL')) {
      process.stderr.write(d);
    }
  });

  // 4. Poll until meet-signal is ready
  const start = Date.now();
  let ready = false;
  while (Date.now() - start < 15000) {
    if (await isServerAlive(targetSignalUrl)) {
      ready = true;
      break;
    }
    await new Promise(r => setTimeout(r, 100));
  }

  if (!ready) {
    cleanup();
    console.error('[test:e2e:live] Failed to start meet-signal server within 15s');
    process.exit(1);
  }

  console.log(`[test:e2e:live] meet-signal ready at ${targetSignalUrl}. Running E2E test runner...`);

  // 5. Run runner.cjs --live
  const runnerProc = spawn(process.execPath, [path.join(rootDir, 'tests', 'e2e', 'runner.cjs'), '--live', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, LATCH_TEST_URL: targetSignalUrl },
  });

  runnerProc.on('exit', code => {
    cleanup();
    process.exit(code ?? 1);
  });
}

main().catch(err => {
  console.error('[test:e2e:live] Fatal error:', err);
  process.exit(1);
});
