// Why did browser-smoke's first assertion fail after slots stopped going
// inactive?  Reports what the observer actually has: every video m-line, the
// stream association the server advertised, and the tile the client rendered.
const { chromium } = require('playwright');

const URL = process.env.LATCH_TEST_URL || 'http://localhost:18089';

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  ] });
  const room = `probe-${Date.now()}`;
  const contexts = [];
  try {
    for (let i = 0; i < 3; i++) {
      const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
      await context.addInitScript(() => {
        window.__pcs = [];
        window.__ontracks = [];
        const NativePC = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends NativePC {
          constructor(...a) {
            super(...a);
            window.__pcs.push(this);
            this.addEventListener('track', e => window.__ontracks.push({
              mid: e.transceiver.mid, kind: e.track.kind, streams: e.streams.length, muted: e.track.muted,
            }));
          }
        };
      });
      contexts.push(context);
      const page = await context.newPage();
      await page.goto(URL);
      await page.locator('#room').fill(room);
      await page.locator('#join').click();
      await page.waitForFunction(() => document.querySelector('#badge').textContent.includes('E2EE ready'), null, { timeout: 20000 });
      contexts[i].__page = page;
    }
    await contexts[0].__page.waitForTimeout(12000);
    const report = await contexts[0].__page.evaluate(async () => {
      const pc = window.__pcs[0];
      const lines = [];
      for (const tr of pc.getTransceivers()) {
        if (tr.receiver.track?.kind !== 'video') continue;
        let ssrc = 0, framesDecoded = 0, packets = 0;
        (await tr.receiver.getStats()).forEach(r => {
          if (r.type !== 'inbound-rtp') return;
          ssrc = r.ssrc; framesDecoded = r.framesDecoded || 0; packets = r.packetsReceived || 0;
        });
        lines.push({ mid: tr.mid, dir: tr.currentDirection, muted: tr.receiver.track.muted, ssrc, packets, framesDecoded });
      }
      const tiles = [...document.querySelectorAll('video:not(.local)')].map(v => ({
        w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)),
      }));
      return { slots: lines, tiles, tileCount: tiles.length, ontracks: window.__ontracks };
    });
    console.log("tileCount=" + report.tileCount);
    console.log("tiles=" + JSON.stringify(report.tiles));
    console.log("ontrackVideo=" + report.ontracks.filter(o => o.kind === "video").length +
      " withStreams=" + report.ontracks.filter(o => o.kind === "video" && o.streams > 0).length);
    for (const s of report.slots) console.log("slot " + JSON.stringify(s));
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
