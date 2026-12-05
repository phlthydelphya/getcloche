// Does the SEND-side RTCRtpScriptTransform also get bypassed on a transceiver
// negotiated `inactive` and later flipped active?  If the sender transform sees
// 0 frames while outbound-rtp reports packetsSent > 0, media left the machine
// WITHOUT passing through the encrypt step.  That is an E2EE bypass.
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ channel:'chrome', headless:true, args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream' ] });
  const page = await browser.newPage();
  page.on('console', m => console.log('[page]', m.text()));
  await page.goto('file://C:/Users/joshu/latch/docs/evidence/chromium-inactive-slot/repro.html'); // any page; script below is self-contained
  const result = await page.evaluate(async () => {
    const workerSrc = `
      let counts = {};
      onrtctransform = e => {
        const { readable, writable, options } = e.transformer;
        counts[options.label] = counts[options.label] || 0;
        readable.pipeThrough(new TransformStream({
          transform(f, c) { counts[options.label]++; c.enqueue(f); }
        })).pipeTo(writable).catch(err => postMessage({ error: err.message }));
      };
      onmessage = () => postMessage({ counts });
    `;
    const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], {type:'application/javascript'})));
    const poll = () => new Promise(r => { worker.onmessage = ({data}) => r(data.counts); worker.postMessage('poll'); });
    const wait = ms => new Promise(r => setTimeout(r, ms));

    const t1 = (await navigator.mediaDevices.getUserMedia({video:true})).getVideoTracks()[0];
    const t2 = (await navigator.mediaDevices.getUserMedia({video:true})).getVideoTracks()[0];
    const pc1 = new RTCPeerConnection(), pc2 = new RTCPeerConnection();
    pc1.onicecandidate = e => e.candidate && pc2.addIceCandidate(e.candidate);
    pc2.onicecandidate = e => e.candidate && pc1.addIceCandidate(e.candidate);
    pc2.ontrack = () => {};

    const tA = pc1.addTransceiver(t1, { direction:'sendonly' });   // control
    const tB = pc1.addTransceiver(t2, { direction:'inactive' });   // the slot under test
    // Attach SEND-side transforms up front, before any negotiation.
    tA.sender.transform = new RTCRtpScriptTransform(worker, { label:'SEND_ACTIVE' });
    tB.sender.transform = new RTCRtpScriptTransform(worker, { label:'SEND_WAS_INACTIVE' });

    const negotiate = async () => {
      await pc1.setLocalDescription(await pc1.createOffer());
      await pc2.setRemoteDescription(pc1.localDescription);
      await pc2.setLocalDescription(await pc2.createAnswer());
      await pc1.setRemoteDescription(pc2.localDescription);
    };
    const outStats = async () => {
      const o = {};
      for (const [label, s] of [['SEND_ACTIVE', tA.sender], ['SEND_WAS_INACTIVE', tB.sender]])
        (await s.getStats()).forEach(r => { if (r.type === 'outbound-rtp')
          o[label] = { packetsSent: r.packetsSent, framesEncoded: r.framesEncoded }; });
      return o;
    };

    await negotiate();
    await wait(3000);
    const midway = await poll();

    tB.direction = 'sendonly';
    await negotiate();
    await wait(3000);
    const final = await poll(), stats = await outStats();
    pc1.close(); pc2.close();
    return { midway, final, stats };
  });
  console.log('RESULT', JSON.stringify(result, null, 1));
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exitCode = 1; });
