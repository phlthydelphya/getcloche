import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { createRoom, openPassNotice, PassRequiredError } from '../routes/createRoom';
import { useTheme } from '../theme';
import { useTier } from '../tier/TierProvider';
import { Wordmark } from '../ds/Wordmark';
import { startJourney } from './landingJourney';
import { JourneyGuide } from './JourneyGuide';
import './landing.css';

/** The front page in Cloche Lines (the "Landing" board, Cloche beta Lines mockups, 2026-12-03):
    the hero with its drawn table, the three promises, the world falling away, how it works, a
    picture of a calm room, the uses and a closing band, followed the whole way by one guide line
    (landingJourney.ts). The campaign line (Keep your friends cloche) is the page's only pun.
    Constant words and drawings only: no photographs. */

/** The marks: one ring on a 24 grid and one accent stroke, round ends (Cloche Lines, Marks). */
const RING = 'M 21 12 A 9 9 0 1 1 3 12 A 9 9 0 1 1 21 12';
const GAP_LEFT = 'M 5.11 6.21 A 9 9 0 1 1 5.11 17.79';
const GAP_RIGHT = 'M 18.89 17.79 A 9 9 0 1 1 18.89 6.21';
const MARKS = {
  cloche: { ring: 'M 3 18 A 9 9 0 0 1 21 18', accent: 'M 1.5 18 H 22.5', fill: 'M 10.5 6.2 A 1.5 1.5 0 1 0 13.5 6.2 A 1.5 1.5 0 1 0 10.5 6.2 Z' },
  privacy: { ring: RING, accent: 'M 3 12 H 21' },
  hospitality: { ring: 'M 3 17 H 21', accent: 'M 4.31 10.26 A 9 9 0 0 1 21 17' },
  presence: { ring: RING, accent: 'M 12 3 V 12' },
  letIn: { ring: GAP_LEFT, accent: 'M 1 12 H 12' },
  leave: { ring: GAP_RIGHT, accent: 'M 12 12 H 23' },
  speaking: { ring: 'M 17 12 A 7 7 0 1 1 3 12 A 7 7 0 1 1 17 12', accent: 'M 19.01 5.69 A 11 11 0 0 1 19.01 18.31' },
  camera: { ring: RING, fill: 'M 9 12 A 3 3 0 1 0 15 12 A 3 3 0 1 0 9 12 Z' },
  more: { ring: RING, accent: 'M 8 12 H 16', dots: true },
  moon: { ring: 'M 15.5 3.6 A 9 9 0 1 0 20.4 15.5 A 7 7 0 0 1 15.5 3.6 Z' },
  sun: { ring: 'M 16 12 A 4 4 0 1 1 8 12 A 4 4 0 1 1 16 12', accent: 'M 12 2.5 V 4.5 M 12 19.5 V 21.5 M 2.5 12 H 4.5 M 19.5 12 H 21.5 M 5.3 5.3 L 6.7 6.7 M 17.3 17.3 L 18.7 18.7 M 5.3 18.7 L 6.7 17.3 M 17.3 6.7 L 18.7 5.3' },
} as const;
type MarkName = keyof typeof MARKS;
type MarkShape = { ring: string; accent?: string; fill?: string; dots?: boolean };

function Mark({ name, size = 24, weight = 2, className }: { name: MarkName; size?: number; weight?: number; className?: string }) {
  const m: MarkShape = MARKS[name];
  return (
    <svg className={className ? `ln-mark ${className}` : 'ln-mark'} aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" strokeWidth={weight} strokeLinecap="round" strokeLinejoin="round">
      <path className="ln-mark-ring" d={m.ring} />
      {m.accent ? <path className="ln-mark-accent" d={m.accent} strokeDasharray={m.dots ? '0 4' : undefined} /> : null}
      {m.fill ? <path className="ln-mark-fill" d={m.fill} /> : null}
    </svg>
  );
}

/** Custom properties for an inline style (the line drawing's lengths, a card's speed). */
const vars = (o: Record<string, string | number>) => o as CSSProperties;


/** Every card the line passes round leaves by hopping to the next, except the last of a row. */
const out = (i: number, n: number) => (i === n - 1 ? 'right' : 'hop');

const PROMISES = [
  { title: 'The host lets each person in.', sub: 'You set the table.', mark: 'hospitality', tone: 'tangerine', spd: 0.55 },
  { title: 'Encrypted, and nobody outside the room can listen.', sub: 'What’s said at the table stays there.', mark: 'privacy', tone: 'chocolate', spd: 1 },
  { title: 'When everyone steps out, the room is gone.', sub: 'The table’s cleared when you go.', mark: 'presence', tone: 'limoncello', spd: 1.5 },
] as const;
const WORK_PROMISE = { title: 'Rooms run on your organisation’s own address.', sub: 'Cloche at work.', mark: 'letIn', tone: 'pistachio', spd: 1.2 } as const;

const STEPS = [
  { mark: 'cloche', title: 'Pull up a chair', sub: 'Your room is ready in seconds.', spd: 1 },
  { mark: 'letIn', title: 'Bring your people in', sub: 'They knock. You let each one in.', spd: 1.25 },
  { mark: 'leave', title: 'Talk, then clear the table', sub: 'When everyone steps out, the room is gone.', spd: 1.5 },
] as const;
const CALM = [
  { mark: 'privacy', text: 'Distraction-free by design' },
  { mark: 'letIn', text: 'Works on the web, no install needed' },
  { mark: 'presence', text: 'Rooms disappear automatically' },
  { mark: 'cloche', text: 'Up to 60 people in a room' },
] as const;
/** Under the hood: the door for the technically curious, high on the page. Plain titles; the
    standards' names stay in the small print. Every line is checked against How it works and
    Transparency, which say the same in full. */
const UNDER = [
  { mark: 'privacy', title: 'Keys made in your browser', sub: 'MLS (RFC 9420), the open standard for group encryption, runs on your device through OpenMLS in WebAssembly.' },
  { mark: 'presence', title: 'Built for the quantum years', sub: 'A hybrid key exchange, ML-KEM-768 with X25519, so a call recorded today stays sealed. Signatures are still classical.' },
  { mark: 'leave', title: 'Nothing to hand over', sub: 'No database and no logs of you. When the last person leaves, the room is deleted from memory.' },
] as const;
const USES = [
  { mark: 'presence', title: 'Friends & family', sub: 'The faces you miss, and nobody else listening.', spd: 1.5, rot: -8 },
  { mark: 'speaking', title: 'Creative teams', sub: 'Encrypted in your browser, frame by frame.', spd: 0.6, rot: 5 },
  { mark: 'letIn', title: 'Community groups', sub: 'One link to join. Nothing to install.', spd: 1.2, rot: -4 },
  { mark: 'privacy', title: 'Personal conversations', sub: 'Health, money, family, kept between you.', spd: 0.45, rot: 9 },
] as const;
const PEOPLE = [
  { i: 'Y', tone: 'tangerine', name: 'You', role: 'Host' },
  { i: 'M', tone: 'pistachio', name: 'Maya', role: 'In room' },
  { i: 'J', tone: 'limoncello', name: 'Jordan', role: 'In room' },
] as const;
const RILEY = { i: 'R', tone: 'mousse', name: 'Riley' } as const;

/** A seat in the room picture: a head and shoulders drawn in one line. */
const Seat = ({ name, speaking = false, fresh = false }: { name: string; speaking?: boolean; fresh?: boolean }) => (
  <span className={`ln-seat${speaking ? ' ln-seat--speaking' : ''}${fresh ? ' ln-seat--fresh' : ''}`}>
    <svg width="100%" height="100%" viewBox="0 0 120 160">
      <circle cx="60" cy="62" r="17" />
      <path d="M 28 116 A 32 30 0 0 1 92 116" />
    </svg>
    <span className="ln-seat-name">{name}</span>
  </span>
);

const Arrow = () => (
  <svg aria-hidden="true" width="30" height="12" viewBox="0 0 30 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M 1 6 H 27 M 22 1.5 L 27 6 L 22 10.5" /></svg>
);

type Person = { i: string; tone: string; name: string };
const PersonRow = ({ p, role, fresh = false }: { p: Person; role: string; fresh?: boolean }) => (
  <li className={fresh ? 'ln-room-person ln-room-person--fresh' : 'ln-room-person'}>
    <span className={`ln-initial ln-initial--${p.tone}`} aria-hidden="true">{p.i}</span>
    <span className="ln-room-who"><span>{p.name}</span><span>{role}</span></span>
  </li>
);

/** Around the table: the drawn room, and the page's one playful moment. Knock, and Riley comes to
    the door: the cloche hops twice, Riley joins the waiting list and the host gets Let Riley in.
    Only a tap starts it, it makes no sound, and the hop and the fades are dropped for reduced
    motion. The seats and the dock are drawings, hidden from readers; the list and the buttons
    are real. */
function RoomPreview() {
  const [knock, setKnock] = useState<'quiet' | 'knocking' | 'in'>('quiet');
  const next = useRef<HTMLButtonElement>(null);
  const moved = useRef(false);
  // The pressed button leaves with the step it started, so focus goes on to the next one.
  useEffect(() => { if (moved.current) next.current?.focus(); moved.current = true; }, [knock]);
  const seats = knock === 'in' ? [...PEOPLE, RILEY] : PEOPLE;
  const n = seats.length;
  const x = (i: number) => ((i + 0.5) * 300) / n;
  const rule = `M ${x(0)} 12 H ${x(n - 1)} ${seats.map((_, i) => `M ${x(i)} 12 V 0`).join(' ')}`;
  return (
    <div className="ln-room ln-fx-table" data-stop="box" data-out="left" data-chapter="Around the table" data-fx data-knock={knock} role="group" aria-label="A room, as the host sees it">
      <div className="ln-room-side">
        <span className="ln-room-mark" aria-hidden="true"><Wordmark size={17} /></span>
        <span className="ln-room-name"><span>Cedar room</span><span>{n} people · 28 min</span></span>
        <ul className="ln-room-people" aria-label="In the room">
          {PEOPLE.map(p => <PersonRow key={p.name} p={p} role={p.role} />)}
          {knock === 'in' ? <PersonRow p={RILEY} role="In room" fresh /> : null}
        </ul>
        {knock === 'knocking' ? (
          <div className="ln-room-waiting">
            <ul className="ln-room-people" aria-label="Waiting to come in"><PersonRow p={RILEY} role="Knocking" fresh /></ul>
            <button type="button" ref={next} className="ln-room-letin" onClick={() => setKnock('in')}>Let Riley in</button>
          </div>
        ) : (
          <button type="button" ref={next} className="ln-room-knock" onClick={() => setKnock(knock === 'in' ? 'quiet' : 'knocking')}>
            {knock === 'in' ? 'Start again' : <><Mark name="letIn" size={18} />Knock</>}
          </button>
        )}
        <p className="ln-hidden" role="status">{knock === 'knocking' ? 'Riley is knocking. Only the host can let them in.' : knock === 'in' ? 'Riley is in the room.' : ''}</p>
      </div>
      <div className="ln-room-stage" aria-hidden="true">
        <div className="ln-room-seats" style={vars({ '--seats': n })}>
          {seats.map((p, i) => <Seat key={p.name} name={p.name} speaking={i === 1} fresh={p === RILEY} />)}
        </div>
        <svg className="ln-room-line" width="100%" height="16" viewBox="0 0 300 16" preserveAspectRatio="none"><path d={rule} vectorEffect="non-scaling-stroke" /></svg>
        <div className="ln-room-dock">
          <span className="ln-room-button"><Mark name="speaking" size={18} /></span>
          <span className="ln-room-button"><Mark name="camera" size={18} /></span>
          <span className="ln-room-button"><Mark name="more" size={18} /></span>
          <span className="ln-room-step-out">Step out</span>
        </div>
      </div>
    </div>
  );
}

export function Landing() {
  const { tier, customerName } = useTier();
  const navigate = useNavigate();
  const [theme, toggleTheme] = useTheme();
  const [busy, setBusy] = useState(false);
  // Which Pull up a chair failed, so the line saying so sits beside the button that was pressed.
  const [failed, setFailed] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => (root.current ? startJourney(root.current) : undefined), []);

  // Only the public beta is gated; the work edition starts rooms on its own address. On the beta
  // most visitors hold no pass yet, so asking for one comes first and Pull up a chair second.
  const beta = tier !== 'enterprise';
  const passButton = <a className="ln-cta ln-cta--pass" href="/beta/notice">Request a beta pass</a>;

  async function start(where: string) {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const made = await createRoom();
      navigate(`/${made.roomId}#${made.secretText}`);
    } catch (err) {
      // No beta pass: the gate's notice replaces the page, so the button stays busy.
      if (err instanceof PassRequiredError) return openPassNotice();
      setFailed(where);
      setBusy(false);
    }
  }
  const cta = (where: string) => (
    <button type="button" className={beta ? 'ln-cta ln-cta--second' : 'ln-cta'} data-where={where} aria-busy={busy || undefined} onClick={() => start(where)}>
      <span className="ln-cta-label">
        <span data-shown={!busy} aria-hidden={busy || undefined}>Pull up a chair</span>
        <span data-shown={busy} aria-hidden={!busy || undefined}>Settling in…</span>
      </span>
    </button>
  );
  const failure = (where: string) => failed === where ? (
    <p role="alert" className="latch-status-label latch-status-label--failure">
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 4.5v4.5M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      We couldn’t open a room. Try again.
    </p>
  ) : null;
  const promises = tier === 'enterprise' ? [...PROMISES, WORK_PROMISE] : PROMISES;

  return (
    <div className="ln-page" ref={root}>
      <header className="ln-top">
        <div className="ln-top-left">
          <Link to="/" className="ln-wordmark" aria-label="Cloche home"><Wordmark /></Link>
          {customerName ? <><span className="site-header-divider" aria-hidden="true" /><span className="customer">{customerName}</span></> : null}
          <nav className="ln-nav" aria-label="On this page">
            <Link to="/how-it-works">How it works</Link>
            <Link to="/transparency">Transparency</Link>
            <Link to="/uses">Uses & roadmap</Link>
          </nav>
        </div>
        <div className="ln-top-right">
          <button type="button" className="ln-round" onClick={toggleTheme} aria-label={theme === 'dark' ? 'Switch to the light page' : 'Switch to the dark page'}>
            <Mark name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
          </button>
          <Link className="ln-pill" to="/look-inside">See the room</Link>
        </div>
      </header>

      <section className="ln-hero" data-hero>
        <div className="ln-hero-copy">
          {tier === 'enterprise' ? <p className="ln-eyebrow">Cloche at work</p> : null}
          <h1 className="ln-title">Keep your friends <span className="ln-accent">cloche.</span></h1>
          <p className="ln-hero-line">Everyone else stays out.</p>
          <p className="ln-lede">A private video room for the people you invite. Encrypted, so what’s said in the room stays with the people in it.</p>
          <div className="ln-act">
            {beta ? passButton : null}
            {cta('hero')}
            {failure('hero')}
          </div>
          {beta ? (
            <p className="ln-beta">Free while in beta. Starting a room needs a pass. <strong>Invited to a room?</strong> Open the link your host sent: guests never need a pass.</p>
          ) : null}
        </div>
        <div className="ln-hero-art-box" data-guide-start>
          <svg className="ln-hero-art" role="img" aria-label="A door, one line running to three seats, and the Cloche cover settling over them" width="100%" viewBox="0 0 560 440" fill="none" strokeLinecap="round" strokeLinejoin="round">
            <circle className="ln-fade ln-fill-tangerine" cx="200" cy="270" r="30" style={vars({ '--delay': '2100ms' })} />
            <circle className="ln-fade ln-fill-limoncello" cx="320" cy="270" r="30" style={vars({ '--delay': '2250ms' })} />
            <circle className="ln-fade ln-fill-pistachio" cx="440" cy="270" r="30" style={vars({ '--delay': '2400ms' })} />
            <path className="ln-draw ln-ink" d="M 40 360 V 250 A 28 28 0 0 1 96 250 V 360" strokeWidth="2" style={vars({ '--len': '310px', '--dur': '700ms' })} />
            <path className="ln-draw ln-ink" d="M 68 360 H 548" strokeWidth="2" style={vars({ '--len': '482px', '--dur': '1000ms', '--delay': '400ms' })} />
            <path className="ln-draw ln-ink" d="M 200 360 V 300" strokeWidth="2" style={vars({ '--len': '62px', '--dur': '350ms', '--delay': '650ms' })} />
            <path className="ln-draw ln-ink" d="M 320 360 V 300" strokeWidth="2" style={vars({ '--len': '62px', '--dur': '350ms', '--delay': '850ms' })} />
            <path className="ln-draw ln-ink" d="M 440 360 V 300" strokeWidth="2" style={vars({ '--len': '62px', '--dur': '350ms', '--delay': '1050ms' })} />
            <path className="ln-draw ln-ink" d="M 200 300 A 30 30 0 1 1 200 240 A 30 30 0 1 1 200 300" strokeWidth="2" style={vars({ '--len': '190px', '--delay': '950ms' })} />
            <path className="ln-draw ln-breathe ln-accent-stroke" d="M 320 300 A 30 30 0 1 1 320 240 A 30 30 0 1 1 320 300" strokeWidth="2.5" style={vars({ '--len': '190px', '--delay': '1500ms' })} />
            <path className="ln-draw ln-ink" d="M 440 300 A 30 30 0 1 1 440 240 A 30 30 0 1 1 440 300" strokeWidth="2" style={vars({ '--len': '190px', '--delay': '1350ms' })} />
            <path className="ln-draw ln-ink" d="M 100 360 A 220 220 0 0 1 540 360" strokeWidth="2.5" style={vars({ '--len': '695px', '--dur': '1300ms', '--delay': '2400ms' })} />
            <path className="ln-draw ln-ink" d="M 320 121 A 7 7 0 1 1 320 135 A 7 7 0 1 1 320 121" strokeWidth="2.5" style={vars({ '--len': '46px', '--dur': '400ms', '--delay': '3500ms' })} />
          </svg>
        </div>
      </section>

      <ul className="ln-promises">
        {promises.map((p, i) => (
          <li key={p.title} className={`ln-promise ln-promise--${p.tone} ln-fx-rise`} data-stop="box" data-out={out(i, promises.length)} data-lane="near" data-chapter={i === 0 ? 'House rules' : undefined} data-fx style={vars({ '--spd': p.spd })}>
            <Mark name={p.mark} size={64} weight={1.6} />
            <span className="ln-promise-words">
              <span className="ln-promise-title">{p.title}</span>
              <span className="ln-promise-sub">{p.sub}</span>
            </span>
          </li>
        ))}
      </ul>

      <section id="calm" className="ln-section ln-calm">
        <RoomPreview />
        <div className="ln-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Around the table</p>
          <h2 className="ln-h2">Just the people <span className="ln-accent">at the table.</span></h2>
          <p className="ln-body">Clear sound. A calm, focused room. No recordings. Nothing kept afterwards. Just you and the people you let in.</p>
          <ul className="ln-calm-list">
            {CALM.map(c => <li key={c.text}><Mark name={c.mark} size={22} />{c.text}</li>)}
          </ul>
          <Link className="ln-more" to="/look-inside">Look inside a room <Arrow /></Link>
        </div>
      </section>

      <section className="ln-section ln-under" aria-labelledby="ln-under-title">
        <div className="ln-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Under the hood</p>
          <h2 className="ln-h2" id="ln-under-title">Our servers carry your call. <span className="ln-accent">Not your keys.</span></h2>
          <p className="ln-body">For the technically curious: how the room stays private, the standards it rests on and the limits we know of, all written down.</p>
          <p className="ln-under-links">
            <Link className="ln-more" to="/how-it-works">Inspect the architecture <Arrow /></Link>
            <Link className="ln-more" to="/transparency">What we keep <Arrow /></Link>
          </p>
        </div>
        <ul className="ln-under-list">
          {UNDER.map(u => (
            <li key={u.title} className="ln-under-item">
              <Mark name={u.mark} size={40} weight={1.6} />
              <span className="ln-under-title">{u.title}</span>
              <span className="ln-under-sub">{u.sub}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="ln-thread" data-stop="thread" data-chapter="The world falls away" aria-labelledby="ln-thread-title">
        <div className="ln-vt-stage" data-vt-stage>
          <div className="ln-vt-layer ln-vt-far" aria-hidden="true">
            <svg width="3600" height="2200" viewBox="0 0 3600 2200">
              <defs>
                <pattern id="ln-crowd" width="64" height="76" patternUnits="userSpaceOnUse">
                  <circle cx="32" cy="26" r="9" fill="none" stroke="#FBF6EE" strokeOpacity="0.32" strokeWidth="2" />
                  <path d="M 15 62 A 17 16 0 0 1 49 62" fill="none" stroke="#FBF6EE" strokeOpacity="0.32" strokeWidth="2" strokeLinecap="round" />
                </pattern>
              </defs>
              <rect width="3600" height="2200" fill="url(#ln-crowd)" />
            </svg>
          </div>
          <div className="ln-vt-layer ln-vt-mid" aria-hidden="true">
            <svg width="1800" height="1000" viewBox="0 0 1800 1000" fill="none" strokeLinecap="round">
              <path d="M 640 760 A 260 260 0 0 1 1160 760" stroke="#F28C38" strokeOpacity="0.55" strokeWidth="3" />
              <path d="M 520 760 A 380 380 0 0 1 1280 760" stroke="#F28C38" strokeOpacity="0.42" strokeWidth="3" />
              <path d="M 380 760 A 520 520 0 0 1 1420 760" stroke="#F28C38" strokeOpacity="0.32" strokeWidth="3" />
              <path d="M 220 760 A 680 680 0 0 1 1580 760" stroke="#F28C38" strokeOpacity="0.22" strokeWidth="3" />
              <path d="M 40 760 A 860 860 0 0 1 1760 760" stroke="#F28C38" strokeOpacity="0.14" strokeWidth="3" />
              <path d="M 0 760 H 1800" stroke="#FBF6EE" strokeOpacity="0.18" strokeWidth="2" />
            </svg>
          </div>
          <div className="ln-vt-layer ln-vt-subject">
            <svg role="img" aria-label="The Cloche cover over three seats" width="420" height="300" viewBox="0 0 420 300" fill="none" strokeLinecap="round">
              <circle cx="130" cy="214" r="26" fill="#F28C38" />
              <circle cx="210" cy="214" r="26" fill="#F4DE7A" />
              <circle cx="290" cy="214" r="26" fill="#B5CC98" />
              <path d="M 60 250 A 150 150 0 0 1 360 250" stroke="#FBF6EE" strokeWidth="3" />
              <path d="M 24 250 H 396" stroke="#F28C38" strokeWidth="3" />
              <path d="M 210 82 A 8 8 0 1 1 210 98 A 8 8 0 1 1 210 82" stroke="#FBF6EE" strokeWidth="3" />
            </svg>
          </div>
          <div className="ln-vt-layer ln-vt-near" aria-hidden="true">
            <svg width="2000" height="1200" viewBox="0 0 2000 1200" fill="none">
              <circle cx="170" cy="1060" r="250" stroke="#FBF6EE" strokeOpacity="0.16" strokeWidth="3" />
              <circle cx="1840" cy="150" r="210" stroke="#FBF6EE" strokeOpacity="0.16" strokeWidth="3" />
              <circle cx="1760" cy="1120" r="120" stroke="#F28C38" strokeOpacity="0.3" strokeWidth="3" />
            </svg>
          </div>
          <div className="ln-vt-words">
            <div className="ln-vt-a">
              <p className="ln-eyebrow ln-eyebrow--dark">The world falls away</p>
              <h2 id="ln-thread-title" className="ln-vt-title">Everyone else <br />stays out.</h2>
            </div>
            <div className="ln-vt-b">
              <h3 className="ln-vt-sub">Your table stays <span className="ln-accent-dark">right where it is.</span></h3>
              <p className="ln-vt-body">The world can pull back as far as it likes. The people you let in stay close.</p>
            </div>
          </div>
        </div>
      </section>

      <section id="how" className="ln-section ln-how">
        <div className="ln-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">How it works</p>
          <h2 className="ln-h2">Set a place, <span className="ln-accent">pull up a chair.</span></h2>
          <p className="ln-body">Cloche gives you a private video room for as long as you need it. Bring your people in, talk freely, and when everyone steps out, it’s gone.</p>
          <Link className="ln-more" to="/how-it-works">Learn more <Arrow /></Link>
        </div>
        <ol className="ln-steps">
          {STEPS.map((s, i) => (
            <li key={s.title} className="ln-step">
              <div className="ln-step-card ln-fx-door" data-stop="box" data-out={out(i, STEPS.length)} data-chapter={i === 0 ? 'Set a place' : undefined} data-fx style={vars({ '--spd': s.spd })}>
                <Mark name={s.mark} size={96} weight={1.3} />
                <span className="ln-step-number" aria-hidden="true">{i + 1}</span>
              </div>
              <span className="ln-step-title">{s.title}</span>
              <span className="ln-step-sub">{s.sub}</span>
            </li>
          ))}
        </ol>
      </section>

      <section id="uses" className="ln-section ln-uses" tabIndex={-1}>
        <div className="ln-uses-head">
          <div className="ln-intro ln-fx-drift" data-fx>
            <p className="ln-eyebrow">Who it’s for</p>
            <h2 className="ln-h2">A chair for everyone <span className="ln-accent">you’d invite.</span></h2>
            <p className="ln-body">From close friends to creative teams: if you’d set a place for them, there’s a room for them.</p>
          </div>
          <a className="ln-more" href="#start">Save a seat <Arrow /></a>
        </div>
        <ul className="ln-use-list">
          {USES.map((u, i) => (
            <li key={u.title} className="ln-use">
              <div className="ln-use-card ln-fx-scatter" data-stop="box" data-out={out(i, USES.length)} data-lane="near" data-chapter={i === 0 ? 'Who’s invited' : undefined} data-fx style={vars({ '--spd': u.spd, '--rot': u.rot })}>
                <Mark name={u.mark} size={110} weight={1.2} />
              </div>
              <span className="ln-use-title">{u.title}</span>
              <span className="ln-use-sub">{u.sub}</span>
            </li>
          ))}
        </ul>
      </section>

      <section id="start" className="ln-section ln-start">
        <div className="ln-band ln-fx-dolly" data-stop="box" data-out="left" data-chapter="Your seat" data-fx>
          <Mark name="cloche" size={132} weight={1.2} className="ln-band-mark" />
          <div className="ln-band-words">
            <h2 className="ln-band-title">Your table’s ready.</h2>
            <p className="ln-band-sub">Pull up a chair, then bring your people in.</p>
          </div>
          <div className="ln-band-act">
            <div className="ln-act">
              {beta ? passButton : null}
              {cta('band')}
              {failure('band')}
            </div>
            {beta ? <p className="ln-beta ln-beta--dark">Free while in beta. Invited? Open your host’s link.</p> : null}
          </div>
        </div>
      </section>

      <footer className="ln-foot">
        <Link to="/" className="ln-wordmark ln-wordmark--small" aria-label="Cloche home" data-stop="end"><Wordmark size={20} /></Link>
        <nav className="ln-nav" aria-label="Footer">
          <Link to="/how-it-works">How it works</Link>
          <Link to="/transparency">Transparency</Link>
          <Link to="/uses">Uses & roadmap</Link>
        </nav>
        <p className="ln-credit">A PhlthyPhresh production</p>
      </footer>

      <JourneyGuide />
    </div>
  );
}
