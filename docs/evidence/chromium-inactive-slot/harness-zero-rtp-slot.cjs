// (c) Q2: does a `sendonly` slot that carries an SSRC but ZERO RTP keep its
// encoded-transform pipeline wired, or does Chromium treat it like `inactive`?
// Three slots, one negotiation, no direction flips ever:
//   A: sendonly + real track from turn one           (control, known good)
//   B: sendonly + NO track, media started later via replaceTrack, no renegotiation
//   C: sendonly + black placeholder, swapped to real track later  (known good, 2nd control)
// Transforms are attached by sweeping getTransceivers() after setRemoteDescription,
// not via ontrack -- production cannot rely on ontrack for a slot that is silent.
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
      let counts = { A: 0, B: 0, C: 0 };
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

    const real = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks()[0];
    const real2 = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks()[0];
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 240 });
    const ctx = canvas.getContext('2d');
    setInterval(() => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 320, 240); }, 66);
    const placeholder = canvas.captureStream(15).getVideoTracks()[0];

    const pc1 = new RTCPeerConnection();
    const pc2 = new RTCPeerConnection();
    pc1.onicecandidate = e => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = e => e.candidate && pc1.addIceCandidate(e.candidate);

    const transA = pc1.addTransceiver(real,        { direction: 'sendonly' });
    const transB = pc1.addTransceiver('video',     { direction: 'sendonly' }); // no track, zero RTP
    const transC = pc1.addTransceiver(placeholder, { direction: 'sendonly' });

    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await pc2.setRemoteDescription(offer);
    // Sweep every transceiver and wire a transform, silent slots included.
    const labels = ['A', 'B', 'C'];
    pc2.getTransceivers().forEach((t, i) => {
      t.receiver.transform = new RTCRtpScriptTransform(worker, { label: labels[i] });
    });
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await pc1.setRemoteDescription(answer);

    const sdpDirections = offer.sdp.split('m=').slice(1)
      .map(s => (s.match(/a=(sendonly|recvonly|sendrecv|inactive)/) || [])[1]);
    const ssrcCount = (offer.sdp.match(/a=ssrc:/g) || []).length;

    await new Promise(r => setTimeout(r, 3000));
    const midway = await getCounts();

    // Start media on the silent slot. No renegotiation, no direction change.
    await transB.sender.replaceTrack(real2);
    await new Promise(r => setTimeout(r, 3000));
    const afterStart = await getCounts();

    pc1.close(); pc2.close();
    return { sdpDirections, ssrcCount, midway, afterStart };
  });
  console.log('RESULT', JSON.stringify(result));
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exitCode = 1; });
