'use strict';
// Slice 8 load machine: Chrome browser servers for the coordinator's pooled-acceptance run.
// Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md
//
// Starts GEN_BROWSERS (default 1) headless Chrome browsers, each a Playwright browser server
// on GEN_HOST:GEN_PORT+k at the path /GEN_SECRET. The coordinator lists them in POOL_BROWSERS
// and drives every page from one process, so the media work (encode, decode, decrypt) runs
// here and the run's steps stay the Slice 7 ones.
//
// env: GEN_SECRET     the ws path, 32 or more hex characters (the coordinator's only key)
//      GEN_HOST       listen address (default 127.0.0.1; the ladder uses the machine's private
//                     address, which only the slice8 network security group can reach)
//      GEN_PORT       first port (default 3000)
//      GEN_BROWSERS   browsers on this machine (default 1)
//      LATCH_TEST_URL the system under test's origin. A plain-http origin other than loopback
//                     is treated as secure, so camera, mic and WebCrypto work inside the
//                     private network the ladder runs on.
//      GEN_CHROME_LOG a directory (test only, Finding 7): Chrome logs to stderr through
//                     chrome-logged.sh, which counts SRTP unprotect and RTP demux failures into
//                     DIR/chrome-log-<k>.json; no raw log is kept
// Prints no endpoint, secret or address.

const path = require('node:path');
const { chromium } = require('playwright');

(async () => {
  const secret = process.env.GEN_SECRET || '';
  if (!/^[0-9a-f]{32,}$/.test(secret)) throw new Error('GEN_SECRET must be 32 or more hex characters');
  const origin = new URL(process.env.LATCH_TEST_URL || 'http://127.0.0.1:18093').origin;
  const host = process.env.GEN_HOST || '127.0.0.1';
  const port = Number(process.env.GEN_PORT || 3000);
  const count = Number(process.env.GEN_BROWSERS || 1);
  if (!Number.isInteger(count) || count < 1 || count > 8) throw new Error('GEN_BROWSERS must be 1..8');
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  const args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
  if (origin.startsWith('http:') && !loopback) args.push(`--unsafely-treat-insecure-origin-as-secure=${origin}`);
  const chromeLog = process.env.GEN_CHROME_LOG ? path.resolve(process.env.GEN_CHROME_LOG) : '';
  // Chrome's WebRTC warnings, renderers included, reach stderr only (a --log-file gets the
  // browser process alone). "Failed to demux RTP packet" is a verbose line of rtp_transport.cc,
  // one per packet; that file logs nothing else at level 1 (chrome-log-probe.cjs, clean case).
  if (chromeLog) args.push('--enable-logging=stderr', '--v=0', '--vmodule=rtp_transport=1');
  const servers = [];
  for (let k = 0; k < count; k++) {
    const browser = chromeLog
      ? { executablePath: path.join(__dirname, 'chrome-logged.sh'), env: { ...process.env, CHROME_LOG_OUT: path.join(chromeLog, `chrome-log-${k}.json`) } }
      : { channel: process.env.POOL_CHANNEL || 'chrome' };
    servers.push(await chromium.launchServer({ ...browser, headless: true, host, port: port + k, wsPath: `/${secret}`, args }));
  }
  console.log(`gen-server: ${count} browser server(s) ready`);
  const stop = async () => {
    await Promise.all(servers.map(s => s.close().catch(() => {})));
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch(error => { console.error(`gen-server: ${error.message.split('\n')[0]}`); process.exit(1); });
