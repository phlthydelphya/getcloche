// Isolated repro: does an RTCRtpScriptTransform decode-side transform receive frames
// when its transceiver is pre-declared `inactive` and later flipped active via
// renegotiation (meet-signal's fixed-slot pattern), vs. one active from turn one?
// No JVB, no meet-signal, no MLS — pure Chromium + two loopback RTCPeerConnections.
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  ] });
  const page = await browser.newPage();
  page.on('console', m => console.log('[page]', m.text()));
  await page.goto('file://' + require('path').resolve(__dirname, 'blank.html'));
  const result = await page.evaluate(async () => {
    const workerCode = `
      let counts = { A: 0, B: 0 };
      onrtctransform = (event) => {
        const { readable, writable, options } = event.transformer;
        const label = options.label;
        readable.pipeThrough(new TransformStream({
          transform(frame, controller) { counts[label]++; controller.enqueue(frame); }
        })).pipeTo(writable).catch(e => postMessage({ error: e.message }));
      };
      onmessage = () => postMessage({ counts });
    `;
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
    const worker = new Worker(workerUrl);
    const getCounts = () => new Promise(resolve => {
      worker.onmessage = ({ data }) => resolve(data.counts);
      worker.postMessage('poll');
    });

    const streamA = await navigator.mediaDevices.getUserMedia({ video: true });
    const streamB = await navigator.mediaDevices.getUserMedia({ video: true });
    const trackA = streamA.getVideoTracks()[0];
    const trackB = streamB.getVideoTracks()[0];

    const pc1 = new RTCPeerConnection();
    const pc2 = new RTCPeerConnection();
    pc1.onicecandidate = e => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = e => e.candidate && pc1.addIceCandidate(e.candidate);

    let resolveA, resolveB;
    const gotA = new Promise(r => resolveA = r);
    const gotB = new Promise(r => resolveB = r);
    let seenTransceivers = 0;
    let receiverB = null;
    pc2.ontrack = event => {
      seenTransceivers++;
      const label = seenTransceivers === 1 ? 'A' : 'B';
      event.receiver.transform = new RTCRtpScriptTransform(worker, { label });
      if (label === 'B') receiverB = event.receiver;
      (label === 'A' ? resolveA : resolveB)();
    };

    // A: active from the very first negotiation.
    const senderA = pc1.addTransceiver(trackA, { direction: 'sendonly' });
    // B: pre-declared inactive, matching meet-signal's fixed-slot pattern.
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 240 });
    const ctx = canvas.getContext('2d');
    setInterval(() => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 320, 240); }, 100);
    const placeholder = canvas.captureStream(15).getVideoTracks()[0];
    const transB = pc1.addTransceiver(placeholder, { direction: 'sendonly' });

    const negotiate = () => new Promise(async (resolve) => {
      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      resolve();
    });

    await negotiate();
    await gotA;
    await new Promise(r => setTimeout(r, 2000));
    const midway = await getCounts();

    // Flip B active and renegotiate — the exact transition meet-signal performs on join.
    await transB.sender.replaceTrack(trackB);
    await gotB;
    await new Promise(r => setTimeout(r, 2000));
    const final = await getCounts();

    // Test the proposed workaround (Option 1): does explicitly recreating the
    // transform on B's already-live receiver, a second time, unstick delivery?
    // (B's transform above was already fresh — created on B's only ontrack,
    // which fires post-activation — so this isolates "does a second, later
    // RTCRtpScriptTransform construction on the same receiver help" specifically.)
    receiverB.transform = new RTCRtpScriptTransform(worker, { label: 'B' });
    await new Promise(r => setTimeout(r, 2000));
    const afterReattach = await getCounts();

    pc1.close(); pc2.close();
    return { midway, final, afterReattach };
  });
  console.log('RESULT', JSON.stringify(result));
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exitCode = 1; });
