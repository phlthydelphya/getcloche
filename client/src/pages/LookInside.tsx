import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import '../brand/brand.css';
import '../meeting/room/room.css';
import '../meeting/room/room-lines.css';
import '../legacy/legacyCall.css';
import './lookInside.css';
import { useCallClock } from '../meeting/room/callClock';
import { CallDock } from '../meeting/room/CallDock';
import { FlyoutStack, type FlyoutPanel } from '../meeting/room/FlyoutStack';
import { RoomFrame } from '../meeting/room/RoomFrame';
import { StatusPill, type Security } from '../meeting/room/StatusPill';
import { useRoomPanels } from '../meeting/room/useRoomPanels';
import { WaitingRoom } from '../meeting/room/WaitingRoom';
import { WhosHere, type WhosHerePerson } from '../meeting/room/WhosHere';
import { GalleryView } from '../meeting/layout/GalleryView';
import type { LayoutParticipantTile } from '../meeting/layout/types';
import { ChatPanel } from '../meeting/chat/ChatPanel';
import type { ChatMessage, ChatThreadId } from '../meeting/chat/types';
import { DoorAccent, DoorDisc, DoorwayFrame } from '../doorways/DoorwayFrame';
import { OpenRoom } from './NotFound';

/** Look inside a room: the real room's frame, seats, dock, panels and knock card, with made-up
    people and nothing else. No camera, no mic, no network, no storage: every button only changes
    this page. It lets someone without a beta pass see what hosting feels like (the 2026-12-04
    review: "show the product before asking for a pass"). The privacy pill and the seat lines
    follow the tour's script here; in a real room only the call can set them. */

type Step = 'arrive' | 'knock' | 'waiting' | 'keys' | 'in' | 'ended';
type Person = { id: string; name: string; isYou: boolean; role: 'host' | 'guest' };

const YOU: Person = { id: 'you', name: 'Alex', isYou: true, role: 'host' };
const SEATED: Person[] = [YOU, { id: 'maya', name: 'Maya', isYou: false, role: 'guest' }, { id: 'jordan', name: 'Jordan', isYou: false, role: 'guest' }];
const RILEY: Person = { id: 'riley', name: 'Riley', isYou: false, role: 'guest' };

/** How long the tour waits before Riley knocks, and while the new keys settle. */
const KNOCK_AFTER = 2500;
const KEYS_SETTLE = 1600;
const SPEAKER_TURN = 3200;

/** The tour's words for each step. Fixed copy: the walkthrough says what a real room does. */
const TOUR: Record<Exclude<Step, 'ended'>, { title: string; body: string }> = {
  arrive: {
    title: 'This is a room, as the host sees it.',
    body: 'Nobody’s really here. Your camera and mic stay off, and nothing leaves this page.',
  },
  knock: {
    title: 'Riley is at the door.',
    body: 'Nobody comes in until the host lets them. Let Riley in when you’re ready.',
  },
  waiting: {
    title: 'Riley waits at the door.',
    body: 'They stay there until you answer. You can let them in from Who’s here.',
  },
  keys: {
    title: 'New keys for a new face.',
    body: 'Whenever anyone joins or leaves, the room’s keys change. The pill says Encrypted only once they’re in place.',
  },
  in: {
    title: 'Riley’s in.',
    body: 'Try the buttons: open the chat, raise a hand, see who’s here. Step out when you’re done.',
  },
};

const FIRST_MESSAGES: ChatMessage[] = [
  { id: '1', threadId: 'room', fromName: 'Maya', fromYou: false, body: 'Kettle’s on. Riley said they’re nearly here.', ts: 0 },
  { id: '2', threadId: 'room', fromName: 'Jordan', fromYou: false, body: 'Saved them a seat.', ts: 0 },
];

export function LookInside() {
  const [step, setStep] = useState<Step>('arrive');
  const [round, setRound] = useState(0);
  if (step === 'ended') return <TourEnd onAgain={() => { setStep('arrive'); setRound(r => r + 1); }} />;
  return <TourRoom key={round} step={step} setStep={setStep} />;
}

function TourRoom({ step, setStep }: { step: Step; setStep: (step: Step) => void }) {
  const clock = useCallClock();
  const panels = useRoomPanels();
  const [mic, setMic] = useState(false);
  const [camera, setCamera] = useState(false);
  const [hand, setHand] = useState(false);
  const [more, setMore] = useState(false);
  const [stepOutOpen, setStepOutOpen] = useState(false);
  const [security, setSecurity] = useState<Security>('verified');
  const [epoch, setEpoch] = useState(1);
  const [speaker, setSpeaker] = useState(1);
  const [thread, setThread] = useState<ChatThreadId>('room');
  const [messages, setMessages] = useState<ChatMessage[]>(FIRST_MESSAGES);
  const timers = useRef<number[]>([]);
  const later = (ms: number, run: () => void) => { timers.current.push(window.setTimeout(run, ms)); };
  useEffect(() => () => timers.current.forEach(id => window.clearTimeout(id)), []);

  useEffect(() => { later(KNOCK_AFTER, () => setStep('knock')); }, []);

  const riley = step === 'keys' || step === 'in';
  const seated = riley ? [...SEATED, RILEY] : SEATED;
  const others = seated.filter(p => !p.isYou);
  useEffect(() => {
    const turn = window.setInterval(() => setSpeaker(i => i + 1), SPEAKER_TURN);
    return () => window.clearInterval(turn);
  }, []);
  const speakingId = others[speaker % others.length]?.id;

  const letIn = () => {
    setStep('keys');
    setSecurity('securing');
    later(KEYS_SETTLE, () => {
      setSecurity('verified');
      setEpoch(e => e + 1);
      setStep('in');
    });
  };
  const notNow = () => {
    setStep('waiting');
    panels.open('people');
  };
  const end = () => setStep('ended');

  const knocking = step === 'knock' || step === 'waiting';
  const tiles: LayoutParticipantTile[] = seated.map(p => ({
    id: p.id,
    name: p.name,
    stream: null,
    isLocal: p.isYou,
    isScreen: false,
    role: p.role,
    videoEnabled: false,
    audioEnabled: p.isYou ? mic : null,
    speaking: !p.isYou && p.id === speakingId,
  }));
  const people: WhosHerePerson[] = seated.map(p => ({
    id: p.id,
    name: p.name,
    isYou: p.isYou,
    role: p.role,
    camera: p.isYou && camera ? 'on' : 'resting',
    mic: p.isYou ? (mic ? 'on' : 'resting') : 'on',
    hand: p.isYou && hand,
  }));
  const direct = (id: string) => { setThread(`dm:${id}`); panels.open('chat'); };

  const contents: Record<string, { title: string; count?: number; body: ReactNode }> = {
    people: {
      title: 'Who’s here',
      count: people.length,
      body: (
        <>
          <WaitingRoom
            people={knocking ? [{ key: RILEY.id, name: RILEY.name, busy: false }] : []}
            onAnswer={(_key, answer) => (answer === 'letIn' ? letIn() : notNow())}
          />
          <WhosHere people={people} unnamedLabel="Guest" />
        </>
      ),
    },
    chat: {
      title: 'Chat',
      body: (
        <ChatPanel
          threads={[{ id: 'room', unread: 0 }, ...(thread === 'room' ? [] : [{ id: thread, name: seated.find(p => `dm:${p.id}` === thread)?.name, unread: 0 }])]}
          activeThreadId={thread}
          onSelectThread={setThread}
          messages={messages.filter(m => m.threadId === thread)}
          people={people}
          onStartDirect={direct}
          unnamedLabel="Guest"
          formatTime={() => 'Now'}
          composer={{ onSend: body => setMessages(rows => [...rows, { id: String(rows.length + 1), threadId: thread, fromName: YOU.name, fromYou: true, body, ts: 0 }]) }}
        />
      ),
    },
  };
  const flyouts: FlyoutPanel[] = Object.entries(contents)
    .filter(([id]) => panels.isOpen(id))
    .map(([id, panel]) => ({
      id,
      title: panel.title,
      count: panel.count,
      collapsed: panels.isCollapsed(id),
      onToggleCollapsed: () => panels.toggleCollapsed(id),
      onClose: () => panels.close(id),
      content: panel.body,
    }));

  const words = TOUR[step === 'ended' ? 'in' : step];
  return (
    <RoomFrame
      edition="consumer"
      peopleCount={seated.length}
      roomName="Cedar room"
      meta={`Live · ${clock}`}
      status={<StatusPill security={security} data-epoch={security === 'verified' ? String(epoch) : undefined} />}
      notices={
        <>
          <aside className="li-tour" aria-labelledby="li-tour-title">
            <p className="li-tour-eyebrow">A look inside · nothing here is live</p>
            <div role="status" aria-live="polite">
              <h2 className="li-tour-title" id="li-tour-title">{words.title}</h2>
              <p className="li-tour-body">{words.body}</p>
            </div>
            <p className="li-tour-links">
              <button type="button" className="li-tour-link" onClick={end}>Skip to the end</button>
              <Link className="li-tour-link" to="/">Back to Cloche</Link>
            </p>
          </aside>
          {step === 'knock' ? (
            <div className="host-knock">
              <span>{RILEY.name} is waiting</span>
              <button type="button" className="btn" onClick={letIn}>Let in</button>
              <button type="button" className="btn btn-quiet" onClick={notNow}>Not now</button>
            </div>
          ) : null}
        </>
      }
      stage={
        <div className="latch-legacy-stage">
          <div className="latch-legacy-layout">
            <div className="latch-legacy-layout-body">
              <GalleryView tiles={tiles} onPageChange={() => undefined} onChat={direct} />
            </div>
          </div>
        </div>
      }
      dock={
        <CallDock
          mic={mic}
          camera={camera}
          onToggleMic={() => setMic(!mic)}
          onToggleCamera={() => setCamera(!camera)}
          peopleOpen={panels.isOpen('people')}
          onTogglePeople={() => panels.toggle('people')}
          chatAvailable
          chatOpen={panels.isOpen('chat')}
          onToggleChat={() => panels.toggle('chat')}
          hand={{ raised: hand, onToggle: () => setHand(!hand) }}
          onStepOut={() => setStepOutOpen(true)}
          stepOutChoice={{
            open: stepOutOpen,
            onClose: () => setStepOutOpen(false),
            label: 'Step out',
            content: (
              <>
                <p className="latch-step-out-choice-lede">People are still in the room.</p>
                <button type="button" className="cl-btn cl-btn--compact latch-step-out-choice-go" onClick={end}>End meeting for all</button>
                <button type="button" className="latch-step-out-choice-text" onClick={end}>Step out anyway</button>
                <p className="latch-step-out-choice-note">The room keeps going, but nobody new can be let in while you’re away.</p>
              </>
            ),
          }}
          more={{ open: more, onToggle: () => setMore(!more), items: [{ id: 'people', label: 'Who’s here', onSelect: () => { setMore(false); panels.open('people'); } }] }}
        />
      }
      flyouts={flyouts.length ? <FlyoutStack panels={flyouts} /> : undefined}
    />
  );
}

/** The end of the walkthrough: the doorway page, with the real Pull up a chair. */
function TourEnd({ onAgain }: { onAgain: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  return (
    <DoorwayFrame
      kind="look-inside"
      chip="A look inside"
      eyebrow="Cover closed"
      title={<>Now pull up <DoorAccent>a real chair.</DoorAccent></>}
      titleRef={title}
      lede="When everyone steps out, the room is gone and nothing said in it is kept. A real room works the same way, with real faces."
      art={<DoorDisc mark="cloche" tone="limoncello" label="The Cloche cover, set down on its plate" />}
      panel={
        <>
          <OpenRoom note="Starting a room needs a beta pass for now. Joining one never does: if someone sent you a room link, open it." />
          <p className="door-note"><button type="button" className="li-again" onClick={onAgain}>Walk through again</button></p>
        </>
      }
    />
  );
}
