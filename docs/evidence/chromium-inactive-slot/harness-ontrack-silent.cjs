// Q4: does `ontrack` fire for a receive slot that is `sendonly` from the first
// offer but carries NO media yet?  Decides whether client/app.js:196 can stay the
// decode-transform attach point, or must become a getTransceivers() sweep.
// Also records whether such a slot's track arrives muted, and whether it unmutes
// when media starts -- that decides tile lifecycle.
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ channel:'chrome', headless:true, args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream' ] });
  const page = await browser.newPage();
  await page.goto('file://' + require('path').resolve(__dirname, 'blank.html'));
  const result = await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const t1 = (await navigator.mediaDevices.getUserMedia({video:true})).getVideoTracks()[0];
    const t2 = (await navigator.mediaDevices.getUserMedia({video:true})).getVideoTracks()[0];
    const pc1 = new RTCPeerConnection(), pc2 = new RTCPeerConnection();
    pc1.onicecandidate = e => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = e => e.candidate && pc1.addIceCandidate(e.candidate);

    const events = [];
    pc2.ontrack = e => {
      const mid = e.transceiver.mid;
      events.push({ at: 'ontrack', mid, muted: e.track.muted });
      e.track.onunmute = () => events.push({ at: 'unmute', mid });
      e.track.onmute   = () => events.push({ at: 'mute', mid });
    };

    pc1.addTransceiver(t1, { direction:'sendonly' });            // slot with media
    const silent = pc1.addTransceiver('video', { direction:'sendonly' }); // slot, no media

    await pc1.setLocalDescription(await pc1.createOffer());
    await pc2.setRemoteDescription(pc1.localDescription);
    const afterSRD = { ontrackCount: events.length, events: [...events] };
    // Does the answerer see a transceiver/receiver for the silent slot regardless?
    const transceiverMids = pc2.getTransceivers().map(t => ({ mid: t.mid, dir: t.currentDirection }));
    await pc2.setLocalDescription(await pc2.createAnswer());
    await pc1.setRemoteDescription(pc2.localDescription);
    await wait(2500);
    const beforeMedia = [...events];

    await silent.sender.replaceTrack(t2);   // media starts on the silent slot
    await wait(2500);
    const afterMedia = [...events];
    pc1.close(); pc2.close();
    return { afterSRD, transceiverMids, beforeMedia, afterMedia };
  });
  console.log('RESULT', JSON.stringify(result, null, 1));
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exitCode = 1; });
