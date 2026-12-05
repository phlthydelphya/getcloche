/* Bunny-only harness for CALL-01. It renders the room, the pill, the empty room, the curtain
   and the four endings with synthetic data, and nothing else: no call, no network, no storage.
   It is never imported by the app, and its own styles live here rather than in room.css,
   which ships. */
import { useEffect, useState, type ReactNode } from 'react';

import '../../styles/cloche.css';
import '../../brand/brand.css';
import './room.css';

import { Avatar } from './Avatar';
import { CallDock } from './CallDock';
import { Curtain } from './Curtain';
import { EmptyRoom } from './EmptyRoom';
import { FlyoutStack, type FlyoutPanel } from './FlyoutStack';
import { Nameplate } from './Nameplate';
import { RecoveryCard, type RecoveryKind } from './RecoveryCard';
import { RoomFrame } from './RoomFrame';
import { StatusPill } from './StatusPill';
import { useMediaQuery } from './useMediaQuery';
import { useRoomPanels } from './useRoomPanels';
import { WhosHere, type WhosHerePerson } from './WhosHere';

const ROSTER: WhosHerePerson[] = [
  { id: 'alex', name: 'Alex Morgan', isYou: false, camera: 'resting', mic: 'on' },
  { id: 'sam', name: 'Sam Rivera', isYou: false, camera: 'resting', mic: 'on' },
  { id: 'you', name: 'Jordan', isYou: true, camera: 'resting', mic: 'resting' },
];

const TILES: WhosHerePerson[] = [
  { id: 'alex', name: 'Alex Morgan', isYou: false, camera: 'on', mic: 'on' },
  { id: 'sam', name: 'Sam Rivera', isYou: false, camera: 'on', mic: 'on' },
  { id: 'you', name: 'Jordan', isYou: true, camera: 'resting', mic: 'resting' },
];

const ENDINGS: RecoveryKind[] = ['lostLine', 'left', 'permission', 'full'];

const HARNESS_CSS = `
.latch-demo { margin: 0; background: var(--cl-ground); color: var(--cl-text); font-family: var(--cl-font); }
.latch-demo-scene { border-bottom: 1px solid var(--cl-hairline); }
.latch-demo-caption { margin: 0; padding: var(--cl-space-2) var(--cl-space-4); border-top: 1px solid var(--cl-hairline); background: var(--cl-ground); color: var(--cl-text-2); font-size: 14px; line-height: 20px; }
.latch-demo-caption strong { color: var(--cl-text); }
.latch-demo-frame { block-size: 900px; }
.latch-demo-frame--tall { block-size: auto; }
.latch-demo-frame > .latch-room { block-size: 100%; }
.latch-demo-tiles { display: grid; grid-template-columns: 1.6fr 1fr; grid-template-rows: repeat(2, 1fr); gap: var(--cl-space-3); block-size: 100%; padding: var(--cl-space-4) var(--cl-space-4) 92px; }
.latch-demo-tile { position: relative; display: grid; place-items: center; border-radius: var(--cl-radius-panel); background: var(--cl-surface); }
.latch-demo-tile:first-child { grid-row: 1 / 3; }
.latch-demo-tile .latch-nameplate { position: absolute; inset-block-end: var(--cl-space-3); inset-inline-start: var(--cl-space-3); }
.latch-demo-strip { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cl-space-3); block-size: 100%; padding: var(--cl-space-6); background: var(--cl-ground); }
.latch-demo-curtain-box { position: relative; block-size: 100%; background: var(--cl-ground); overflow: hidden; }
.latch-demo-note { margin: var(--cl-space-2) var(--cl-space-4); color: var(--cl-text-2); font-size: 14px; line-height: 20px; }
.latch-demo-line { margin: var(--cl-space-3) var(--cl-space-4) 0; color: var(--cl-text-2); font-size: 12px; line-height: 16px; }
.latch-demo-bubble { margin: var(--cl-space-1) var(--cl-space-4); padding: var(--cl-space-2) var(--cl-space-3); border-radius: var(--cl-radius-field); background: var(--cl-ground); font-size: 14px; line-height: 20px; justify-self: start; }
.latch-demo-endings { display: grid; grid-template-columns: 1fr; gap: var(--cl-space-4); padding: var(--cl-space-4); }
.latch-demo-endings .latch-recovery { min-block-size: 0; }
.latch-demo-docks { display: grid; grid-template-columns: 1fr; gap: var(--cl-space-4); block-size: 100%; padding: var(--cl-space-6); background: var(--cl-ground); }
.latch-demo-dock { position: relative; padding-block-end: 48px; }
.latch-demo-dock .latch-demo-note { color: var(--cl-text-2); }
@media (min-width: 720px) { .latch-demo-endings { grid-template-columns: repeat(2, minmax(0, 1fr)); } .latch-demo-docks { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 719px) { .latch-demo-frame { block-size: 844px; } .latch-demo-tiles { grid-template-columns: 1fr; grid-template-rows: repeat(3, 1fr); } .latch-demo-tile:first-child { grid-row: auto; } }
`;

/** A stand-in for VideoTile, which is UX-01's. The frame gives the tiles their space; this is
    only here so the harness looks like the room. */
function DemoTiles() {
  return (
    <div className="latch-demo-tiles">
      {TILES.map(person => (
        <div className="latch-demo-tile" key={person.id}>
          <Avatar name={person.name ?? 'Someone'} isYou={person.isYou} />
          <Nameplate name={person.name ?? 'Someone'} isYou={person.isYou} />
        </div>
      ))}
    </div>
  );
}

/** A stand-in for the chat panel, which is UX-04's. The stack is built to hold it; this only
    fills the space so the harness matches the target render. */
function DemoChat() {
  return (
    <div className="latch-demo-chat">
      <p className="latch-demo-note">Chat arrives with UX-04. This is a placeholder panel.</p>
      <p className="latch-demo-line">Alex Morgan · 12:39</p>
      <p className="latch-demo-bubble">Can everyone hear me all right?</p>
      <p className="latch-demo-line">Sam Rivera · 12:40</p>
      <p className="latch-demo-bubble">Loud and clear.</p>
    </div>
  );
}

function RoomScene({ empty = false }: { empty?: boolean }) {
  const panels = useRoomPanels();
  const wide = useMediaQuery('(min-width: 1100px)');
  const [mic, setMic] = useState(false);
  const [camera, setCamera] = useState(false);

  useEffect(() => {
    if (wide && !empty) {
      panels.open('people');
      panels.open('chat');
    }
  }, [wide, empty, panels.open]);

  const list: FlyoutPanel[] = [];
  if (panels.isOpen('people')) {
    list.push({
      id: 'people',
      title: 'Who’s here',
      count: ROSTER.length,
      collapsed: panels.isCollapsed('people'),
      onToggleCollapsed: () => panels.toggleCollapsed('people'),
      onClose: () => panels.close('people'),
      content: <WhosHere people={ROSTER} unnamedLabel="Someone in the room" onBringSomeoneIn={() => {}} />,
    });
  }
  if (panels.isOpen('chat')) {
    list.push({
      id: 'chat',
      title: 'Chat',
      collapsed: panels.isCollapsed('chat'),
      onToggleCollapsed: () => panels.toggleCollapsed('chat'),
      onClose: () => panels.close('chat'),
      content: <DemoChat />,
    });
  }

  return (
    <RoomFrame
      edition="consumer"
      peopleCount={empty ? 1 : ROSTER.length}
      status={<StatusPill security="securing" />}
      meta="12:42"
      stage={empty ? <EmptyRoom edition="consumer" /> : <DemoTiles />}
      dock={
        <CallDock
          mic={mic}
          camera={camera}
          onToggleMic={() => setMic(on => !on)}
          onToggleCamera={() => setCamera(on => !on)}
          peopleOpen={panels.isOpen('people')}
          onTogglePeople={() => panels.toggle('people')}
          chatAvailable
          chatOpen={panels.isOpen('chat')}
          onToggleChat={() => panels.toggle('chat')}
          onStepOut={() => {}}
          stepOutProps={{ id: 'leave' }}
        />
      }
      flyouts={list.length ? <FlyoutStack panels={list} /> : undefined}
    />
  );
}

function Scene({ title, note, children, tall = false }: { title: string; note: string; children: ReactNode; tall?: boolean }) {
  return (
    <section className="latch-demo-scene">
      <div className={`latch-demo-frame${tall ? ' latch-demo-frame--tall' : ''}`}>{children}</div>
      <p className="latch-demo-caption">
        <strong>{title}</strong> {note}
      </p>
    </section>
  );
}

export function RoomDemo() {
  return (
    <>
      <style>{HARNESS_CSS}</style>
      <main className="latch-demo">
        <Scene title="The room." note="Both flyouts open, as in room-stacked-flyouts.png. Narrow the window for the 2 × 2 dock.">
          <RoomScene />
        </Scene>

        <Scene title="The room, empty." note="You are alone: the Hello art and one line, with here in the accent.">
          <RoomScene empty />
        </Scene>

        <Scene title="The status pill." note="Its three states, in words, with no icon in any of them.">
          <div className="latch-demo-strip">
            <StatusPill security="securing" id="badge-securing" />
            <StatusPill security="verified" id="badge-verified" data-epoch="7" />
            <StatusPill security="failed" id="badge-failed" />
          </div>
        </Scene>

        <Scene title="The curtain." note="The wordmark hugging once, the label, and three spheres doing the wave.">
          <div className="latch-demo-curtain-box">
            <p className="latch-demo-note">The curtain holds itself up here so it can be seen. The wiring moves on when it says it is done.</p>
            <Curtain state="leaving" contained onDone={() => {}} />
          </div>
        </Scene>

        <Scene title="The four endings." note="Lost line, left, no permission, and a full room. The last is new copy, pending a voice review." tall>
          <div className="latch-demo-endings">
            {ENDINGS.map(kind => (
              <RecoveryCard key={kind} kind={kind} onComeBack={() => {}} onHome={() => {}} />
            ))}
          </div>
        </Scene>

        <Scene title="The dock." note="One floating row from 720px up. Below that, a 2 × 2 grid, or 3 + 2 once Chat exists with UX-04.">
          <div className="latch-demo-docks">
            <div className="latch-demo-dock">
              <p className="latch-demo-note">Chat hidden, as the wiring leaves it until UX-04.</p>
              <CallDock
                mic={false}
                camera
                onToggleMic={() => {}}
                onToggleCamera={() => {}}
                peopleOpen={false}
                onTogglePeople={() => {}}
                onStepOut={() => {}}
              />
            </div>
            <div className="latch-demo-dock">
              <p className="latch-demo-note">Chat available, with one unread.</p>
              <CallDock
                mic
                camera={false}
                onToggleMic={() => {}}
                onToggleCamera={() => {}}
                peopleOpen
                onTogglePeople={() => {}}
                chatAvailable
                chatOpen={false}
                chatUnread={1}
                onToggleChat={() => {}}
                onStepOut={() => {}}
              />
            </div>
          </div>
        </Scene>
      </main>
    </>
  );
}
