import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import clocheMark from '@latch/cloche-ds/marks/cloche.svg?raw';
import leaveMark from '@latch/cloche-ds/marks/leave.svg?raw';
import { Mark } from '../ds/Mark';
import { Em, InfoShell } from './info/InfoShell';

/** Truth in transparency: what happens when a room opens, what is left when it ends, what is
    logged (nothing), what the browser keeps and
    what Cloche never keeps. Every line is checked against the code and the beta's deployment
    (deploy/caddy/Caddyfile, deploy/docker-compose.beta.yml, jvb/logging.properties,
    client/src/prefs.ts, scripts/check-privacy.cjs). Change the copy when they change. */

const OPENS = [
  {
    title: 'You make the room',
    body: 'Your browser makes the room’s password itself. It travels in the link after the #, the part of a web address browsers never send to a server. Our server only hands out a random room address and a host pass, which your tab keeps in memory and never writes down. If you ask to copy your host link, the pass rides in it after the #, and only you decide where it goes.',
  },
  {
    title: 'People knock',
    body: 'A guest asks to come in with proof that they hold the password. The host’s browser checks that proof, not our server, and the host decides who comes in. A guest’s name travels encrypted, so the server passes on a sealed note it cannot read.',
  },
  {
    title: 'The keys are made in the room',
    body: 'Everyone in the room shares a set of keys made with MLS, the open standard for group encryption, using a key exchange built to resist future quantum computers. When anyone joins or leaves, the keys change.',
  },
  {
    title: 'Everything is sealed before it leaves you',
    body: 'Your camera and mic are encrypted in your browser, frame by frame, before anything goes out. Chat goes the same way. If a key is missing, the frame is dropped rather than sent in the clear.',
  },
];

const ENDS = [
  'When the last person leaves, the server deletes the room from memory straight away, and the video bridge throws away its side of the call.',
  'When the host ends the meeting for everyone, every connection is closed and the room goes the same way.',
  'A room nobody ever joins is forgotten after 10 minutes.',
  'If the host drops, the room waits 45 seconds for them to come back. After that, the people inside can carry on, but no one new can be let in.',
  'The keys only ever lived in the browsers in the room. Close the tab and they are gone. There is no copy anywhere to hand over.',
];

const LOGS = [
  { title: 'No analytics, no trackers, no crash reporters.', body: 'The site loads nothing from anyone else: no outside scripts, fonts or content networks.' },
  { title: 'No logs of you.', body: 'The front door that handles secure connections throws every log line away. The server’s and the bridge’s output is switched off, and the bridge can’t write memory dumps to disk if it crashes.' },
  { title: 'No outside relays.', body: 'Your browser connects only to our server and our video bridge, with no third-party connection helpers in between.' },
  { title: 'Checked, not just promised.', body: 'An automated check runs against our code and fails if a log line could carry anything that identifies you, or if anything but your preferences touches your browser’s storage.' },
  { title: 'No database.', body: 'The server has nowhere to put your rooms even if it wanted to. Restart it and every room is gone.' },
];

/** The public source (AGPL-3.0) and the security contact, as in security.txt and SECURITY.md. */
export const SOURCE_URL = 'https://github.com/phlthydelphya/getcloche';
export const SECURITY_CONTACT = 'phlthyphresh@getcloche.app';

const LIMITS = [
  'Anyone in the room can point a phone at their screen. Invite people you trust.',
  'The link and the password are the key to the room. Send them separately, and to the right people.',
  'Your browser runs the code our server sends it. If someone took over our server, they could send a version that leaks keys, so today you are trusting us not to. Letting you check the code you’re sent is on our list, not built yet.',
  'No outside security firm has audited Cloche yet. Its code is public, so anyone can read it, and so far it has been reviewed with AI review tools.',
  'Our machine runs in a cloud data centre. Like any host or internet provider, they can see that connections arrive, though not what’s inside them.',
  'Cloche is in beta. It is new software, and new software has bugs. When we find one that touches your privacy, we’ll fix it and say so.',
];

/** What leaves the table when the room closes: where each record starts on the stage (x, y, z in
    px) and how far it turns (r, degrees) as it drifts off. */
const RECORDS = [
  { name: 'Chat history', x: -470, y: -220, z: 260, r: -6 },
  { name: 'Room names', x: 430, y: -250, z: 120, r: 5 },
  { name: 'Passwords and keys', x: -560, y: 40, z: 40, r: 4 },
  { name: 'Call history', x: 530, y: 60, z: 200, r: -5 },
  { name: 'Who met whom', x: -390, y: 250, z: -60, r: -3 },
  { name: 'Internet address logs', x: 410, y: 270, z: -120, r: 6 },
  { name: 'Contact lists', x: -130, y: -330, z: -200, r: 3 },
  { name: 'Crash reports', x: 170, y: 340, z: 80, r: -4 },
];

const vars = (v: Record<string, number>) => v as CSSProperties;
const out = (i: number, n: number, last = 'right') => (i < n - 1 ? 'hop' : last);
/** Each card's own curve: how far round its sway goes, and which way. */
const sway = (i: number) => (i % 2 ? -1 : 1) * (2 + (i % 3) * 0.35);

const NEVER = [
  'Recordings', 'Transcripts', 'Chat history', 'Names', 'Room names', 'Passwords and keys', 'Call history',
  'Who met whom', 'Internet address logs', 'Contact lists', 'Analytics or ad profiles', 'Crash reports',
];

export function Transparency() {
  return (
    <InfoShell character="flow">
      <section className="ln-section info-hero" data-hero>
        <div className="info-hero-copy">
          <p className="ln-eyebrow">Truth in transparency</p>
          <h1 className="ln-title info-title">We keep one thing: <Em>your trust.</Em></h1>
          <p className="ln-lede">This page says plainly what happens to a Cloche room from the moment it opens to the moment it’s gone: what we write down (nothing), and what we never keep.</p>
        </div>
        <div className="info-hero-art"><div className="info-badge info-float" data-guide-start><Mark svg={clocheMark} /></div></div>
      </section>

      <section className="ln-section" aria-labelledby="t-opens">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">When a room opens</p>
          <h2 className="ln-h2" id="t-opens">Sealed <Em>before it leaves you.</Em></h2>
        </div>
        <ol className="info-cards info-steps">
          {OPENS.map((step, i) => (
            <li key={step.title} className="info-card info-fx-float" data-stop="box" data-out={i < OPENS.length - 1 ? 'bottom' : 'right'} data-chapter={i === 0 ? 'When a room opens' : undefined} data-fx style={vars({ '--k': sway(i), '--spd': 1 + (i % 2) * 0.3 })}>
              <h3 className="info-card-title"><span className="info-step-number" aria-hidden="true">{i + 1}</span> {step.title}</h3>
              <p className="info-card-body">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="ln-section info-split" aria-labelledby="t-ends">
        <div className="info-intro info-split-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">When it’s over</p>
          <h2 className="ln-h2" id="t-ends">Gone means <Em>gone.</Em></h2>
        </div>
        <ul className="info-list info-split-list">
          {ENDS.map((line, i) => <li key={line} className="info-fx-ripple" data-fx style={vars({ '--k': sway(i) })}><Mark svg={leaveMark} />{line}</li>)}
        </ul>
      </section>

      <section className="ln-thread" data-stop="thread" data-chapter="When the room closes" aria-label="Nothing is left to hand over">
        <div className="ln-vt-stage info-clear-stage" data-vt-stage data-fly="4000">
          <div className="ln-vt-layer ln-vt-far" aria-hidden="true">
            <svg width="3600" height="2200" viewBox="0 0 3600 2200">
              <defs>
                <pattern id="info-ledger" width="3600" height="48" patternUnits="userSpaceOnUse">
                  <path d="M 0 47 H 3600" stroke="var(--cl-chocolate)" strokeOpacity="0.22" strokeWidth="2" />
                </pattern>
              </defs>
              <rect width="3600" height="2200" fill="url(#info-ledger)" />
            </svg>
          </div>
          <div className="ln-vt-layer ln-vt-mid" aria-hidden="true">
            <svg width="1800" height="1000" viewBox="0 0 1800 1000" fill="none" strokeLinecap="round">
              {[260, 380, 520, 680].map((r, i) => <path key={r} d={`M ${900 - r} 760 A ${r} ${r} 0 0 1 ${900 + r} 760`} stroke="var(--cl-chocolate)" strokeOpacity={0.4 - i * 0.08} strokeWidth="3" />)}
              <path d="M 0 760 H 1800" stroke="var(--cl-paprika)" strokeOpacity="0.35" strokeWidth="2" />
            </svg>
          </div>
          {RECORDS.map(rec => (
            <div key={rec.name} className="info-record" aria-hidden="true" style={vars({ '--x': rec.x, '--y': rec.y, '--z': rec.z, '--r': rec.r })}><s>{rec.name}</s></div>
          ))}
          <div className="ln-vt-layer ln-vt-subject">
            <svg role="img" aria-label="The Cloche cover over a cleared table" width="420" height="300" viewBox="0 0 420 300" fill="none" strokeLinecap="round">
              <path d="M 60 250 A 150 150 0 0 1 360 250" stroke="var(--cl-chocolate)" strokeWidth="3" />
              <path d="M 24 250 H 396" stroke="var(--cl-paprika)" strokeWidth="3" />
              <path d="M 210 82 A 8 8 0 1 1 210 98 A 8 8 0 1 1 210 82" fill="var(--cl-chocolate)" stroke="var(--cl-chocolate)" strokeWidth="3" />
            </svg>
          </div>
          <div className="ln-vt-words">
            <div className="ln-vt-a">
              <p className="ln-eyebrow info-clear-eyebrow">When the room closes</p>
              <h2 className="ln-vt-title info-clear-title">Everything at<br />the table goes.</h2>
            </div>
            <div className="ln-vt-b">
              <h2 className="ln-vt-sub info-clear-title">Nothing left <span className="info-clear-accent">to hand over.</span></h2>
              <p className="ln-vt-body info-clear-body">No history, no logs, no copies. All that stays is a table you can set again.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="ln-section" aria-labelledby="t-logs">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Data, telemetry and logs</p>
          <h2 className="ln-h2" id="t-logs">Nothing written <Em>down.</Em></h2>
        </div>
        <ul className="info-cards info-logs">
          {LOGS.map((log, i) => (
            <li key={log.title} className="info-card info-fx-wave" data-stop="box" data-out={out(i, LOGS.length)} data-lane="near" data-chapter={i === 0 ? 'Nothing written down' : undefined} data-fx style={vars({ '--k': sway(i), '--spd': 0.8 + (i % 3) * 0.3 })}>
              <h3 className="info-card-title">{log.title}</h3>
              <p className="info-card-body">{log.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="ln-section" aria-labelledby="t-device">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">On your device</p>
          <h2 className="ln-h2" id="t-device">Five settings, <Em>and that’s all.</Em></h2>
        </div>
        <div className="info-text">
          <p className="ln-body info-wide">Your browser remembers five things for next time: light or dark, your volume, and which camera, microphone and speaker you picked. They stay on your device. Nothing about rooms, people or calls is stored there.</p>
          <p className="ln-body info-wide">The app also keeps a copy of its own files so it opens quickly and works offline. That copy is the app itself, never anything from your calls.</p>
        </div>
      </section>

      <section className="ln-section" aria-labelledby="t-never">
        <div className="info-never-card info-fx-iris" data-stop="box" data-out="right" data-chapter="Never kept" data-fx>
          <div className="info-intro">
            <p className="ln-eyebrow ln-eyebrow--dark">What we promise never to keep</p>
            <h2 className="ln-h2" id="t-never">Never kept. <span className="ln-accent-dark">Except your trust.</span></h2>
          </div>
          <ul className="info-never">
            {NEVER.map((item, i) => <li key={item} className="info-fx-bubble" data-fx style={vars({ '--k': sway(i), '--spd': 0.6 + (i % 4) * 0.3 })}><s>{item}</s></li>)}
            <li className="info-never-kept">Your trust</li>
          </ul>
        </div>
      </section>

      <section className="ln-section" aria-labelledby="t-limits">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">The honest limits</p>
          <h2 className="ln-h2" id="t-limits">What we <Em>can’t</Em> promise.</h2>
        </div>
        <ul className="info-cards info-limits">
          {LIMITS.map((line, i) => (
            <li key={line} className="info-limit info-fx-sway" data-stop="box" data-out={out(i, LIMITS.length)} data-lane="near" data-chapter={i === 0 ? 'The honest limits' : undefined} data-fx style={vars({ '--k': sway(i) })}>{line}</li>
          ))}
        </ul>
        <p className="ln-body info-more">Want the machinery? <Link to="/how-it-works" className="info-link">See how it works</Link>, or <a href={SOURCE_URL} className="info-link">read the code</a>.</p>
        <p className="ln-body info-more">Found a security problem? Write to <a href={`mailto:${SECURITY_CONTACT}`} className="info-link">{SECURITY_CONTACT}</a>.</p>
      </section>
    </InfoShell>
  );
}
