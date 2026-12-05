// E2EE-01 Phase 2 harness: a longer three-browser session through several
// epoch changes (joins, admissions, mute/unmute, camera off/on, leave, rejoin),
// recording the worker's cumulative drop-reason counters per browser after
// every step. Two reads per step (SETTLE then WATCH): counters that only move
// around an epoch change are transient; counters that keep growing during
// steady media are sustained. Prints counts, epochs and framesDecoded only —
// never keys, frame bytes, SDP or addresses.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { networkInterfaces } = require('node:os');
const { advertiseIpProblem } = require('./advertise-ip.cjs');

const SETTLE_MS = 8000;
const WATCH_MS = 5000;

(async () => {
  const env = (() => { try { return readFileSync(`${__dirname}/../.env`, 'utf8'); } catch { return ''; } })();
  if (advertiseIpProblem(env, networkInterfaces())) {
    console.error('startup check failed: advertise-IP setting is stale (details withheld)');
    process.exit(1);
  }

  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  ] });
  const pages = [];
  let inviteLink;

  const getEpoch = page => page.evaluate(() => {
    const m = document.querySelector('#badge')?.textContent.match(/epoch\s+(\d+)/);
    return m ? parseInt(m[1], 10) : null;
  });
  const getStats = page => page.evaluate(() => (window.__e2eeStats ? window.__e2eeStats() : null));
  const framesDecoded = page => page.evaluate(async () => {
    let total = 0;
    for (const pc of window.__testPCs || []) for (const entry of (await pc.getStats()).values()) {
      if (entry.type === 'inbound-rtp' && entry.kind === 'video') total += entry.framesDecoded || 0;
    }
    return total;
  });
  const snapshot = async label => {
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].isClosed()) continue;
      console.log(JSON.stringify({ step: label, browser: i, epoch: await getEpoch(pages[i]),
        stats: await getStats(pages[i]), framesDecoded: await framesDecoded(pages[i]) }));
    }
  };
  // Read counters twice around a steady-media window: [settle] read, watch, [watch] read.
  const observe = async label => {
    await pages[0].waitForTimeout(SETTLE_MS);
    await snapshot(`${label}:settle`);
    await pages[0].waitForTimeout(WATCH_MS);
    await snapshot(`${label}:watch`);
  };
  const createBrowser = async index => {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      window.__testPCs = [];
      const NativePC = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) { super(...args); window.__testPCs.push(this); }
      };
    });
    const page = await context.newPage();
    pages[index] = page;
    return page;
  };
  const setTracks = (page, kind, enabled) => page.evaluate(({ kind, enabled }) => {
    const stream = document.querySelector('video.local')?.srcObject;
    if (!stream) return false;
    for (const track of stream.getTracks()) if (track.kind === kind) track.enabled = enabled;
    return true;
  }, { kind, enabled });
  const knockAndAdmit = async (page, name) => {
    await page.goto(inviteLink);
    await page.getByLabel('Your name').fill(name);
    await page.getByRole('button', { name: 'Knock' }).click();
    await pages[0].waitForSelector(`.host-knock:has-text("${name} is waiting")`, { timeout: 20000 });
    await pages[0].locator(`.host-knock:has-text("${name} is waiting") button:has-text("Let in")`).click();
  };
  // Poll until every listed browser reports the same epoch, advanced past
  // minEpoch (a commit may still be in flight right after an action).
  const waitAllSameEpoch = async (indices, minEpoch) => {
    const deadline = Date.now() + 40000;
    for (;;) {
      const epochs = await Promise.all(indices.map(i => getEpoch(pages[i])));
      if (epochs.every(e => e !== null && e === epochs[0] && e >= minEpoch)) return epochs[0];
      if (Date.now() > deadline) {
        throw new Error(`epoch convergence failed on [${indices}]: ${JSON.stringify(epochs)} expected >= ${minEpoch}`);
      }
      await pages[indices[0]].waitForTimeout(500);
    }
  };
  const waitTwoRemoteVideos = async indices => {
    for (const i of indices) {
      await pages[i].waitForFunction(() => {
        const videos = [...document.querySelectorAll('video:not(.local)')];
        return videos.length === 2 && videos.every(v => v.videoWidth > 0);
      }, null, { timeout: 30000 });
    }
  };

  try {
    const url = process.env.LATCH_TEST_URL || 'http://localhost:18089';
    const page0 = await createBrowser(0);
    await page0.goto(url);
    await page0.getByRole('button', { name: 'Pull up a chair' }).click();
    await page0.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();
    await page0.waitForFunction(() => location.pathname.length > 1, null, { timeout: 20000 });
    await page0.waitForFunction(() => document.querySelector('#badge')?.textContent.includes('E2EE ready'), null, { timeout: 20000 });
    inviteLink = await page0.locator('input[aria-label="Invite link"]').inputValue();
    await snapshot('host-created');

    const epochBeforeAdmits = await getEpoch(page0);
    const page1 = await createBrowser(1);
    await knockAndAdmit(page1, 'Probe 1');
    const page2 = await createBrowser(2);
    await knockAndAdmit(page2, 'Probe 2');
    await waitAllSameEpoch([0, 1, 2], epochBeforeAdmits + 1);
    await waitTwoRemoteVideos([0, 1, 2]);
    await observe('three-members');

    const epochJoined = await waitAllSameEpoch([0, 1, 2], epochBeforeAdmits + 1);
    await setTracks(page1, 'audio', false);
    await observe('b1-mic-muted');
    assert.equal(await setTracks(page1, 'audio', true), true);
    await observe('b1-mic-unmuted');

    await setTracks(page1, 'video', false);
    await observe('b1-camera-off');
    assert.equal(await setTracks(page1, 'video', true), true);
    await observe('b1-camera-on');

    await page1.locator('#leave').click();
    const epochAfterB1Left = await waitAllSameEpoch([0, 2], epochJoined + 1);
    for (const i of [0, 2]) {
      await pages[i].waitForFunction(() => {
        const videos = [...document.querySelectorAll('video:not(.local)')];
        return videos.length === 1 && videos.every(v => v.videoWidth > 0);
      }, null, { timeout: 30000 });
    }
    await observe('b1-left');

    await page1.goto('about:blank');
    await knockAndAdmit(page1, 'Probe 1 Rejoin');
    await waitAllSameEpoch([0, 1, 2], epochAfterB1Left + 1);
    await waitTwoRemoteVideos([0, 1, 2]);
    await observe('b1-rejoined');

    const epochAfterRejoin = await waitAllSameEpoch([0, 1, 2], epochAfterB1Left + 1);
    await page2.locator('#leave').click();
    const epochAfterB2Left = await waitAllSameEpoch([0, 1], epochAfterRejoin + 1);
    await pages[0].waitForFunction(() => {
      const videos = [...document.querySelectorAll('video:not(.local)')];
      return videos.length === 1 && videos.every(v => v.videoWidth > 0);
    }, null, { timeout: 30000 });
    await observe('b2-left');

    await page2.goto('about:blank');
    await knockAndAdmit(page2, 'Probe 2 Rejoin');
    await waitAllSameEpoch([0, 1, 2], epochAfterB2Left + 1);
    await waitTwoRemoteVideos([0, 1, 2]);
    await observe('b2-rejoined');

    await snapshot('final');
    console.log('PROBE COMPLETE');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
