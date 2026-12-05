import { useState, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import privacyMark from '@latch/cloche-ds/marks/privacy.svg?raw';
import keyReadyMark from '@latch/cloche-ds/marks/key-ready.svg?raw';
import { createRoom, openPassNotice, PassRequiredError } from '../routes/createRoom';
import { Mark } from '../ds/Mark';
import { Em, InfoShell } from './info/InfoShell';
import { SHIPPING } from './info/shipping';

/** How it works: the machinery, for the curious and for anyone thinking of backing Cloche. The
    first half is the architecture; the second is the case for it. Every claim is checked against
    the code (mls-wasm/src/lib.rs CIPHERSUITE, client/crypto-worker.js, meet-signal, jvb/,
    deploy/). No figures that aren't ours to state: no market sizes, no user counts. */

const PARTS = [
  {
    name: 'Your browser',
    role: 'Holds the keys',
    body: 'Makes the room’s password, runs the group encryption, and seals every video and audio frame before it leaves. Nothing to install.',
  },
  {
    name: 'The room server',
    role: 'Opens the door',
    body: 'Keeps each room in memory, passes sealed messages between the people in it, and enforces the host’s decisions. It has no database and can’t read what it carries.',
  },
  {
    name: 'The video bridge',
    role: 'Carries the call',
    body: 'Receives each person’s sealed stream once and forwards it to everyone else, so a call scales without everyone sending to everyone. It forwards what it can’t open.',
  },
];

const STACK = [
  { term: 'Group keys', detail: 'MLS (RFC 9420), the IETF’s standard for group encryption, through OpenMLS compiled to WebAssembly and run in the browser. The key exchange is hybrid: ML-KEM-768, the post-quantum standard, together with X25519 (the X-Wing combiner, still an IETF draft). Signatures are classical Ed25519.' },
  { term: 'Fresh keys on every change', detail: 'Each join or leave starts a new key epoch. Someone who leaves can’t read what comes after, and someone who joins can’t read what came before.' },
  { term: 'Media encryption', detail: 'Each frame is sealed with AES-GCM under a key derived from the room’s current epoch, using WebRTC encoded transforms. A frame with no key is dropped. There is no unencrypted fallback.' },
  { term: 'Admission', detail: 'Guests prove they hold the room password to the host’s browser. The server relays the knock and can’t let anyone in by itself.' },
  { term: 'Signalling', detail: 'A Go service: rooms in memory, an MLS delivery service that orders the group’s changes, and the host’s controls. No database, and no logs kept.' },
  { term: 'Media routing', detail: 'Jitsi Videobridge, the open-source selective forwarding unit, with its logging switched off. Screen shares ride on each person’s existing connection.' },
  { term: 'Room size', detail: 'Up to 60 people. Tested at 60 three runs in a row on a server like the beta’s (8 ARM cores), with test browsers on cloud machines. A real 60-person call hasn’t happened yet.' },
  { term: 'Reviews so far', detail: 'Code reviews with AI review tools from several vendors. No outside security firm has audited Cloche yet. The code is public, under the AGPL, for anyone to check.' },
  { term: 'The app', detail: 'React and TypeScript, installable as an app on phones and computers, with no trackers and nothing loaded from anyone else.' },
];

const CASE = [
  {
    title: 'Private by architecture, not by policy',
    body: 'Most services promise not to look. Cloche is built so our machines never hold the keys: they stay in the browsers in the room, and there is no database to fill. There is nothing stored for a breach to leak or a court order to hand over.',
  },
  {
    title: 'Nothing stored, so little to defend',
    body: 'No recordings, no message history, no user accounts. Less data held means less to secure, less to disclose and less to lose.',
  },
  {
    title: 'Ready for the quantum years',
    body: 'Conversations recorded off the wire today could be decrypted by the computers of tomorrow. Cloche’s key exchange already uses the post-quantum standard.',
  },
  {
    title: 'Lean to run',
    body: 'No database and no data pipeline. The whole public beta runs on a single small ARM cloud server.',
  },
  {
    title: 'Built on open standards',
    body: 'MLS, WebRTC and an open-source bridge. No proprietary crypto to trust on faith, and no lock-in for us or our customers.',
  },
  {
    title: 'Room for teams',
    body: 'One deployment can serve several organisations, each at its own address under its own name, with a work tier alongside the personal one.',
  },
];

/** The machines one frame passes through on the way to someone else in the room, nearest first. */
const GATES = ['Your browser seals it', 'The room server can’t open it', 'The video bridge can’t open it', 'Their browser opens it'];

const vars = (v: Record<string, number>) => v as CSSProperties;
const out = (i: number, n: number) => (i < n - 1 ? 'hop' : 'right');

export function HowItWorks() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // The same start as the landing's Pull up a chair: make the room, then go to Getting ready.
  async function open() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const made = await createRoom();
      navigate(`/${made.roomId}#${made.secretText}`);
    } catch (err) {
      if (err instanceof PassRequiredError) return openPassNotice();
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <InfoShell character="machine">
      <section className="ln-section info-hero" data-hero>
        <div className="info-hero-copy">
          <p className="ln-eyebrow">How it works</p>
          <h1 className="ln-title info-title">Private by design, <Em>not by promise.</Em></h1>
          <p className="ln-lede">Cloche is video calling where the keys live only with the people in the room. Here is the machinery, and why we think it matters.</p>
        </div>
        <div className="info-hero-art"><div className="info-badge info-dial" data-guide-start><Mark svg={privacyMark} /></div></div>
      </section>

      <section className="ln-section" aria-labelledby="h-parts">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Three parts</p>
          <h2 className="ln-h2" id="h-parts">The keys stay <Em>with you.</Em></h2>
          <p className="ln-body">A call passes through two of our machines. Neither can open it.</p>
        </div>
        <div className="info-machine">
          {/* The belt between the three parts: the sealed frames move along it in even steps. */}
          <svg className="info-wire" aria-hidden="true" width="100%" height="56" viewBox="0 0 1000 56" preserveAspectRatio="none" fill="none" strokeLinecap="round">
            <path className="info-wire-rail" d="M 166 28 H 834" vectorEffect="non-scaling-stroke" />
            <path className="info-wire-frames" d="M 166 28 H 834" vectorEffect="non-scaling-stroke" />
          </svg>
          <ol className="info-cards info-parts">
            {PARTS.map((part, i) => (
              <li key={part.name} className="info-part">
                <span className="info-part-step" aria-hidden="true">{i + 1}</span>
                <div className="info-card info-fx-piston" data-stop="box" data-out={out(i, PARTS.length)} data-chapter={i === 0 ? 'The keys stay with you' : undefined} data-fx style={vars({ '--spd': 1 + i * 0.4 })}>
                  <p className="info-role">{part.role}</p>
                  <h3 className="info-card-title">{part.name}</h3>
                  <p className="info-card-body">{part.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="ln-thread" data-stop="thread" data-chapter="Follow one frame" aria-label="Follow one frame through the machines">
        <div className="ln-vt-stage info-frame-stage" data-vt-stage data-fly="3400" data-pmin="820" data-pmax="1500" data-pstatic="1000">
          {GATES.map((gate, i) => (
            <div key={gate} className="info-gate" data-last={i === GATES.length - 1 || undefined} style={vars({ '--z': -400 - 900 * i })}>
              <span className="info-gate-label">{gate}</span>
            </div>
          ))}
          <div className="info-frame" role="img" aria-label="One sealed video frame">
            <svg width="84" height="84" viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeWidth="1.6" aria-hidden="true">
              <path d="M 21 12 A 9 9 0 1 1 3 12 A 9 9 0 1 1 21 12" stroke="var(--cl-night-chocolate)" />
              <path d="M 3 12 H 21" stroke="var(--cl-whipped-cream)" />
            </svg>
          </div>
          <div className="ln-vt-words">
            <div className="ln-vt-a">
              <p className="ln-eyebrow ln-eyebrow--dark">Follow one frame</p>
              <h2 className="ln-vt-title">One frame,<br />three machines.</h2>
            </div>
            <div className="ln-vt-b">
              <h2 className="ln-vt-sub">Opened only <span className="ln-accent-dark">in the room.</span></h2>
              <p className="ln-vt-body">Your browser seals it. Our server and bridge pass it along without a key. It opens again only on a screen in your room.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="ln-section info-split" aria-labelledby="h-stack">
        <div className="info-intro info-split-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Under the hood</p>
          <h2 className="ln-h2" id="h-stack">The <Em>technical</Em> detail.</h2>
          <p className="ln-body">For the engineers and the auditors.</p>
        </div>
        <dl className="info-stack" data-stop="box" data-out="right" data-chapter="Under the hood">
          {STACK.map((item, i) => (
            <div key={item.term} className="info-stack-row info-fx-drawer" data-fx style={vars({ '--dir': i % 2 ? -1 : 1 })}>
              <dt>{item.term}</dt>
              <dd>{item.detail}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="ln-section" aria-labelledby="h-case">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Why it matters</p>
          <h2 className="ln-h2" id="h-case">The case <Em>for Cloche.</Em></h2>
          <p className="ln-body info-wide">Conversations moved online and took their privacy with them. Cloche gives them back a room with a door that shuts.</p>
        </div>
        <ul className="info-cards info-case">
          {CASE.map((item, i) => (
            <li key={item.title} className={`info-card info-fx-shuttle${i === 0 ? ' info-card--dark' : ''}`} data-stop="box" data-out={out(i, CASE.length)} data-lane="near" data-chapter={i === 0 ? 'The case for Cloche' : undefined} data-fx style={vars({ '--dir': i % 2 ? 1 : -1 })}>
              <h3 className="info-card-title">{item.title}</h3>
              <p className="info-card-body">{item.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="ln-section info-split" aria-labelledby="h-ships">
        <div className="info-intro info-split-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Where it stands</p>
          <h2 className="ln-h2" id="h-ships">In beta, <Em>and working.</Em></h2>
          <p className="ln-body">Cloche is in early beta. The full call is already built, and all of it is encrypted end to end.</p>
        </div>
        <ul className="info-ticks">
          {SHIPPING.map(item => <li key={item}><Mark svg={keyReadyMark} />{item}</li>)}
        </ul>
      </section>

      <section className="ln-section" aria-labelledby="h-try">
        <div className="ln-band ln-fx-dolly" data-stop="box" data-out="left" data-chapter="Try a room" data-fx>
          <div className="ln-band-words">
            <h2 className="ln-band-title" id="h-try">The best demo <span className="ln-accent-dark">is a room.</span></h2>
            <p className="ln-band-sub">Open one, send the link to a friend, and see for yourself. Then read <Link to="/transparency" className="info-band-link">exactly what we keep</Link>: nothing but your trust.</p>
          </div>
          <div className="ln-band-act">
            <button type="button" className="ln-cta" aria-busy={busy || undefined} onClick={() => void open()}>{busy ? 'Settling in…' : 'Pull up a chair'}</button>
            {failed ? <p role="alert" className="info-band-failed">We couldn’t open a room. Try again.</p> : null}
            <Link to="/look-inside" className="info-band-link">Or look inside one first</Link>
          </div>
        </div>
      </section>
    </InfoShell>
  );
}
