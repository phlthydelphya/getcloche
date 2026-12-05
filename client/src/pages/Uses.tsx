import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import clocheMark from '@latch/cloche-ds/marks/cloche.svg?raw';
import keyReadyMark from '@latch/cloche-ds/marks/key-ready.svg?raw';
import letInMark from '@latch/cloche-ds/marks/let-in.svg?raw';
import presenceMark from '@latch/cloche-ds/marks/presence.svg?raw';
import privacyMark from '@latch/cloche-ds/marks/privacy.svg?raw';
import speakingMark from '@latch/cloche-ds/marks/speaking.svg?raw';
import { Mark } from '../ds/Mark';
import { Em, InfoShell } from './info/InfoShell';
import { SHIPPING } from './info/shipping';

/** Uses and roadmap: who Cloche is for, and where it is going. The uses expand the landing's four
    (Landing.tsx USES) and name only what the beta has (HowItWorks.tsx SHIPPING, Transparency.tsx).
    The road is the owner's product picture (docs/product/cloche-product-picture.md, Features):
    its three tests, what comes soon after the beta and later, and what never comes. Its open
    items are not promised here, there are no dates, and live captions say they are being
    tested. Change the copy when the picture changes. */

const USES = [
  {
    mark: presenceMark,
    tone: 'limoncello',
    who: 'Friends & family',
    title: 'The faces you miss, and nobody else listening.',
    body: 'Send one link. Whoever opens it types a name and comes in from the browser, on a phone or a computer. Nobody needs an account or an app.',
    helps: ['Nothing to install, nothing to sign up for', 'Background blur and low-light lift for the kitchen table', 'When everyone steps out, the room is gone'],
  },
  {
    mark: letInMark,
    tone: 'pistachio',
    who: 'Community groups',
    title: 'One link to join, and a host who keeps the door.',
    body: 'Book clubs, fan groups, neighbourhood meetings. Guests knock, the host lets them in, and the room stays calm.',
    helps: ['A knock at the door, answered by the host', 'Rest a mic, see someone out, lock the room', 'A raised hand and reactions, so everyone gets a turn'],
  },
  {
    mark: speakingMark,
    tone: 'tangerine',
    who: 'Creative teams',
    title: 'Show the work in progress, to the room and nobody else.',
    body: 'Every frame is sealed in your browser before it leaves, so a sketch, a cut or a draft is seen only by the people you let in.',
    helps: ['Several screen shares at once, pinned side by side', 'Gallery, speaker and stage layouts', 'Encrypted chat for the links and the notes'],
  },
  {
    mark: privacyMark,
    tone: 'chocolate',
    who: 'Personal conversations',
    title: 'For the things you’d rather keep close.',
    body: 'Health, money, family matters: conversations that should stay between the people in them. Cloche keeps no record that they happened. It has not had an outside security audit yet, so where a leak could put someone in danger, use a tool that has.',
    helps: ['No recordings, transcripts or call records', 'Keys made in the room, never on our machines', 'Keys that change whenever someone joins or leaves'],
  },
] as const;

const TESTS = [
  { title: 'Nobody outside the room can listen.', body: 'Only the people in the room can hear and see it. Not us, and not anyone in between.' },
  { title: 'Nothing is kept.', body: 'No recordings, no transcripts, no call records. A room leaves nothing behind.' },
  { title: 'The room stays calm.', body: 'Nothing nags, sells, tracks or clutters. Extra controls stay tucked away until they’re wanted.' },
];

/** The road's three stops, nearest first. `tested` marks a plan that waits on a test. */
const ROAD: { when: string; title: string; items: { text: string; tested?: boolean }[] }[] = [
  { when: 'Now', title: 'In the beta', items: SHIPPING.map(text => ({ text })) },
  {
    when: 'Next',
    title: 'Soon after the beta, for everyone',
    items: [
      { text: 'Live captions, made on your own device and gone when you step out', tested: true },
      { text: 'Files and pictures in chat' },
      { text: 'Side rooms for smaller groups' },
      { text: 'Your own background pictures' },
    ],
  },
  {
    when: 'Later',
    title: 'Apps, and rooms for groups and classes',
    items: [
      { text: 'Apps for computers and phones, free for everyone' },
      { text: 'Bigger rooms, and stage rooms for talks' },
      { text: 'Standing rooms with one address and a schedule' },
      { text: 'A shared board and quick votes' },
      { text: 'Sign-in for the companies and schools that ask for it, never forced' },
    ],
  },
];

const NEVER = ['Recording, of any kind', 'AI notes or summaries', 'Saved transcripts', 'Anyone at Cloche hearing a room'];

const vars = (v: Record<string, number>) => v as CSSProperties;
const out = (i: number, n: number) => (i < n - 1 ? 'hop' : 'right');

export function Uses() {
  return (
    <InfoShell character="machine">
      <section className="ln-section info-hero" data-hero>
        <div className="info-hero-copy">
          <p className="ln-eyebrow">Uses & roadmap</p>
          <h1 className="ln-title info-title">A room for the people <Em>you’d let in.</Em></h1>
          <p className="ln-lede">Who Cloche is for today, and where it goes next. Plans, not promises: there are no dates yet, and anything still being tested says so.</p>
        </div>
        <div className="info-hero-art"><div className="info-badge info-dial" data-guide-start><Mark svg={clocheMark} /></div></div>
      </section>

      <section className="ln-section" aria-labelledby="u-uses">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Who it’s for</p>
          <h2 className="ln-h2" id="u-uses">Four tables, <Em>one kind of room.</Em></h2>
          <p className="ln-body info-wide">The same private call for everyone. Here is how different groups use it.</p>
        </div>
        <ul className="info-cards info-uses">
          {USES.map((use, i) => (
            <li key={use.who} className="info-card info-use info-fx-shuttle" data-stop="box" data-out={out(i, USES.length)} data-lane="near" data-chapter={i === 0 ? 'Who it’s for' : undefined} data-fx style={vars({ '--dir': i % 2 ? 1 : -1 })}>
              <span className="info-use-mark" data-tone={use.tone}><Mark svg={use.mark} /></span>
              <div className="info-use-words">
                <p className="info-role">{use.who}</p>
                <h3 className="info-card-title">{use.title}</h3>
                <p className="info-card-body">{use.body}</p>
                <ul className="info-ticks">
                  {use.helps.map(line => <li key={line}><Mark svg={keyReadyMark} />{line}</li>)}
                </ul>
              </div>
            </li>
          ))}
        </ul>
        <p className="ln-body info-more">Bringing something personal? Read <Link to="/transparency" className="info-link">what we keep, and what we can’t promise</Link>.</p>
      </section>

      <section className="ln-section info-split" aria-labelledby="u-tests">
        <div className="info-intro info-split-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">How we choose</p>
          <h2 className="ln-h2" id="u-tests">Three tests <Em>for every feature.</Em></h2>
          <p className="ln-body">Anything a big meeting app has can come to Cloche, unless it breaks one of these.</p>
        </div>
        <dl className="info-stack" data-stop="box" data-out="right" data-chapter="Three tests">
          {TESTS.map((test, i) => (
            <div key={test.title} className="info-stack-row info-fx-drawer" data-fx style={vars({ '--dir': i % 2 ? -1 : 1 })}>
              <dt>{test.title}</dt>
              <dd>{test.body}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="ln-section" aria-labelledby="u-road">
        <div className="info-intro ln-fx-drift" data-fx>
          <p className="ln-eyebrow">Roadmap</p>
          <h2 className="ln-h2" id="u-road">The road <Em>ahead.</Em></h2>
          <p className="ln-body info-wide">Three stops, nearest first. Every plan here keeps the three tests, and none of them has a date yet.</p>
        </div>
        {/* No belt and no numbers here: the guide line is the road, lapping each stop in turn. */}
        <ol className="info-cards info-road">
          {ROAD.map((stop, i) => (
            <li key={stop.when} className="info-card info-fx-piston" data-stop="box" data-out={out(i, ROAD.length)} data-lane="near" data-chapter={i === 0 ? 'The road ahead' : undefined} data-fx style={vars({ '--spd': 1 + i * 0.4 })}>
              <p className="info-role">{stop.when}</p>
              <h3 className="info-card-title">{stop.title}</h3>
              <ul className="info-ticks">
                {stop.items.map(item => (
                  <li key={item.text}>
                    <Mark svg={i === 0 ? keyReadyMark : letInMark} />
                    <span>{item.text}{item.tested ? <> <span className="info-tested">Being tested</span></> : null}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
        <p className="ln-body info-more">Privacy is the same for everyone, on every stop, and never costs extra.</p>
      </section>

      <section className="ln-section" aria-labelledby="u-never">
        <div className="info-never-card info-fx-shuttle" data-stop="box" data-out="right" data-chapter="Never on the road" data-fx style={vars({ '--dir': 1 })}>
          <div className="info-intro">
            <p className="ln-eyebrow ln-eyebrow--dark">Off the map</p>
            <h2 className="ln-h2" id="u-never">Never coming, <span className="ln-accent-dark">for anyone.</span></h2>
          </div>
          <ul className="info-never">
            {NEVER.map(item => <li key={item}><s>{item}</s></li>)}
          </ul>
        </div>
        <p className="ln-body info-more">Want the machinery? <Link to="/how-it-works" className="info-link">See how it works</Link>.</p>
      </section>
    </InfoShell>
  );
}
