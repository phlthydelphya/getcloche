const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const { networkInterfaces } = require('node:os');
const { advertiseIpProblem } = require('./advertise-ip.cjs');
const { auditStorage } = require('./lib/storage-audit.cjs');
const { fitProblems } = require('./lib/room-fit.cjs');
const { blurStage } = require('./lib/smoke-blur.cjs');
const { smokePreflight } = require('./lib/smoke-preflight.cjs');
const b3diag = require('./lib/b3-diag.cjs');
const jvbdiag = require('./lib/jvb-diag.cjs'); // B3-MEDIA-1-TRANSPORT-1: bridge view, hooked through b3.bridge.
const b3pairs = require('./lib/b3-pairs.cjs'); // B3-PAIR-LABELS-1: candidate-pair labels per browser, logging only, on stdout.
// B3-MEDIA-1-E1E4-1: Chrome native log counts per process (E1) and a timestamp on every PASS: line (E4).
// Logging only (scripts/lib/chrome-log.cjs). The capture set is made here, outside the run, so the
// launch lines below only spread its options and flags.
const chromelog = require('./lib/chrome-log.cjs');
chromelog.installPassTimestamps(console);
const chromeLogs = chromelog.create();
const pairLog = b3pairs.create();

// SE3: no page or Playwright text reaches stderr. Errors print as a closed-list class name
// (b3diag.errorName); remote ICE candidates print as a count by transport and type, each from a
// closed set, so no address, port, mDNS name, ufrag, pwd or other field is ever printed.
const CANDIDATE_TRANSPORTS = ['udp', 'tcp'];
const CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay'];
const candidateSummary = lines => {
  if (!Array.isArray(lines)) return 'none captured';
  const counts = new Map();
  for (const line of lines) {
    const parts = typeof line === 'string' ? line.split(' ') : [];
    const transport = CANDIDATE_TRANSPORTS.find(t => t === String(parts[2]).toLowerCase()) || 'other';
    const at = parts.indexOf('typ');
    const type = (at > 0 && CANDIDATE_TYPES.find(t => t === parts[at + 1])) || 'other';
    counts.set(`${transport} ${type}`, (counts.get(`${transport} ${type}`) || 0) + 1);
  }
  return `${lines.length}${counts.size ? ` (${[...counts].map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}`;
};

(async () => {
  // Checked before a browser launches: a stale advertise IP otherwise surfaces a minute
  // later as a media timeout indistinguishable from a real decode failure.
  const env = (() => { try { return readFileSync(`${__dirname}/../.env`, 'utf8'); } catch { return ''; } })();
  const problem = advertiseIpProblem(env, networkInterfaces());
  if (problem) throw new Error(problem);
  const url = process.env.LATCH_TEST_URL || 'http://localhost:18089';
  // SMOKE-READY-1: the target port is the one Compose published, and meet-signal answers there.
  await smokePreflight(url, process.env, env);

  const browser = await chromium.launch({ ...chromeLogs.launchOptions('receivers'), headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    ...chromeLogs.launchArgs(),
  ] });
  console.log(`chrome ${browser.version()} (receivers)`);

  const contexts = [];
  const pages = [];
  const socketCounts = [];
  // T-B1: each sharer's launch, and the titled source tabs Chrome picks for them.
  const sharerBrowsers = [];
  const SOURCE_TITLES = { a: 'latch-share-source-a', b: 'latch-share-source-b' };
  let sources = null;
  // B3-MEDIA-1: phase 5 diagnostics (scripts/lib/b3-diag.cjs). Logging only; every b3 line in
  // phase 5 and in the failure dump can be removed without changing what the smoke checks.
  let b3 = null;

  // Frames each remote video stream has decoded, keyed by SSRC. A tile can hold a
  // frozen frame while the element's currentTime keeps advancing on the MediaStream
  // clock, so survivor health is read at the decoder, not at the element.
  const decodedByStream = page => page.evaluate(async () => {
    const byStream = {};
    for (const pc of window.__testPCs || []) for (const entry of (await pc.getStats()).values()) {
      if (entry.type === 'inbound-rtp' && entry.kind === 'video') byStream[entry.ssrc] = entry.framesDecoded || 0;
    }
    return byStream;
  });
  const FRESH_FRAMES = 15; // ~0.6s of video at the fake device's rate.

  // T-B1 R1: every browser here reaches the server from one caller key, so the open /ws
  // sockets across all of them are that key's connections in the room (cap 4, waiting.go:19).
  // Each page records the count when each of its /ws sockets opens, itself included.
  const wsSockets = [];
  // T-B1 C-sec: every /ws close, with the code and reason the server sent.
  const wsCloses = [];
  const REFUSE_TAKEN = 'duplicate clientId or room full'; // hub.go:266

  const createBrowser = async (index, launch = browser) => {
    const context = await launch.newContext({ permissions: ['camera', 'microphone'] });
    await context.exposeBinding('__latchWsClosed', (_, close) => wsCloses.push({ browser: index, ...close }));
    await context.addInitScript(() => {
      window.__testPCs = [];
      const NativePC = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends NativePC {
        constructor(...args) { super(...args); window.__testPCs.push(this); }
      };
      const NativeWS = window.WebSocket;
      window.WebSocket = class extends NativeWS {
        constructor(...args) {
          super(...args);
          this.addEventListener('close', e => window.__latchWsClosed({ url: new URL(this.url).pathname, code: e.code, reason: e.reason }));
        }
      };
    });
    contexts.push(context);
    const page = await context.newPage();
    pages.push(page);
    socketCounts[index] = 0;
    page.__wsCounts = [];
    page.on('pageerror', e => console.error(`browser ${index}: page error (${b3diag.errorName(e)})`));
    page.on('websocket', socket => {
      socketCounts[index]++;
      if (new URL(socket.url()).pathname === '/ws') {
        wsSockets.push(socket);
        page.__wsCounts.push(wsSockets.filter(s => !s.isClosed()).length);
        // Slice 3: every signaling frame, both directions, for the chat wire checks in 3c/5c.
        page.__chatFrames ||= [];
        socket.on('framesent', frame => page.__chatFrames.push(String(frame.payload)));
        socket.on('framereceived', frame => page.__chatFrames.push(String(frame.payload)));
      }
      socket.on('framereceived', ({ payload }) => {
        try {
          const message = JSON.parse(payload.toString());
          if (message.type === 'offer' && !page.__candidates) {
            page.__candidates = [...new Set(message.sdp.split('\r\n').filter(line => line.startsWith('a=candidate:')))];
          }
          // T-B1 (Slice 8, pooled receive slots): the bridge rewrites SSRCs per receiver, so a
          // receiver finds a share by the page-map, which names the client on each share mid.
          if (message.type === 'joined' && message.clientId) page.__clientId = message.clientId;
          if (message.type === 'page-map') page.__pageMap = message.slots ?? [];
        } catch {}
      });
    });
    return page;
  };

  const getEpoch = async page => {
    // CALL-01: the pill carries the epoch in data-epoch, and only once verified.
    const epoch = await page.locator('[data-security="verified"]').getAttribute('data-epoch');
    assert.match(epoch ?? '', /^\d+$/, `data-epoch must be an integer, got ${JSON.stringify(epoch)}`);
    return parseInt(epoch, 10);
  };
  const epochAbove = (page, prev) => page.waitForFunction(prev => {
    const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
    return /^\d+$/.test(e) && parseInt(e, 10) > prev;
  }, prev, { timeout: 20000 });
  const epochAt = (page, target) => page.waitForFunction(target => {
    const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
    return /^\d+$/.test(e) && parseInt(e, 10) === target;
  }, target, { timeout: 20000 });

  // T-B1: the SSRCs a sharer sends its share on, from its sa and sv senders. Receivers see
  // other SSRCs: the bridge rewrites them per receiver (pooled receive slots, Slice 8).
  const shareSsrcs = page => page.evaluate(async () => {
    const out = {};
    for (const pc of window.__testPCs || []) for (const t of pc.getTransceivers()) {
      if (t.mid !== 'sa' && t.mid !== 'sv') continue;
      for (const entry of (await t.sender.getStats()).values()) if (entry.type === 'outbound-rtp') out[t.mid] = entry.ssrc;
    }
    return out;
  });
  // T-B1: one share as a receiver gets it, read on that receiver's share slot. Chrome
  // reports no totalSamplesDecoded (artifacts/2026-10-02-screen-01-19a/stats-probe.log), so
  // samples that are not concealment stand for decoded sound; they count only while an
  // element plays the track, so they also show the receiver audio guard let it through.
  // Each run logs whether the key exists, and reads the elements that play the slot's track.
  // mids are the receiver's share mids the page-map gives the sharer; on each, the entry read is
  // the one on the SSRC the receiver's current offer carries there.
  const shareMids = (page, sharer) => {
    const slots = (page.__pageMap ?? []).filter(slot => sharer.page.__clientId && slot.clientId === sharer.page.__clientId);
    const sa = slots.find(slot => /^s\d+a$/.test(slot.mid))?.mid;
    const sv = slots.find(slot => /^s\d+v$/.test(slot.mid))?.mid;
    return sa && sv ? { sa, sv } : null;
  };
  const shareSlotStats = (page, mids) => page.evaluate(async ({ sa, sv }) => {
    const out = {};
    for (const pc of window.__testPCs || []) {
      const offered = {};
      let mid = '';
      for (const line of (pc.remoteDescription?.sdp ?? '').split('\r\n')) {
        if (line.startsWith('a=mid:')) mid = line.slice(6);
        const m = /^a=ssrc:(\d+) cname:/.exec(line);
        if (m) offered[mid] = Number(m[1]);
      }
      for (const entry of (await pc.getStats()).values()) {
        if (entry.type !== 'inbound-rtp' || entry.ssrc !== offered[entry.mid]) continue;
        if (entry.mid === sa) {
          const track = pc.getTransceivers().find(t => t.mid === entry.mid)?.receiver.track;
          // 'audio, video': a video element holding the share track would also play its sound.
          const els = [...document.querySelectorAll('audio, video')].filter(el => track && el.srcObject?.getTracks?.().includes(track));
          out.audio = {
            mid: entry.mid, samples: (entry.totalSamplesReceived || 0) - (entry.concealedSamples || 0), level: entry.audioLevel || 0,
            decodedKey: 'totalSamplesDecoded' in entry, ssrc: entry.ssrc,
            els: els.map(el => ({ paused: el.paused, muted: el.muted, readyState: el.readyState, time: el.currentTime })),
          };
        }
        if (entry.mid === sv) out.video = { mid: entry.mid, frames: entry.framesDecoded || 0, ssrc: entry.ssrc };
      }
    }
    return out;
  }, mids);
  // T-B1: exactly one element plays the share sound, unmuted, and its clock moved since the last read.
  const sharePlaying = (prev, now) => {
    const [el, more] = now?.audio?.els ?? [], [was] = prev?.audio?.els ?? [];
    return Boolean(el && !more && was && !el.paused && !el.muted && el.readyState >= 2 && el.time > was.time);
  };

  // Q3 (UX-01 A3): the share panel opens only from More, so open it before reading the links.
  const openShare = async page => {
    if (await page.locator('input[aria-label="Invite link"]').count() === 0) {
      await page.locator('[data-dock="more"]').click();
      await page.getByRole('menuitem', { name: 'Share this room' }).click();
    }
    // The panel mounts before the link is filled in, so wait for the value, not the field.
    await page.waitForFunction(() => document.querySelector('input[aria-label="Invite link"]')?.value);
  };

  // E2EE-01: cumulative drop-reason counters per open browser at each phase end.
  const printE2eeStats = async label => {
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].isClosed()) continue;
      const stats = await pages[i].evaluate(() => (window.__e2eeStats ? window.__e2eeStats() : null));
      console.log(`browser ${i} e2ee drop stats (${label}): ${JSON.stringify(stats)}`);
    }
  };

  // The pre-join starts with camera and mic resting (owner design), so a person who wants to be
  // seen and heard turns them on at Getting ready, before knocking or opening the room.
  const cameraAndMicOn = async page => {
    for (const label of ['Camera', 'Mic']) {
      await page.locator('.latch-prejoin').getByRole('button', { name: label, exact: true }).click();
      await page.waitForFunction(l => document.querySelector(`.latch-prejoin button[aria-label="${l}"]`)?.getAttribute('aria-pressed') === 'true', label, { timeout: 20000 });
    }
  };

  try {
    // 1. Creator becomes host. Browser 0 creates a room through the real UI
    //    (Landing -> create), lands on /<roomId>#<S>, reaches a verified pill as host.
    const page0 = await createBrowser(0);
    // 1b (on by default; SMOKE_BLUR=0 skips it with a SKIP line, lib/smoke-blur.cjs): the host
    // turns on background blur at the pre-join, the engine loads from this origin, and the
    // call sends the blurred track.
    // setBlur sets aria-pressed only once loadBlur has resolved and the processed track
    // is in the stream (preJoinMedia.ts:170-196). Phase 3's decode check then stands as
    // the receivers decoding the host's blurred video.
    const blurMode = blurStage(process.env);
    const smokeBlur = blurMode.run;
    const origin = new URL(url).origin;
    const blurFetches = [];
    const offOrigin = [];
    const checkBlurFetches = step => {
      assert.ok(blurFetches.length > 0, `phase 1b (${step}): no request under /vendor/obscura/`);
      const bad = blurFetches.filter(f => f.origin !== origin || !(f.status >= 200 && f.status < 300));
      assert.deepEqual(bad, [], `phase 1b (${step}): /vendor/obscura/ responses not same-origin 2xx`);
      assert.deepEqual(offOrigin, [], `phase 1b (${step}): browser 0 requested another origin`);
    };
    const blurButton = (pressed, step) => page0.waitForFunction(want => {
      const b = [...document.querySelectorAll('.latch-prejoin [role="switch"]')].find(s => s.textContent.trim() === 'Blur background');
      return b && !b.disabled && b.getAttribute('aria-checked') === want;
    }, pressed, { timeout: 20000 }).catch(() => {
      throw new Error(`phase 1b (${step}): no enabled Blur background switch with aria-checked="${pressed}"`);
    });
    if (smokeBlur) {
      const record = (request, status) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/vendor/obscura/')) blurFetches.push({ origin: u.origin, path: u.pathname, status });
      };
      page0.on('response', response => record(response.request(), response.status()));
      page0.on('requestfailed', request => record(request, `failed ${request.failure()?.errorText}`));
      page0.on('request', request => {
        const u = new URL(request.url());
        if (/^https?:$/.test(u.protocol) && u.origin !== origin) offOrigin.push(u.origin);
      });
    }
    await page0.goto(url);
    await page0.getByRole('button', { name: 'Pull up a chair' }).first().click();
    await page0.getByLabel('Your name').fill('Browser 0');
    await cameraAndMicOn(page0);
    if (smokeBlur) {
      await page0.locator('.latch-prejoin').getByRole('button', { name: 'Camera effects', exact: true }).click();
      await page0.locator('.latch-prejoin').getByRole('switch', { name: 'Blur background', exact: true }).click();
      await blurButton('true', 'a');
      checkBlurFetches('b');
    }
    await page0.locator('.latch-prejoin').getByRole('button', { name: 'Pull up a chair', exact: true }).click();
    await page0.waitForFunction(() => location.pathname.length > 1, null, { timeout: 20000 });
    await page0.waitForFunction(() => {
      const pill = document.querySelector('[data-security="verified"]');
      return pill?.textContent === 'Encrypted';
    }, null, { timeout: 20000 });

    await openShare(page0);
    await page0.waitForFunction(() => {
      const el = document.querySelector('input[aria-label="Invite link"]');
      return el && el.value && el.value.length > 0;
    }, null, { timeout: 20000 });

    const inviteLink = await page0.locator('input[aria-label="Invite link"]').inputValue();
    const roomUrl = await page0.locator('input[aria-label="Room link"]').inputValue();
    const secretText = await page0.locator('input[aria-label="Password"]').inputValue();
    assert.ok(inviteLink && roomUrl && secretText, 'share panel must expose invite link, room link, and password');
    assert.match(inviteLink, /^https?:\/\/[^/]+\/[^#]+#v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\./, 'invite link must be formatted as V1 fragment');
    assert.ok(await page0.locator('button:has-text("Rotate Link")').count() > 0, 'share panel must expose Rotate Link button');
    assert.ok(await page0.locator('button:has-text("Revoke All Links")').count() > 0, 'share panel must expose Revoke All Links button');
    console.log('PASS: phase 1: creator created room and reached a verified privacy mark (Encrypted) as host');
    await printE2eeStats('phase 1');

    if (smokeBlur) {
      await page0.waitForFunction(() => (window.__testPCs || [])
        .some(pc => pc.getSenders().some(s => s.track?.kind === 'video')), null, { timeout: 20000 });
      const sent = await page0.evaluate(() => (window.__testPCs || []).flatMap(pc => pc.getSenders())
        .filter(s => s.track?.kind === 'video')
        .map(s => ({ generator: s.track instanceof MediaStreamTrackGenerator, readyState: s.track.readyState })));
      console.log(`phase 1b: browser 0 video senders with a track: ${JSON.stringify(sent)}`);
      assert.ok(sent.length > 0 && sent.every(s => s.generator && s.readyState === 'live'),
        'phase 1b (c): browser 0 sends a video track that is not the live blurred MediaStreamTrackGenerator');
      checkBlurFetches('c');
      console.log(`phase 1b: /vendor/obscura/ responses ${blurFetches.length}, all same-origin 2xx; requests to another origin ${offOrigin.length}`);
      console.log('PASS: phase 1b: blur on at pre-join, engine loaded same-origin, blurred track sent');
    } else {
      console.log(blurMode.line);
    }

    // 2. Wrong password sends nothing. Browser 1 opens /<roomId> without the fragment, types S
    //    with a wrong check character: sees "That password doesn't look right. Check it and try
    //    again." and opens no WebSocket (assert on the socket count, not on UI text alone).
    const page1 = await createBrowser(1);
    await page1.goto(roomUrl);
    const wrongChar = secretText.slice(-1) === 'A' ? 'B' : 'A';
    const wrongSecret = secretText.slice(0, -1) + wrongChar;
    await page1.getByLabel('Password').fill(wrongSecret);
    await page1.getByRole('button', { name: 'Come in' }).click();
    await page1.waitForFunction(() => document.body.textContent.includes("That password doesn't look right. Check it and try again."), null, { timeout: 10000 });
    assert.equal(socketCounts[1], 0, 'wrong password must not open any WebSocket');
    console.log('PASS: phase 2: wrong password rejected locally with no WebSocket opened');
    await printE2eeStats('phase 2');

    // 3. Admission. Browsers 1 and 2 open the invite link, preflight, knock; browser 0 sees each
    //    "<name> is waiting" and clicks Let in; all three agree on an advanced epoch and each decodes
    //    two remote videos.
    await page1.goto('about:blank');
    await page1.goto(inviteLink);
    await page1.getByLabel('Your name').fill('Browser 1');
    await cameraAndMicOn(page1);
    await page1.getByRole('button', { name: 'Knock' }).click();

    const page2 = await createBrowser(2);
    await page2.goto(inviteLink);
    await page2.getByLabel('Your name').fill('Browser 2');
    await cameraAndMicOn(page2);
    await page2.getByRole('button', { name: 'Knock' }).click();

    await page0.waitForSelector('.host-knock:has-text("Browser 1 is waiting")', { timeout: 20000 });
    await page0.locator('.host-knock:has-text("Browser 1 is waiting") button:has-text("Let in")').click();

    await page0.waitForSelector('.host-knock:has-text("Browser 2 is waiting")', { timeout: 20000 });
    await page0.locator('.host-knock:has-text("Browser 2 is waiting") button:has-text("Let in")').click();

    for (const p of [page0, page1, page2]) {
      await p.waitForFunction(() => {
        const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
        return /^\d+$/.test(e) && parseInt(e, 10) >= 2;
      }, null, { timeout: 20000 });
    }
    const epochPhase3 = await getEpoch(page0);
    assert.ok(epochPhase3 >= 2, `expected advanced epoch >= 2, got ${epochPhase3}`);
    for (const p of [page1, page2]) {
      assert.equal(await getEpoch(p), epochPhase3, 'all admitted members must report identical advanced epoch');
    }
    for (const p of [page0, page1, page2]) {
      await p.waitForFunction(() => {
        const videos = [...document.querySelectorAll('video:not(.local)')];
        return videos.length === 2 && videos.every(v => v.videoWidth > 0 && v.currentTime > 1);
      }, null, { timeout: 45000 });
    }
    console.log(`PASS: phase 3: admission admitted browsers 1 and 2; all 3 on epoch ${epochPhase3} and decoding 2 remote videos`);
    await printE2eeStats('phase 3');
    await pairLog.print(pages, 'phase 3');

    // Visible encryption v1: behind each privacy mark, the same room code, made from this
    // epoch's MLS authenticator. The host's ask opens every guest's drawer on its own code.
    // The drawers toggle from the mark itself (Escape would also close browser 0's share panel).
    const privacy = p => p.locator('.cloche-privacy-button');
    const readCode = async p => {
      await privacy(p).click();
      const code = p.getByTestId('room-code');
      await code.waitFor({ timeout: 10000 });
      return code.evaluate(el => ({ code: [...el.children].map(c => c.textContent).join(' '), epoch: Number(el.dataset.codeEpoch) }));
    };
    const codes3e = [];
    for (const p of [page0, page1, page2]) codes3e.push(await readCode(p));
    assert.match(codes3e[0].code, /^\d{5} \d{5} \d{5} \d{5}$/, `phase 3e: browser 0 room code is not four groups of five digits: ${codes3e[0].code}`);
    for (const [i, c] of codes3e.entries()) {
      assert.equal(c.epoch, epochPhase3, `phase 3e: browser ${i} shows a code for epoch ${c.epoch}, not ${epochPhase3}`);
      assert.equal(c.code, codes3e[0].code, `phase 3e: browser ${i} shows a different room code`);
    }
    for (const p of [page1, page2]) {
      await privacy(p).click();
      await p.getByTestId('security-drawer').waitFor({ state: 'hidden' });
    }
    await page0.getByRole('button', { name: 'Ask everyone to check' }).click();
    for (const [i, p] of [page1, page2].entries()) {
      await p.getByText('The host asks everyone to read this code aloud and compare.').waitFor({ timeout: 10000 });
      assert.equal(await p.getByTestId('security-drawer').isVisible(), true, `phase 3e: browser ${i + 1} drawer did not open on the host's ask`);
    }
    for (const p of [page0, page1, page2]) {
      await privacy(p).click();
      await p.getByTestId('security-drawer').waitFor({ state: 'hidden' });
    }
    console.log('PASS: phase 3e: all 3 browsers showed the same room code for this epoch; the host ask opened the drawer on both guests');

    // Slice 3 phase 3c: group chat, a raised hand and a reaction among three verified members.
    // Everything rides MLS application messages; no plaintext canary may reach the wire.
    const canary = `S3-canary-${require('node:crypto').randomBytes(8).toString('hex')}`;
    const openChat = async page => {
      if (!(await page.locator('#latch-flyout-chat').count())) await page.getByRole('button', { name: /^Chat/ }).click();
    };
    const sendChat = async (page, body) => {
      await openChat(page);
      await page.getByRole('textbox', { name: 'Message' }).fill(body);
      await page.getByRole('button', { name: 'Send' }).click();
    };
    const mark3c = [page0, page1, page2].map(p => (p.__chatFrames || []).length);
    await sendChat(page0, canary);
    for (const p of [page1, page2]) {
      await openChat(p);
      await p.locator('.latch-chat-body', { hasText: canary }).waitFor({ timeout: 10000 });
    }
    const reply = `${canary}-reply`;
    await sendChat(page2, reply);
    const replyItem = page0.locator('.latch-chat-message', { hasText: reply });
    await replyItem.waitFor({ timeout: 10000 });
    const author = (await replyItem.locator('.latch-chat-from').textContent()) || '';
    assert.equal(author, 'Browser 2', `phase 3c: the host should see browser 2's knock name, saw "${author}"`);
    for (const p of [page0, page1, page2]) await p.getByRole('button', { name: /^Chat/ }).click(); // close for the later phases
    await page1.getByRole('button', { name: 'Raise a hand' }).click();
    for (const p of [page0, page2]) {
      await p.locator('[data-testid^="video-tile-"] [aria-label="Hand raised"]').first().waitFor({ timeout: 10000 });
    }
    await page1.getByRole('button', { name: 'Raise a hand' }).click();
    for (const p of [page0, page2]) {
      await p.locator('[data-testid^="video-tile-"] [aria-label="Hand raised"]').first().waitFor({ state: 'detached', timeout: 10000 });
    }
    await page2.getByRole('button', { name: 'React', exact: true }).click();
    await page2.getByRole('button', { name: 'React 👏' }).click();
    await page2.getByRole('button', { name: 'React', exact: true }).click();
    for (const p of [page0, page1]) {
      await p.locator('[data-testid^="video-tile-"] [aria-label="Reaction 👏"]').first().waitFor({ timeout: 10000 });
    }
    const frames3c = [page0, page1, page2].flatMap((p, i) => (p.__chatFrames || []).slice(mark3c[i]));
    assert.ok(frames3c.some(f => f.includes('"type":"chat"')), 'phase 3c: no chat frame captured');
    assert.ok(!frames3c.some(f => f.includes('S3-canary') || f.includes('"raised"') || f.includes('👏')), 'phase 3c: plaintext on the wire');
    console.log('PASS: phase 3c: three members exchanged chat, a hand and a reaction; the host saw the knock name; no plaintext on the wire');
    await printE2eeStats('phase 3c');

    // Direct chats: the host messages browser 2 alone, and browser 2 answers. The pair talks
    // through a two-person MLS group of its own and the server sends each frame to the other
    // member only, so browser 1 receives no direct frame at all. No plaintext reaches the wire.
    const dmCanary = `DM-canary-${require('node:crypto').randomBytes(8).toString('hex')}`;
    const mark3d = [page0, page1, page2].map(p => (p.__chatFrames || []).length);
    await openChat(page0);
    await page0.getByRole('combobox', { name: 'Message one person' }).selectOption({ label: 'Browser 2' });
    await page0.getByText('Only you and Browser 2 can read these.').waitFor({ timeout: 5000 });
    await page0.getByRole('textbox', { name: 'Message' }).fill(dmCanary);
    await page0.getByRole('button', { name: 'Send' }).click();
    await openChat(page2);
    const dmThread = page2.locator('.latch-chat-thread').filter({ hasText: /1$/ });
    await dmThread.waitFor({ timeout: 15000 });
    await dmThread.click();
    await page2.locator('.latch-chat-body', { hasText: dmCanary }).waitFor({ timeout: 10000 });
    assert.equal(await page2.locator('.latch-chat-message[data-private="true"]', { hasText: dmCanary }).count(), 1,
      'phase 3d: browser 2 should see the direct message as private');
    await page2.getByRole('textbox', { name: 'Message' }).fill(`${dmCanary}-back`);
    await page2.getByRole('button', { name: 'Send' }).click();
    await page0.locator('.latch-chat-body', { hasText: `${dmCanary}-back` }).waitFor({ timeout: 10000 });
    await openChat(page1);
    assert.equal(await page1.locator('.latch-chat-body', { hasText: dmCanary }).count(), 0, 'phase 3d: browser 1 sees a direct message');
    assert.equal(await page1.locator('.latch-chat-threads').count(), 0, 'phase 3d: browser 1 has a thread it never started');
    for (const p of [page0, page1, page2]) await p.getByRole('button', { name: /^Chat/ }).click();
    const frames3d = [page0, page1, page2].map((p, i) => (p.__chatFrames || []).slice(mark3d[i]));
    for (const i of [0, 2]) assert.ok(frames3d[i].some(f => f.includes('"type":"direct"')), `phase 3d: browser ${i} sent or got no direct frame`);
    assert.ok(!frames3d[1].some(f => f.includes('"type":"direct"')), 'phase 3d: browser 1 received a direct frame');
    assert.ok(!frames3d.flat().some(f => f.includes('DM-canary')), 'phase 3d: plaintext on the wire');
    console.log('PASS: phase 3d: the host and browser 2 exchanged direct messages; browser 1 received no direct frame; no plaintext on the wire');

    // ROOM-FIT: the phase-1 share panel is still open; at the floor size its sheet covers the dock
    // (owner-ruled intended), so close it the way a user would before reaching More.
    await pages[0].getByRole('button', { name: 'Close Share this room' }).click();
    await pages[0].locator('[data-panel-id="invite"]').waitFor({ state: 'detached' });
    assert.equal(await pages[0].locator('[data-panel-id="invite"]').count(), 0, 'browser 0: invite flyout still open');
    const moreHit = await pages[0].locator('[data-dock="more"]').evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('[data-dock="more"]') === el;
    });
    assert.ok(moreHit, 'browser 0: More is covered at its centre');

    // ROOM-FIT: the real call, at the floor size (Q1), with the share panel opened from More (Q3).
    await pages[0].setViewportSize({ width: 375, height: 812 });
    await pages[0].getByRole('button', { name: 'More' }).click();
    await pages[0].getByRole('menuitem', { name: 'Share this room' }).click();
    await pages[0].locator('[data-panel-id="invite"]').waitFor();
    await pages[0].evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const fit = await pages[0].evaluate(fitProblems);
    assert.deepEqual(fit, [], `browser 0 room-fit:\n${fit.join('\n')}`);

    // The sheet's own Close must be reachable on-screen at the floor size.
    const closeShare = pages[0].getByRole('button', { name: 'Close Share this room' });
    const closeAt = await closeShare.evaluate(el => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        viewport: { width: innerWidth, height: innerHeight },
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        onScreen: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        hit: hit === el || el.contains(hit),
      };
    });
    assert.ok(closeAt.onScreen, `browser 0: Close Share this room is off-screen: ${JSON.stringify(closeAt)}`);
    assert.ok(closeAt.hit, `browser 0: Close Share this room is covered at its centre: ${JSON.stringify(closeAt)}`);
    console.log(`ROOM-FIT: clicking Close Share this room at viewport ${JSON.stringify(closeAt.viewport)} rect ${JSON.stringify(closeAt.rect)}`);
    await closeShare.click();
    await pages[0].locator('[data-panel-id="invite"]').waitFor({ state: 'detached' });
    await pages[0].setViewportSize({ width: 1280, height: 720 });
    assert.deepEqual(pages[0].viewportSize(), { width: 1280, height: 720 });

    // UX-01 C2: the host spotlights someone; every admitted browser shows the
    // same stage tile and the chip; a guest has no Spotlight button; Clear
    // takes it away everywhere.
    // Every tile tool sits in the tile's one "more" menu (owner, 2026-11-21): open it first.
    await pages[1].locator('button[aria-label^="Options for "]').first().click();
    await pages[1].getByRole('menu').waitFor();
    assert.equal(await pages[1].locator('button[aria-label^="Spotlight "]').count(), 0, 'browser 1: a guest has no Spotlight');
    await pages[1].keyboard.press('Escape');
    await pages[1].getByRole('menu').waitFor({ state: 'detached' });
    await pages[0].locator('button[aria-label^="Options for "]').first().click();
    await pages[0].locator('button[aria-label^="Spotlight "]').first().click();
    // Review F8: read the stage only once the server's set has arrived (the chip shows it).
    await pages[0].getByTestId('spotlight-chip').waitFor({ timeout: 10000 });
    const stageId = await pages[0].locator('[data-testid^="stage-tile-"]').first().getAttribute('data-testid');
    for (const [i, p] of pages.slice(0, 3).entries()) {
      await p.getByTestId('spotlight-chip').waitFor({ timeout: 10000 });
      await p.locator(`[data-testid="${stageId}"]`).waitFor({ timeout: 10000 });
    }
    await pages[0].getByRole('button', { name: 'Clear spotlight' }).click();
    // No Gallery click afterwards (review F8): it would lock userLockedMode for every later phase. Speaker view
    // renders each remote video once (stage plus filmstrip), so the later video counts hold.
    for (const p of pages.slice(0, 3)) await p.getByTestId('spotlight-chip').waitFor({ state: 'detached', timeout: 10000 });
    console.log(`PASS: phase 3b: host spotlit ${stageId.slice('stage-tile-'.length, 'stage-tile-'.length + 4)}…; all 3 browsers showed it; Clear cleared it`);

    // 4. Not today. Browser 3 knocks; host clicks Not today; browser 3 shows "You weren't let in this time."
    //    with the label "From someone with the password", is back at the gate, and never joined.
    //    Before the Deny, the host first clicks Not now: browser 3 shows "You're still waiting to be let in.",
    //    the knock disappears from the host and reappears after the 60 s hide, and only then does the
    //    host click Not today — which must still apply (owner ruling i).
    const page3 = await createBrowser(3);
    // Record whether the pill ever reaches verified, not just where it ends up. The flag lives here,
    // so a navigation can't reset it, and each document reports its observer so a missing one can't
    // pass as "never verified".
    let verifiedSeen = false;
    let observers = 0;
    await page3.exposeFunction('__latchObserverReady', () => { observers += 1; });
    await page3.exposeFunction('__latchVerifiedSeen', () => { verifiedSeen = true; });
    await page3.addInitScript(() => {
      new MutationObserver(() => {
        if (document.querySelector('[data-security="verified"]')) window.__latchVerifiedSeen();
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-security'] });
      window.__latchObserverReady();
    });
    await page3.goto(inviteLink);
    await page3.getByLabel('Your name').fill('Browser 3');
    await cameraAndMicOn(page3);
    await page3.getByRole('button', { name: 'Knock' }).click();

    await page0.waitForSelector('.host-knock:has-text("Browser 3 is waiting")', { timeout: 20000 });
    await page0.locator('.host-knock:has-text("Browser 3 is waiting") button:has-text("Not now")').click();

    await page3.waitForFunction(() => document.body.textContent.includes("You're still waiting to be let in."), null, { timeout: 10000 });
    await page0.waitForSelector('.host-knock:has-text("Browser 3 is waiting")', { state: 'detached', timeout: 10000 });

    // Reappears after the 60 s hide:
    await page0.waitForSelector('.host-knock:has-text("Browser 3 is waiting")', { timeout: 75000 });
    await page0.locator('.host-knock:has-text("Browser 3 is waiting") button:has-text("Not today")').click();

    await page3.waitForFunction(() => document.body.textContent.includes("You weren't let in this time."), null, { timeout: 10000 });
    await page3.waitForFunction(() => document.body.textContent.includes('From someone with the password'), null, { timeout: 10000 });
    await page3.waitForSelector('input[aria-label="Password"]', { timeout: 10000 });
    assert.ok(observers >= 1, 'browser 3 had a verified-pill observer');
    assert.equal(verifiedSeen, false, "browser 3 was denied and its pill never reached verified");
    assert.equal(await page3.locator('[data-security="verified"]').count(), 0);
    console.log('PASS: phase 4: Not now delayed knock reappeared after 60s hide; Not today verified and returned browser 3 to gate');
    await printE2eeStats('phase 4');
    await pairLog.print(pages, 'phase 4');

    b3 = b3diag.create({ pages, survivors: [0, 2] });
    b3.bridge = jvbdiag.create();
    b3.pairs = pairLog;
    await b3.install();
    await b3.sample('pre-leave');
    await b3.markPage('capture-start');

    // 5. Removal. Browser 1 leaves; the two survivors rotate to one advanced epoch and keep
    //    decoding each other.
    await page1.locator('#leave').click();
    b3.mark('leave-clicked');
    b3.run();
    await page0.waitForFunction(prev => {
      const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
      return /^\d+$/.test(e) && parseInt(e, 10) > prev;
    }, epochPhase3, { timeout: 20000 });
    const epochPhase5 = await getEpoch(page0);
    b3.mark('epoch-page0', 0, epochPhase5);
    await page2.waitForFunction(target => {
      const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
      return /^\d+$/.test(e) && parseInt(e, 10) === target;
    }, epochPhase5, { timeout: 20000 });
    b3.mark('epoch-page2', 2, epochPhase5);

    for (const p of [page0, page2]) {
      assert.equal(await p.locator('video:not(.local)').count(), 1);
      const before = await decodedByStream(p);
      b3.mark('window-start', pages.indexOf(p), before);
      const streams = Object.keys(before);
      assert.ok(streams.length > 0, 'survivor has no remote video stream after rotation');
      const deadline = Date.now() + 15000;
      let fresh = [], after = before;
      do {
        await p.waitForTimeout(250);
        after = await decodedByStream(p);
        fresh = streams.filter(ssrc => (after[ssrc] ?? 0) - before[ssrc] >= FRESH_FRAMES);
      } while (fresh.length === 0 && Date.now() < deadline);
      const best = Math.max(...streams.map(ssrc => (after[ssrc] ?? 0) - before[ssrc]));
      await b3.markPage('window-end', pages.indexOf(p), { after, best, fresh: fresh.length });
      assert.equal(fresh.length, 1, `expected survivor to keep decoding (+${best} frames)`);
    }
    await b3.finish('pass');
    console.log(`PASS: phase 5: browser 1 left; survivors rotated to epoch ${epochPhase5} and keep decoding`);
    await printE2eeStats('phase 5');
    await pairLog.print(pages, 'phase 5');

    // Slice 3 phase 5c: chat after browser 1 left. mls.test.cjs T1.3 proves it can't read later
    // messages; this shows the integrated flow, the wire, and that leaving wiped its chat.
    const canary2 = `${canary}-after-leave`;
    const mark5c = (page1.__chatFrames || []).length;
    await sendChat(page0, canary2);
    await openChat(page2);
    await page2.locator('.latch-chat-body', { hasText: canary2 }).waitFor({ timeout: 10000 });
    if (!page1.isClosed()) {
      assert.equal(await page1.locator('.latch-chat-body').count(), 0, 'phase 5c: browser 1 still shows chat after leaving');
      assert.ok(!(page1.__chatFrames || []).slice(mark5c).some(f => f.includes('"type":"chat"')), 'phase 5c: browser 1 received a chat frame after leaving');
    }
    for (const p of [page0, page2]) await p.getByRole('button', { name: /^Chat/ }).click();
    console.log('PASS: phase 5c: survivors exchanged chat after browser 1 left; browser 1 got none and kept none');

    // 6. Rejoin by knock. Browser 1 re-opens the invite link, knocks with a new clientId, is
    //    let in; encrypted media restored.
    await page1.goto('about:blank');
    await page1.goto(inviteLink);
    await page1.getByLabel('Your name').fill('Browser 1 Rejoin');
    await cameraAndMicOn(page1);
    await page1.getByRole('button', { name: 'Knock' }).click();

    await page0.waitForSelector('.host-knock:has-text("Browser 1 Rejoin is waiting")', { timeout: 20000 });
    await page0.locator('.host-knock:has-text("Browser 1 Rejoin is waiting") button:has-text("Let in")').click();

    await page0.waitForFunction(prev => {
      const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
      return /^\d+$/.test(e) && parseInt(e, 10) > prev;
    }, epochPhase5, { timeout: 20000 });
    const epochPhase6 = await getEpoch(page0);
    for (const p of [page1, page2]) {
      await p.waitForFunction(target => {
        const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
        return /^\d+$/.test(e) && parseInt(e, 10) === target;
      }, epochPhase6, { timeout: 20000 });
    }
    for (const p of [page0, page1, page2]) {
      await p.waitForFunction(() => {
        const videos = [...document.querySelectorAll('video:not(.local)')];
        return videos.length === 2 && videos.every(v => v.videoWidth > 0);
      }, null, { timeout: 30000 });
    }
    console.log(`PASS: phase 6: browser 1 rejoined by knock, converged to epoch ${epochPhase6}, and media restored`);
    await printE2eeStats('phase 6');

    // Send to waiting room (plan 2026-11-25): the host moves browser 2 back to the waiting room
    //    from its tile's menu. Browser 2 sees why it is waiting, the survivors commit its Remove,
    //    and the host's waiting room marks the knock "Back from the room". Let in brings it back
    //    on a new epoch with media both ways. The chat from before is gone on browser 2, and a
    //    message sent after the return reaches it.
    //    Phase 3d left the host and browser 2 reading their direct chat, so both go back to the
    //    room's thread first.
    const roomThread = async page => {
      await openChat(page);
      const everyone = page.locator('.latch-chat-thread', { hasText: /^Everyone/ });
      if (await everyone.count()) await everyone.click();
    };
    const canary6b = `${canary}-before-waiting`;
    for (const p of [page0, page2]) await roomThread(p);
    await sendChat(page0, canary6b);
    await page2.locator('.latch-chat-body', { hasText: canary6b }).waitFor({ timeout: 10000 });
    for (const p of [page0, page2]) await p.getByRole('button', { name: /^Chat/ }).click();
    await page0.getByRole('button', { name: 'Options for Browser 2 camera' }).first().click();
    await page0.getByRole('menuitem', { name: 'Back to the door' }).click();
    await page2.waitForFunction(() => document.body.textContent.includes("The host moved you to the waiting room. Chat from before you stepped out isn't kept."), null, { timeout: 20000 });
    await epochAbove(page0, epochPhase6);
    const epochSentOut = await getEpoch(page0);
    await epochAt(page1, epochSentOut);
    await page0.waitForSelector('.host-knock:has-text("Browser 2 is waiting")', { timeout: 20000 });
    await page0.locator('[data-dock="people"]').click();
    await page0.locator('.latch-row--waiting', { hasText: 'Browser 2' }).locator('.latch-waiting-note', { hasText: 'Back from the room' }).waitFor({ timeout: 10000 });
    await page0.locator('[data-dock="people"]').click();
    await page0.locator('.host-knock:has-text("Browser 2 is waiting") button:has-text("Let in")').click();
    await epochAbove(page0, epochSentOut);
    const epochPhase6b = await getEpoch(page0);
    for (const p of [page1, page2]) await epochAt(p, epochPhase6b);
    for (const p of [page0, page1, page2]) {
      await p.waitForFunction(() => {
        const videos = [...document.querySelectorAll('video:not(.local)')];
        return videos.length === 2 && videos.every(v => v.videoWidth > 0 && v.currentTime > 1);
      }, null, { timeout: 45000 });
    }
    await openChat(page2);
    assert.equal(await page2.locator('.latch-chat-body', { hasText: canary6b }).count(), 0, 'phase 6b: browser 2 still shows chat from before it was sent out');
    await roomThread(page0); // the host still holds its direct chat with the browser 2 that left
    const canary6bAfter = `${canary}-after-waiting`;
    await sendChat(page0, canary6bAfter);
    await page2.locator('.latch-chat-body', { hasText: canary6bAfter }).waitFor({ timeout: 10000 });
    for (const p of [page0, page2]) await p.getByRole('button', { name: /^Chat/ }).click();
    console.log(`PASS: phase 6b: host sent browser 2 to the waiting room (epoch ${epochSentOut}) and let it back in; converged to epoch ${epochPhase6b}, media restored, old chat gone, new chat arrives`);
    await printE2eeStats('phase 6b');

    // T-B1 (SCREEN-01 step 19a, the engine's shareScreen; 19b clicks the React dock after
    // steps 17-18). Two sharers with sound, each decoded at every receiver; a stop through
    // the capture track's onended clears the slot. Each sharer has its own launch without
    // the fake picker, which only ever gives a whole screen, whose sound the app drops by
    // design (keepShareAudio). Chrome picks the sharer's titled source tab instead
    // (latch-pm ruling (D), 2026-10-02; artifacts/2026-10-02-screen-01-19a/tab-probe.log).
    // The receivers stay on the launch above. Needs a server announcing 2 share slots:
    // a stack with docker-compose.sharetest.yml on top of docker-compose.test.yml.
    sources = http.createServer((req, res) => {
      const title = SOURCE_TITLES[req.url.slice(1)];
      if (!title) { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'text/html');
      // A steady tone, so the tab's sound is never silence.
      res.end(`<title>${title}</title><script>const c = new AudioContext(); const o = c.createOscillator(); o.connect(c.destination); o.start();</script>`);
    });
    await new Promise(resolve => sources.listen(0, '127.0.0.1', resolve));
    // R1 (latch-pm 14:12, latch-1e co-sign 14:14): every smoke browser shares one caller key,
    // and the cap is 4 connections per key per room, so Sharer B would be the 5th. Browser 2
    // leaves cleanly first, and from here on it is in no receiver list or wait.
    await page2.locator('#leave').click();
    await epochAbove(page0, epochPhase6b);
    let epochNow = await getEpoch(page0);
    await epochAt(page1, epochNow);
    await page0.waitForFunction(() => document.querySelector('.latch-room-heading')?.textContent === '2 people here', null, { timeout: 20000 });
    console.log(`T-B1 R1(a): browser 2 left before the sharers knock; host roster reads "2 people here"; room at epoch ${epochNow}`);
    const sharers = [];
    for (const [key, name, expectedCount] of [['a', 'Sharer A', 3], ['b', 'Sharer B', 4]]) {
      const launch = await chromium.launch({ ...chromeLogs.launchOptions(`sharer-${key}`), headless: true, args: [
        '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
        `--auto-select-tab-capture-source-by-title=${SOURCE_TITLES[key]}`,
        ...chromeLogs.launchArgs(),
      ] });
      sharerBrowsers.push(launch);
      console.log(`chrome ${launch.version()} (${name})`);
      assert.equal(launch.version(), browser.version(), 'sharers and receivers must run the same Chrome');
      const page = await createBrowser(pages.length, launch);
      const sharer = { name, page, shareStops: 0 };
      page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
        try { if (JSON.parse(payload.toString()).type === 'share-stop') sharer.shareStops++; } catch {}
      }));
      await page.addInitScript(() => {
        // What the picker gave, read before the app drops any track, and the browser's own end of it.
        const devices = navigator.mediaDevices;
        if (!devices?.getDisplayMedia) return;
        const native = devices.getDisplayMedia.bind(devices);
        devices.getDisplayMedia = async options => {
          const stream = await native(options);
          const video = stream.getVideoTracks()[0];
          const capture = { surface: video?.getSettings().displaySurface, audio: stream.getAudioTracks().map(t => t.label), ended: false };
          video?.addEventListener('ended', () => { capture.ended = true; });
          window.__shareCapture = capture;
          return stream;
        };
      });
      sharer.source = await page.context().newPage();
      await sharer.source.goto(`http://localhost:${sources.address().port}/${key}`);
      await page.bringToFront();
      await page.goto(inviteLink);
      await page.getByLabel('Your name').fill(name);
      await cameraAndMicOn(page);
      await page.getByRole('button', { name: 'Knock' }).click();
      await page0.waitForSelector(`.host-knock:has-text("${name} is waiting")`, { timeout: 20000 });
      console.log(`T-B1 R1(b): open /ws connections from the one caller key at ${name}'s knock, ${name} included: ${JSON.stringify(page.__wsCounts)}`);
      assert.deepEqual(page.__wsCounts, [expectedCount], `${name}'s knock must be connection ${expectedCount} of the caller key's 4`);
      await page0.locator(`.host-knock:has-text("${name} is waiting") button:has-text("Let in")`).click();
      sharers.push(sharer);
      await epochAbove(page0, epochNow);
      epochNow = await getEpoch(page0);
      for (const p of [page1, ...sharers.map(s => s.page)]) await epochAt(p, epochNow);
    }
    const [sharerA, sharerB] = sharers;
    const everyone = [page0, page1, ...sharers.map(s => s.page)];
    // Camera media is up everywhere first, so each sharer has had media-ready and its share slots.
    const cameraTiles = count => p => p.waitForFunction(count => {
      const videos = [...document.querySelectorAll('video:not(.local)')];
      return videos.length === count && videos.every(v => v.videoWidth > 0);
    }, count, { timeout: 45000 });
    for (const p of everyone) await cameraTiles(3)(p);

    for (const s of sharers) {
      await s.page.evaluate(() => window.__latchLegacy.shareScreen());
      const capture = await s.page.evaluate(() => window.__shareCapture ?? null);
      assert.ok(capture, `${s.name}: shareScreen() made no capture (does the server announce share slots?)`);
      console.log(`T-B1: ${s.name} capture: surface ${capture.surface}, audio ${JSON.stringify(capture.audio)}`);
      assert.equal(capture.surface, 'browser', `${s.name}: the picker must give the source tab, not a screen`);
      assert.deepEqual(capture.audio, ['Tab audio'], `${s.name}: the share must carry the tab's sound`);
      const deadline = Date.now() + 10000;
      do {
        s.ssrcs = await shareSsrcs(s.page);
        if (s.ssrcs.sa && s.ssrcs.sv) break;
        await s.page.waitForTimeout(250);
      } while (Date.now() < deadline);
      assert.ok(s.ssrcs.sa && s.ssrcs.sv, `${s.name}: no outbound share stream on sa and sv (${JSON.stringify(s.ssrcs)})`);
    }

    // Slice 8: with pooled receive slots a receiver gets the video only of the shares it has on
    // show (it asks the bridge per tile), and the share view shows one share until Both is picked.
    // Browsers 0 and 1 see two shares, so each picks Both, as a user does to see them side by
    // side; each sharer sees only the other's share, which shows on its own.
    for (const p of [page0, page1]) {
      await p.getByRole('group', { name: 'Shared screens' }).getByRole('button', { name: 'Both' }).click({ timeout: 20000 });
      await p.waitForFunction(() => [...document.querySelectorAll('[aria-label="Shared screens"] button')]
        .some(b => b.textContent.trim() === 'Both' && b.getAttribute('aria-pressed') === 'true'), null, { timeout: 10000 });
    }

    // R1(d): each share decodes at the host, browser 1 and the other sharer.
    const receiversOf = s => [['browser 0', page0], ['browser 1', page1],
      ...sharers.filter(o => o !== s).map(o => [o.name, o.page])];
    const decodedKey = [];
    for (const s of sharers) for (const [receiver, p] of receiversOf(s)) {
      const deadline = Date.now() + 20000;
      let before = null, prev = null, now = {};
      const sound = () => before && now.audio && now.audio.samples > before.audio.samples && now.audio.level > 0;
      const video = () => before && now.video && now.video.frames - before.video.frames >= FRESH_FRAMES;
      do {
        await p.waitForTimeout(250);
        prev = now;
        const mids = shareMids(p, s);
        now = mids ? await shareSlotStats(p, mids) : {};
        if (!before && now.audio && now.video) before = now;
      } while (!(sound() && video() && sharePlaying(prev, now)) && Date.now() < deadline);
      const seen = JSON.stringify({ before, prev, now });
      assert.ok(before, `${receiver} never received ${s.name}'s share: ${seen}`);
      assert.match(now.audio?.mid ?? '', /^s\d+a$/, `${receiver} got ${s.name}'s share sound off a share slot: ${seen}`);
      assert.match(now.video?.mid ?? '', /^s\d+v$/, `${receiver} got ${s.name}'s share video off a share slot: ${seen}`);
      assert.ok(sound(), `${receiver} is not playing ${s.name}'s share sound: ${seen}`);
      assert.ok(sharePlaying(prev, now), `${receiver} has no one unmuted element playing ${s.name}'s share sound: ${seen}`);
      assert.ok(video(), `${receiver} is not decoding ${s.name}'s share video: ${seen}`);
      decodedKey.push(`${receiver}<-${s.name}:${now.audio.decodedKey}`);
      (s.seen ??= new Map()).set(receiver, { sa: now.audio.ssrc, sv: now.video.ssrc });
    }
    console.log(`T-B1: inbound-rtp totalSamplesDecoded key present (receiver<-sharer): ${decodedKey.join(', ')}`);
    console.log('T-B1: both shares, sound and video, decode and play at all 3 of their receivers (host, browser 1, the other sharer)');

    // Closing the source tab is the browser's own stop: Chrome ends the capture tracks
    // (artifacts/2026-10-02-screen-01-19a/close-probe.log), and onended sends share-stop.
    for (const s of sharers) {
      await s.source.close();
      await s.page.waitForFunction(() => window.__shareCapture.ended, null, { timeout: 10000 });
      for (const [receiver, p] of receiversOf(s)) {
        // The SSRCs this receiver got the share on leave its offer, and its page-map stops
        // naming the sharer on a share mid.
        await p.waitForFunction(({ sa, sv }) => (window.__testPCs || []).every(pc => {
          const sdp = pc.remoteDescription?.sdp ?? '';
          return !sdp.includes(`a=ssrc:${sa} `) && !sdp.includes(`a=ssrc:${sv} `);
        }), s.seen.get(receiver), { timeout: 20000 }).catch(() => { throw new Error(`${receiver} still has ${s.name}'s share slot`); });
        const deadline = Date.now() + 10000;
        while (shareMids(p, s) && Date.now() < deadline) await p.waitForTimeout(250);
        assert.equal(shareMids(p, s), null, `${receiver}'s page-map still names ${s.name} on a share mid`);
      }
      assert.equal(s.shareStops, 1, `${s.name} must send exactly one share-stop`);
    }
    for (const p of everyone) await cameraTiles(3)(p);
    console.log('T-B1: closing each source tab ended its capture, sent one share-stop, and cleared the slot at every receiver');

    // R1-amend A1 (latch-pm ~15:2x, latch-1e co-sign 16:52): only Sharer A leaves. Sharer B,
    // its share stopped, stays as phase 7's second survivor in browser 2's place (A2).
    await sharerA.page.locator('#leave').click();
    await epochAbove(page0, epochNow);
    epochNow = await getEpoch(page0);
    for (const p of [page1, sharerB.page]) await epochAt(p, epochNow);
    for (const p of [page0, page1, sharerB.page]) await cameraTiles(2)(p);
    const epochBeforeHostLeaves = epochNow;
    console.log(`PASS: T-B1 (19a): two sharers with sound decoded at every receiver; a browser-side stop cleared each slot; Sharer A left; room at epoch ${epochBeforeHostLeaves}`);
    await printE2eeStats('T-B1');

    // 7. Host departure freezes the room. Browser 0 leaves; the survivors converge by a
    //    removal-only commit on one advanced epoch and keep decoding; a new knock from browser 3
    //    gets "There's no one here to let you in.".
    //    With people in the room the host's Step out asks first; Step out anyway leaves the
    //    room running.
    await page0.locator('#leave').click();
    await page0.getByRole('dialog', { name: 'Step out' }).getByRole('button', { name: 'Step out anyway' }).click();
    await page1.waitForFunction(prev => {
      const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
      return /^\d+$/.test(e) && parseInt(e, 10) > prev;
    }, epochBeforeHostLeaves, { timeout: 20000 });
    const epochPhase7 = await getEpoch(page1);
    await sharerB.page.waitForFunction(target => {
      const e = document.querySelector('[data-security="verified"]')?.getAttribute('data-epoch') ?? '';
      return /^\d+$/.test(e) && parseInt(e, 10) === target;
    }, epochPhase7, { timeout: 20000 });

    for (const p of [page1, sharerB.page]) {
      assert.equal(await p.locator('video:not(.local)').count(), 1);
      const before = await decodedByStream(p);
      const streams = Object.keys(before);
      assert.ok(streams.length > 0, 'survivor has no remote video stream after host departure');
      const deadline = Date.now() + 15000;
      let fresh = [], after = before;
      do {
        await p.waitForTimeout(250);
        after = await decodedByStream(p);
        fresh = streams.filter(ssrc => (after[ssrc] ?? 0) - before[ssrc] >= FRESH_FRAMES);
      } while (fresh.length === 0 && Date.now() < deadline);
      const best = Math.max(...streams.map(ssrc => (after[ssrc] ?? 0) - before[ssrc]));
      assert.equal(fresh.length, 1, `expected survivor to keep decoding after host departure (+${best} frames)`);
    }

    // New knock from browser 3 gets "There's no one here to let you in.":
    const page3Sockets = page3.__wsCounts.length;
    await page3.getByLabel('Password').fill(secretText);
    await page3.getByRole('button', { name: 'Come in' }).click();
    await page3.getByLabel('Your name').fill('Browser 3 Retry');
    await cameraAndMicOn(page3);
    await page3.getByRole('button', { name: 'Knock' }).click();
    await page3.waitForFunction(() => document.body.textContent.includes("There's no one here to let you in."), null, { timeout: 20000 });
    await page3.waitForFunction(() => document.body.textContent.includes('Server said'), null, { timeout: 20000 });
    // R1-amend A4: browser 1, Sharer B and this knock are the caller key's 3 connections.
    const phase7Counts = page3.__wsCounts.slice(page3Sockets);
    console.log(`T-B1 R1(b)/A4: open /ws connections from the one caller key at browser 3's phase 7 knock, browser 3 included: ${JSON.stringify(phase7Counts)}`);
    assert.deepEqual(phase7Counts, [3], "browser 3's phase 7 knock must be connection 3 of the caller key's 4");
    console.log(`PASS: phase 7: host departed, room frozen at epoch ${epochPhase7}, and new knock saw 'There's no one here to let you in.'`);
    await printE2eeStats('phase 7');

    // 8. Storage audit clean on every browser, and S does not appear in any storage area.
    for (let i = 0; i < pages.length; i++) {
      const leftovers = await auditStorage(pages[i]);
      if (leftovers.length) throw new Error(`browser ${i} storage violations: ${leftovers.join(', ')}`);

      const leaked = await pages[i].evaluate(s => {
        const raw = s.replaceAll('-', '');
        for (const [k, v] of Object.entries(localStorage)) {
          if (k.includes(s) || v.includes(s) || k.includes(raw) || v.includes(raw)) return `localStorage:${k}`;
        }
        for (const [k, v] of Object.entries(sessionStorage)) {
          if (k.includes(s) || v.includes(s) || k.includes(raw) || v.includes(raw)) return `sessionStorage:${k}`;
        }
        if (document.cookie.includes(s) || document.cookie.includes(raw)) return 'cookies';
        return null;
      }, secretText);
      if (leaked) throw new Error(`browser ${i} leaked room secret in ${leaked}`);
    }
    console.log('PASS: phase 8: storage audit clean and secret absent from all storage on all browsers');
    await printE2eeStats('phase 8');

    // T-B1 C-sec (latch-1e, widened 16:52): no browser was refused at the door as a full room.
    const refused = wsCloses.filter(c => c.reason === REFUSE_TAKEN);
    console.log(`T-B1 C-sec: /ws closes (browser, code, reason): ${JSON.stringify(wsCloses.map(c => [c.browser, c.code, c.reason]))}`);
    console.log(`T-B1 C-sec: refuseTaken closes, all browsers: ${refused.length}`);
    assert.equal(refused.length, 0, `refused as a full room: ${JSON.stringify(refused)}`);
  } catch (error) {
    b3?.stop();
    // TB1-SHARE-FAIL-1: a sharers-phase failure prints which sharer, receiver and check tripped and the
    // measured counts (b3diag.tb1Failure, closed vocabulary only); any other error prints nothing here.
    const tb1 = b3diag.tb1Failure(error);
    if (tb1) console.log(tb1);
    for (let i = 0; i < pages.length; i++) {
      try {
        console.error(`browser ${i} status and log: not printed (SE3)`);
        console.error(`browser ${i} remote ICE candidates: ${candidateSummary(pages[i].__candidates)}`);
        console.error(`browser ${i} media stats: ${JSON.stringify(await pages[i].evaluate(async () => {
          const reports = [];
          for (const pc of window.__testPCs || []) for (const entry of (await pc.getStats()).values()) {
            if (['candidate-pair', 'inbound-rtp', 'outbound-rtp'].includes(entry.type)) reports.push({
              type: entry.type, state: entry.state, kind: entry.kind, nominated: entry.nominated,
              packetsSent: entry.packetsSent, packetsReceived: entry.packetsReceived,
              framesDecoded: entry.framesDecoded, framesEncoded: entry.framesEncoded,
              requestsSent: entry.requestsSent, responsesReceived: entry.responsesReceived,
            });
          }
          return reports;
        }))}`);
        console.error(`browser ${i} e2ee drop stats: ${JSON.stringify(await pages[i].evaluate(() => (window.__e2eeStats ? window.__e2eeStats() : null)))}`);
      } catch {}
    }
    await b3?.finishOnce('fail', error);
    await pairLog.print(pages, 'failure');
    throw error;
  } finally {
    await Promise.all(sharerBrowsers.map(launch => launch.close()));
    sources?.close();
    await browser.close();
    for (const name of chromeLogs.names()) chromeLogs.report(name);
    chromeLogs.close();
  }
})().catch(error => { console.error(`browser smoke failed (${b3diag.errorName(error)})`); process.exitCode = 1; });
