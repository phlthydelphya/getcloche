import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import '../brand/brand.css';
import '../meeting/room/room.css';
// UI Pass 4: the room on paper, after room.css so it restyles the room in place.
import '../meeting/room/room-lines.css';
import './legacyCall.css';
import {
  CallDock,
  FlyoutStack,
  RoomFrame,
  StatusPill,
  WaitingRoom,
  WhosHere,
  useRoomPanels,
  type FlyoutPanel,
  type RestingState,
  type WhosHerePerson,
} from '../meeting/room';
import { useCallClock } from '../meeting/room/callClock';
import type { RoomMenuAction } from '../meeting/room/RoomMenu';
import { ContentView } from '../meeting/layout/ContentView';
import { GalleryView } from '../meeting/layout/GalleryView';
import { LayoutControls, LayoutMenu } from '../meeting/layout/LayoutControls';
import type { LayoutParticipantTile } from '../meeting/layout/types';
import { attachLayoutBridge, toLayoutFeed } from '../meeting/layout/MeetingLayoutBridge';
import { SpeakerView } from '../meeting/layout/SpeakerView';
import { attachSpeakerFeed } from './speakerFeed';
import { resetSpeaker, routeToSpeaker } from './speakerSink';
import { useCallDevices } from './callDevices';
import { DeviceList } from './DeviceList';
import { copyHostLink, wipeCopiedHostLink } from './hostLinkClipboard';
import { EffectsList } from './EffectsList';
import { effectsSupported } from './cameraEffects';
import { canPickSpeaker } from './preJoinSound';
import { useLayoutStore } from '../meeting/layout/layoutStore';
import type { CallView, LegacyHandle, PreJoinMedia } from './adapter';
import { ChatPanel, type ChatThread } from '../meeting/chat';
import { announceHand, sendDirectMessage, sendGroupMessage, sendHand, sendReaction } from '../meeting/chat/chatBridge';
import { COMPOSER_MAX_CHARS, REACTIONS, type Reaction } from '../meeting/chat/chatEnvelope';
import { useChatStore } from '../meeting/chat/chatStore';
import { useSignalsStore } from '../meeting/signals/signalsStore';
import { SharePanel } from './SharePanel';
import { FloatWindow, canFloat, floatTiles, useFloatWindow, withFloatedFirst, withoutFloated } from '../meeting/room/FloatWindow';

const NOT_READY = { ok: false, reason: 'not-ready' } as const;
/** Backed by mls.test.cjs T1.1/T1.3/T1.4, app.test.cjs A4.1 and chat_test.go G2.1; shown only while verified. */
const CHAT_CLAIM = 'Only the people in this room can read these.';

/** The first row of the share sound list: the captured tab's or window's own sound. */
const SHARE_OWN_SOUND = "The shared tab's own sound";

/** The inputs a share's sound can come from (an OBS output, say). Not the mic in use, which
    would send your voice twice, nor the browser's Default and Communications entries, which
    stand for a real input, usually that mic. */
function shareSoundInputs(mics: readonly MediaDeviceInfo[], micId: string): MediaDeviceInfo[] {
  const inUse = mics.find(d => d.deviceId === (micId || 'default'));
  return mics.filter(d => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    && d.deviceId !== micId && !(inUse?.groupId && d.groupId === inUse.groupId));
}
/** Backed by mls.test.cjs "direct T1-T3", app.test.cjs "direct D1/D4" and direct_test.go; shown only while verified. */
const directClaim = (name: string) => `Only you and ${name} can read these.`;

const resting = (on: boolean | null): RestingState => (on === null ? 'unknown' : on ? 'on' : 'resting');

/**
 * UX-03 wired into the legacy call: app.js publishes the video it shows, and
 * the layouts render it, each stream once.
 */
function LegacyLayout({ view, call, selfName, onChat, actionsFor, float }: {
  view: CallView;
  call: LegacyRoomProps['call'];
  /** The name typed on Getting ready: the call calls a host "Host", their own tile says this. */
  selfName?: string;
  onChat: (id: string) => void;
  actionsFor: (tile: LayoutParticipantTile) => RoomMenuAction[];
  /** MW-1: the float window, where the browser can float one. */
  float?: ReturnType<typeof useFloatWindow>;
}) {
  const bridge = useMemo(() => attachLayoutBridge(), []);
  useEffect(() => () => bridge.detach(), [bridge]);
  useEffect(() => {
    bridge.update(view);
  }, [bridge, view]);
  const speakerFeed = useMemo(() => attachSpeakerFeed(), []);
  useEffect(() => () => speakerFeed.detach(), [speakerFeed]);
  useEffect(() => {
    speakerFeed.update(view);
  }, [speakerFeed, view]);
  const mode = useLayoutStore((state) => state.mode);
  const setPage = useLayoutStore(state => state.setGalleryPage);
  const pinParticipant = useLayoutStore((state) => state.pinParticipant);
  const pinnedIds = useLayoutStore((state) => state.pinnedIds);
  // Slice 7: the tiles on show go to the call, which tells a pooled bridge what to send.
  const shownIds = useLayoutStore((state) => state.shownIds);
  // The layout reports the stage and thumbnails at their own heights.
  const bridgeHints = useLayoutStore((state) => state.bridgeHints);
  const roomFeed = useMemo(() => {
    const people = selfName ? view.people.map(person => (person.isYou ? { ...person, name: selfName } : person)) : view.people;
    return toLayoutFeed({ ...view, people }, undefined, pinnedIds);
  }, [view, pinnedIds, selfName]);
  // MW-1: what the float window shows leaves the room's stage (owner, 2026-12-03). The floated
  // tiles go to the bridge first, so they always get video; the stage reports the rest itself.
  const floatOpen = float?.open === true;
  const activeSpeakerId = useLayoutStore(state => (floatOpen ? state.activeSpeakerId : null));
  const shareChoice = useLayoutStore(state => (floatOpen ? state.shareChoice : null));
  const floated = useMemo(() => (floatOpen ? floatTiles(roomFeed, activeSpeakerId, shareChoice) : []), [floatOpen, roomFeed, activeSpeakerId, shareChoice]);
  const floatedKey = floated.map(tile => tile.id).join(' ');
  const feed = useMemo(() => withoutFloated(roomFeed, floated), [roomFeed, floatedKey]);
  useEffect(() => {
    call.current?.setVisibleTiles?.(withFloatedFirst(shownIds, floated), bridgeHints ?? undefined);
  }, [call, shownIds, bridgeHints, floatedKey]);

  // D3: only the host's tiles get Spotlight; the server refuses anyone else (C2).
  const isHost = view.role === 'host';
  const onSpotlight = isHost ? (id: string, on: boolean) => call.current?.spotlight?.(id, on) : undefined;
  const tools = { onPin: pinParticipant, onSpotlight, onChat, actionsFor };
  let body;
  if (mode === 'content' && feed.screen) {
    body = <ContentView tiles={feed.tiles} screens={feed.screens} onPageChange={setPage} {...tools} />;
  } else if (mode === 'speaker' || mode === 'multi-speaker') {
    body = <SpeakerView tiles={feed.tiles} onPageChange={setPage} {...tools} />;
  } else {
    body = <GalleryView tiles={feed.tiles} dynamic={mode === 'dynamic'} onPageChange={setPage} {...tools} />;
  }
  return (
    <div className="latch-legacy-layout">
      <LayoutControls
        isHost={isHost}
        tiles={roomFeed.tiles}
        onClearSpotlight={isHost ? () => call.current?.clearSpotlight?.() : undefined}
      />
      <div className="latch-legacy-layout-body">{body}</div>
      {float ? (
        <FloatWindow
          host={float}
          tiles={floated}
          mic={view.mic ?? false}
          camera={view.camera ?? false}
          micDisabled={view.mic === null}
          cameraDisabled={view.camera === null}
          onToggleMic={() => call.current?.setMic(!view.mic)}
          onToggleCamera={() => call.current?.setCamera(!view.camera)}
        />
      ) : null}
    </div>
  );
}

export type LegacyRoomProps = {
  roomId: string;
  view: CallView;
  secretText: string | null;
  /** Room redesign R2: the room's name from the link or the host's Getting ready; '' for none. */
  roomName?: string;
  panels: ReturnType<typeof useRoomPanels>;
  /** The element app.js fills with the legacy markup. */
  callRef: RefObject<HTMLDivElement | null>;
  call: RefObject<LegacyHandle | null>;
  /** The name typed on Getting ready. The call labels a host "Host"; their own row shows this. */
  selfName?: string;
  /** The speaker chosen on Getting ready; the call's audio plays through it. */
  speakerId?: string;
  /** Slice 1: the camera, mic and effects Getting ready handed over; the dock's arrows start there. */
  media?: Pick<PreJoinMedia, 'cameraId' | 'micId' | 'effects' | 'pipeline' | 'cameraTrack'>;
  /** Host reclaim: the host's own link (password and host pass in its #fragment), for Copy host
      link. Only the host gets one, and it is never shown on screen. */
  hostLink?: string | null;
};

/** The room once the call is ready: the frame, the pill, the dock and the panels. */
export function LegacyRoom({ roomId, view, secretText, roomName = '', panels, callRef, call, selfName, speakerId = '', media, hostLink = null }: LegacyRoomProps) {
  const clock = useCallClock();
  const devices = useCallDevices(call, view.localStream ?? null, { ...media, speakerId });
  const speaker = devices.speakerId;
  const routed = useRef(false);
  useEffect(() => {
    const container = callRef.current;
    if (!container) return undefined;
    // Back to the default mid-call: the audio already playing is pointed back at it.
    if (!speaker) {
      if (routed.current) resetSpeaker(container);
      routed.current = false;
      return undefined;
    }
    routed.current = true;
    return routeToSpeaker(container, speaker);
  }, [callRef, speaker]);
  const [deviceOpen, setDeviceOpen] = useState<'mic' | 'camera' | 'share' | null>(null);
  const speakerChoice = canPickSpeaker();
  const [canEffects] = useState(effectsSupported);
  const openDevices = (which: 'mic' | 'camera' | 'share') => () => setDeviceOpen(open => (open === which ? null : which));
  const [moreOpen, setMoreOpen] = useState(false);
  // F-a: the host and members in the group only. Q3 opened the panel only from More; since
  // 2026-12-04 the header's Share this room opens it too, as on the Room board.
  const canShare = view.canInvite && secretText !== null;
  // Review Focus #4: losing the right to share closes the panel and the popout, so re-admission can't bring them back.
  useEffect(() => {
    if (canShare) return;
    panels.close('invite');
  }, [canShare]);

  // Slice 3: chat, hands and reactions, all sealed with MLS and kept in memory only.
  const send = (bytes: Uint8Array) => call.current?.sendChat?.(bytes) ?? NOT_READY;
  const sendDirect = (peerId: string, bytes: Uint8Array) => call.current?.sendDirect?.(peerId, bytes) ?? NOT_READY;
  const chatMessages = useChatStore(s => s.messages);
  const chatUnread = useChatStore(s => s.unread);
  // Direct chats: a thread per person, in memory only, readable after they leave.
  const activeThread = useChatStore(s => s.active);
  const directs = useChatStore(s => s.directs);
  const threadUnread = useChatStore(s => s.threadUnread);
  const roomTab = panels.activeId === 'chat' || !panels.isOpen('people') ? 'chat' : 'people';
  const roomPanelOpen = panels.isOpen('people') || panels.isOpen('chat');
  const chatOpen = roomPanelOpen && roomTab === 'chat';
  const selectRoomTab = (tab: 'people' | 'chat') => {
    panels.close(tab === 'chat' ? 'people' : 'chat');
    panels.open(tab);
  };
  const closeRoomPanel = () => {
    panels.close('people');
    panels.close('chat');
  };
  const toggleRoomTab = (tab: 'people' | 'chat') => {
    if (roomPanelOpen && roomTab === tab) closeRoomPanel();
    else selectRoomTab(tab);
  };
  const [copyStatus, setCopyStatus] = useState('');
  const copyRoomLink = async () => {
    try {
      await navigator.clipboard.writeText(new URL('/' + roomId, window.location.origin).href);
      setCopyStatus('Link copied.');
    } catch {
      setCopyStatus('Couldn’t copy the link.');
    }
  };
  const chatVisible = chatOpen && !panels.isCollapsed('chat');
  useEffect(() => {
    useChatStore.getState().setOpen(chatVisible);
  }, [chatVisible]);
  const chatReady = view.security === 'verified' && view.ended === null;
  const selfId = view.people.find(person => person.isYou)?.id;
  // The host's roster name is the role word "Host" (app.js roster), so the host sends only the name typed on Getting ready.
  const chatName = view.role === 'host' ? selfName : (selfName ?? view.people.find(person => person.isYou)?.name);
  const raised = useSignalsStore(s => s.raised);
  const hands = useSignalsStore(s => s.hands);
  const [reactOpen, setReactOpen] = useState(false);
  // A new epoch means a commit landed: someone just let in can't read a hand sealed before it.
  useEffect(() => {
    if (chatReady) announceHand(send);
  }, [view.epoch, chatReady]);
  const roster = view.people.map(person => person.id).join(' ');
  useEffect(() => {
    useSignalsStore.getState().keepOnly(view.people.map(person => person.id));
  }, [roster]);
  // Slice 6: a moderator turned guest chat off, and this member is a guest.
  const guestChatOff = view.guestChatDisabled === true && view.role !== 'host' && view.cohost !== true;
  const chatPeople = view.people.map(person => ({ id: person.id, name: person.name, isYou: person.isYou }));
  // Someone who left keeps the name their messages came with.
  const nameOf = (id: string) =>
    view.people.find(person => person.id === id)?.name ??
    chatMessages.find(message => message.threadId === `dm:${id}` && message.fromName !== undefined)?.fromName;
  // A clientId lasts one visit, so someone who left never comes back under it: their thread stays
  // readable and stops taking messages.
  const peerHere = (id: string) => view.people.some(person => person.id === id && !person.isYou);
  const chatThreads: ChatThread[] = [
    { id: 'room', unread: threadUnread.room ?? 0 },
    ...directs.map(id => {
      const name = nameOf(id);
      return { id: `dm:${id}` as const, unread: threadUnread[`dm:${id}`] ?? 0, ...(name !== undefined ? { name } : {}) };
    }),
  ];
  const activePeer = activeThread === 'room' ? null : activeThread.slice('dm:'.length);
  const peerGone = activePeer !== null && !peerHere(activePeer);
  const activeName = activePeer === null ? '' : (nameOf(activePeer) ?? 'Guest');
  const chatContent = (
    <>
      {chatReady ? <p className="latch-chat-claim">{activePeer === null ? CHAT_CLAIM : directClaim(activeName)}</p> : null}
      <ChatPanel
        threads={chatThreads}
        activeThreadId={activeThread}
        onSelectThread={id => useChatStore.getState().setActive(id)}
        messages={chatMessages.filter(message => message.threadId === activeThread)}
        people={chatPeople}
        onStartDirect={id => useChatStore.getState().startDirect(id)}
        unnamedLabel="Guest"
        composer={{
          onSend: body => {
            if (activePeer === null) sendGroupMessage(body, chatName, send);
            else sendDirectMessage(activePeer, body, sendDirect);
          },
          disabled: !chatReady || guestChatOff || peerGone,
          disabledNote: guestChatOff
            ? 'The host turned off chat for guests.'
            : peerGone && chatReady
              ? 'They’ve left the room.'
              : 'Chat opens once your connection is secured.',
          maxLength: COMPOSER_MAX_CHARS,
        }}
      />
    </>
  );

  // Slice 4: host and co-host controls, only those this member's role allows. The server
  // refuses anyone else, and nobody may mute or remove the host.
  const isHost = view.role === 'host';
  const canModerate = isHost || view.cohost === true;
  const [confirmEnd, setConfirmEnd] = useState(false);
  useEffect(() => {
    if (!isHost) setConfirmEnd(false);
  }, [isHost]);
  // Host Step out guard: the host's Step out always asks first (owner, 2026-12-04): End meeting
  // for all, or step out. Ending wipes the copied host link. With people in the room, stepping
  // out anyway leaves it running without a host to let anyone new in; alone, stepping out closes
  // it (the server deletes an empty room), so there is no host link to keep.
  const endForAll = () => {
    wipeCopiedHostLink();
    call.current?.endMeeting?.();
  };
  const [hostLinkNote, setHostLinkNote] = useState('');
  // A note for a pick in More, which closes before its result is known; it fades after a while.
  const [menuNote, setMenuNote] = useState('');
  useEffect(() => {
    if (!menuNote) return undefined;
    const timer = setTimeout(() => setMenuNote(''), 6000);
    return () => clearTimeout(timer);
  }, [menuNote]);
  const copyHost = async (fromMenu = false) => {
    if (!hostLink) return;
    const note = (await copyHostLink(hostLink)) ? 'Host link copied. It opens this room as host, so keep it to yourself.' : 'Couldn’t copy the host link.';
    setHostLinkNote(note);
    setCopyStatus(note);
    if (fromMenu) setMenuNote(note);
  };
  const othersHere = view.people.some(person => !person.isYou);
  const [stepOutOpen, setStepOutOpen] = useState(false);
  useEffect(() => {
    if (!isHost) setStepOutOpen(false);
  }, [isHost]);
  useEffect(() => {
    if (!stepOutOpen) setHostLinkNote('');
  }, [stepOutOpen]);
  const stepOutChoice = isHost
    ? {
        open: stepOutOpen,
        onClose: () => setStepOutOpen(false),
        label: 'Step out',
        content: (
          <>
            <p className="latch-step-out-choice-lede">{othersHere ? 'People are still in the room.' : 'You’re the only one here.'}</p>
            <button type="button" className="cl-btn cl-btn--compact latch-step-out-choice-go" onClick={endForAll}>End meeting for all</button>
            <button type="button" className="latch-step-out-choice-text" onClick={() => call.current?.stepOut()}>{othersHere ? 'Step out anyway' : 'Step out'}</button>
            <p className="latch-step-out-choice-note">
              {othersHere ? 'The room keeps going, but nobody new can be let in while you’re away.' : 'With nobody else here, the room closes when you step out.'}
            </p>
            {hostLink && othersHere ? (
              <>
                <hr />
                <button type="button" className="latch-step-out-choice-text" onClick={() => void copyHost()}>Copy host link</button>
                <p className="latch-step-out-choice-note" role="status">{hostLinkNote || 'Opens this room as host again later. Keep it to yourself.'}</p>
              </>
            ) : null}
          </>
        ),
      }
    : undefined;
  const actionsForPerson = (person: WhosHerePerson): RoomMenuAction[] => {
    if (!canModerate || person.isYou || person.role === 'host') return [];
    const actions: RoomMenuAction[] = [];
    if (isHost) {
      actions.push(
        person.role === 'cohost'
          ? { id: 'demote', label: 'Remove co-host', onSelect: () => call.current?.setCohost?.(person.id, false) }
          : { id: 'promote', label: 'Make co-host', onSelect: () => call.current?.setCohost?.(person.id, true) },
      );
    }
    if (isHost && view.multiPin?.all !== true) {
      const granted = (view.grants ?? []).includes(person.id);
      actions.push({ id: 'multi-pin', label: 'Can pin up to 9', checked: granted, onSelect: () => call.current?.grantMultiPin?.(person.id, !granted) });
    }
    actions.push({ id: 'mute', label: 'Rest their mic', onSelect: () => call.current?.muteParticipant?.(person.id) });
    actions.push({ id: 'send-to-waiting', label: 'Back to the door', onSelect: () => call.current?.sendToWaiting?.(person.id) });
    actions.push({ id: 'remove', label: 'See them out', danger: true, onSelect: () => call.current?.removeParticipant?.(person.id) });
    return actions;
  };
  const hostRoomActions: RoomMenuAction[] = [
    ...(hostLink ? [{ id: 'copy-host-link', label: 'Copy host link', onSelect: () => void copyHost(true) }] : []),
    { id: 'lock', label: view.locked ? 'Unlock room' : 'Lock room', onSelect: () => call.current?.lockRoom?.(!view.locked) },
    ...(confirmEnd
      ? [
          { id: 'end-confirm', label: 'Yes, end for everyone', danger: true, onSelect: () => { setConfirmEnd(false); endForAll(); } },
          { id: 'end-cancel', label: 'Keep the meeting going', onSelect: () => setConfirmEnd(false) },
        ]
      // The menu closes on every pick; this one opens it again on its own confirm.
      : [{ id: 'end', label: 'End meeting for all', danger: true, onSelect: () => { setConfirmEnd(true); setMoreOpen(true); } }]),
  ];
  // The host's pin setting, a toggle in More; who else may pin is on each person's menu.
  const pinAction: RoomMenuAction[] = isHost && view.multiPin
    ? [{ id: 'multi-pin-all', label: 'Everyone can pin up to 9', checked: view.multiPin.all, onSelect: () => call.current?.setMultiPinAll?.(!view.multiPin?.all) }]
    : [];
  // Slice 6: the host and co-hosts turn guest screen share and guest chat off or back on.
  const guestActions: RoomMenuAction[] = [
    {
      id: 'guest-share',
      label: view.guestShareDisabled ? 'Allow guests to share screens' : 'Stop guests sharing screens',
      onSelect: () => call.current?.setGuestShareDisabled?.(!view.guestShareDisabled),
    },
    {
      id: 'guest-chat',
      label: view.guestChatDisabled ? 'Allow guests to chat' : 'Stop guests chatting',
      onSelect: () => call.current?.setGuestChatDisabled?.(!view.guestChatDisabled),
    },
  ];
  const roomActions: RoomMenuAction[] = canModerate
    ? [
        { id: 'mute-all', label: 'Mute all', onSelect: () => call.current?.muteAll?.() },
        ...guestActions,
        ...pinAction,
        ...(isHost ? hostRoomActions : []),
      ]
    : [];
  // More: Share this room, then the host and co-host tools (moved here from the chat panel). On a
  // narrow stage the dock puts its own moved controls first, and it closes More when it is empty.
  const moreItems: RoomMenuAction[] = [
    ...(canShare ? [{ id: 'invite', label: 'Share this room', onSelect: () => panels.open('invite') }] : []),
    ...roomActions,
  ];
  // A pending End meeting confirm lasts only while More stays open.
  useEffect(() => {
    if (!moreOpen) setConfirmEnd(false);
  }, [moreOpen]);

  // Room redesign R6: a tile's Hide is undone here too, with Show. Local to this device only.
  const hiddenIds = useLayoutStore(state => state.hiddenIds);
  const toggleHidden = useLayoutStore(state => state.toggleHidden);
  const tileActions = (tile: LayoutParticipantTile): RoomMenuAction[] => {
    const person = view.people.find(p => p.id === tile.id);
    return person ? actionsForPerson({ ...person, camera: 'unknown', mic: 'unknown' }) : [];
  };
  const peopleContent = (
    <>
      {canModerate ? (
        <WaitingRoom
          people={view.waiting}
          onAnswer={(key, answer) => call.current?.answerKnock(key, answer)}
          onAdmitAll={() => call.current?.admitAll?.()}
          canDelay={isHost}
        />
      ) : null}
      <WhosHere
        people={view.people.map(person => ({
          ...person,
          name: person.isYou && selfName ? selfName : person.name,
          camera: resting(person.isYou ? view.camera : person.camera ?? null),
          mic: resting(person.isYou ? view.mic : person.mic ?? null),
          hand: person.isYou ? raised : hands[person.id] === true,
          hidden: hiddenIds.includes(person.id),
        }))}
        onShow={toggleHidden}
        unnamedLabel="Guest"
        actionsForPerson={canModerate ? actionsForPerson : undefined}
      />
    </>
  );
  const roomPanel: FlyoutPanel[] = roomPanelOpen ? [{
    key: 'room-conversation',
    id: roomTab,
    title: chatOpen ? 'Chat' : 'Who’s here',
    count: chatOpen ? undefined : view.people.length,
    collapsed: panels.isCollapsed(roomTab),
    onToggleCollapsed: () => panels.toggleCollapsed(roomTab),
    onClose: closeRoomPanel,
    tools: (
      <div className="cloche-room-panel-chips" role="group" aria-label="Room panel views">
        <button type="button" aria-pressed={!chatOpen} onClick={() => selectRoomTab('people')}>People</button>
        <button type="button" aria-label="Show Chat" aria-pressed={chatOpen} onClick={() => selectRoomTab('chat')}>
          Chat{chatUnread > 0 ? ` · ${chatUnread}` : ''}
        </button>
      </div>
    ),
    content: (
      <>
        {chatOpen ? chatContent : peopleContent}
      </>
    ),
    footer: (
      <div className="cloche-room-panel-footer">
        <p>When everyone steps out, the room is gone.</p>
        {canShare ? <button type="button" onClick={() => void copyRoomLink()}>Copy link</button> : null}
        {canShare ? <span role="status">{copyStatus}</span> : null}
      </div>
    ),
  }] : [];
  const invite: FlyoutPanel[] =
    canShare && panels.isOpen('invite')
      ? [
          {
            id: 'invite',
            title: 'Share this room',
            collapsed: panels.isCollapsed('invite'),
            onToggleCollapsed: () => panels.toggleCollapsed('invite'),
            onClose: () => panels.close('invite'),
            content: <SharePanel roomId={roomId} secretText={secretText} roomName={roomName} hostControls={view.role === 'host'} />,
          },
        ]
      : [];
  const flyouts = [...roomPanel, ...invite];
  // The shares on show, for the header Layout menu's switcher (two shares at once).
  const layoutShares = toLayoutFeed(view).tiles.filter(tile => tile.isScreen);
  // MW-1: the float window, a small copy of the stage over other apps (Document Picture-in-
  // Picture). Leaving, stepping out, being removed and the meeting's end all unmount the room,
  // and the window with it.
  const [floatable] = useState(canFloat);
  const float = useFloatWindow();
  // Sent to the waiting room, or held at the host-pass door, the room is behind a door: so is
  // its float window.
  const behindDoor = (view.knock ?? null) !== null || view.hostPass === true;
  useEffect(() => {
    if (behindDoor && float.isOpen()) float.close();
  }, [behindDoor]);
  const floatOption = floatable && !behindDoor ? { open: float.open, blocked: float.blocked, onToggle: float.toggle } : undefined;

  // #notices and the legacy container are React's empty elements; app.js fills them.
  return (
    <RoomFrame
      share={canShare ? { open: panels.isOpen('invite'), onToggle: () => panels.toggle('invite') } : undefined}
      edition="consumer"
      peopleCount={view.people.length}
      roomName={roomName}
      roomCode={roomId}
      views={<LayoutMenu shares={layoutShares} float={floatOption} />}
      meta={`Live · ${clock}`}
      status={
        <StatusPill
          security={view.security}
          data-epoch={view.security === 'verified' && view.epoch !== null ? String(view.epoch) : undefined}
          verify={view.verify ?? null}
          verifyAsk={view.verifyAsk ?? null}
          onAskVerify={isHost ? () => call.current?.askVerify?.() : undefined}
        />
      }
      notices={
        <>
          <div id="notices" className="latch-legacy-notices" />
          {view.notice ? <p className="latch-moderation-notice" role="status">{view.notice}</p> : null}
          {menuNote ? <p className="latch-moderation-notice" role="status">{menuNote}</p> : null}
        </>
      }
      stage={
        <div className="latch-legacy-stage">
          <div ref={callRef} className="legacy-call" />
          <LegacyLayout view={view} call={call} selfName={selfName} onChat={id => { useChatStore.getState().startDirect(id); selectRoomTab('chat'); }} actionsFor={tileActions} float={floatable ? float : undefined} />
        </div>
      }
      dock={
        <CallDock
          mic={view.mic ?? false}
          camera={view.camera ?? false}
          micDisabled={view.mic === null}
          cameraDisabled={view.camera === null}
          onToggleMic={() => call.current?.setMic(!view.mic)}
          onToggleCamera={() => call.current?.setCamera(!view.camera)}
          peopleOpen={roomPanelOpen && !chatOpen}
          onTogglePeople={() => toggleRoomTab('people')}
          chatAvailable
          chatOpen={chatOpen}
          chatUnread={chatUnread}
          onToggleChat={() => toggleRoomTab('chat')}
          hand={chatReady ? { raised, onToggle: () => void sendHand(!raised, send) } : undefined}
          reactions={
            chatReady && selfId
              ? {
                  open: reactOpen,
                  onToggle: () => setReactOpen(open => !open),
                  options: REACTIONS,
                  onPick: emoji => void sendReaction(emoji as Reaction, selfId, send),
                }
              : undefined
          }
          share={
            view.share
              ? {
                  active: view.share.sharing || view.share.pending,
                  onToggle: () => (view.share?.sharing ? call.current?.stopSharing?.() : call.current?.shareScreen?.()),
                  disabled: view.share.blocked === true && !view.share.sharing,
                  disabledNote: 'The host turned off screen sharing for guests.',
                }
              : undefined
          }
          onStepOut={() => (isHost ? setStepOutOpen(true) : call.current?.stepOut())}
          stepOutChoice={stepOutChoice}
          stepOutProps={{ id: 'leave' }}
          devices={{
            mic: {
              label: speakerChoice ? 'Choose mic and speaker' : 'Choose a mic',
              open: deviceOpen === 'mic',
              onToggle: openDevices('mic'),
              content: (
                <>
                  <DeviceList name="latch-call-mic" label="Microphone" devices={devices.mics} selected={devices.micId}
                    fallback="Default microphone" disabled={view.mic === null} onPick={id => void devices.switchDevice('audio', id)} />
                  {speakerChoice ? (
                    <>
                      <hr />
                      <DeviceList name="latch-call-speaker" label="Speaker" devices={devices.speakers} selected={speaker}
                        fallback="Default speaker" disabled={false} onPick={devices.pickSpeaker} />
                    </>
                  ) : null}
                </>
              ),
            },
            ...(view.share && !view.share.blocked ? {
              share: {
                label: 'Choose share sound',
                open: deviceOpen === 'share',
                onToggle: openDevices('share'),
                content: (
                  <>
                    <DeviceList name="latch-call-share-sound" label="Share sound from" selected={view.share.soundId ?? ''}
                      devices={[{ deviceId: '', label: SHARE_OWN_SOUND } as MediaDeviceInfo, ...shareSoundInputs(devices.mics, devices.micId)]}
                      fallback={SHARE_OWN_SOUND} disabled={false} onPick={id => call.current?.setShareSound?.(id)} />
                    <p className="latch-dock-devices-note">
                      Pick an input that carries only the app's sound, such as OBS. Never one that plays this call:
                      everyone would hear themselves.
                    </p>
                  </>
                ),
              },
            } : {}),
            camera: {
              label: 'Choose a camera',
              open: deviceOpen === 'camera',
              onToggle: openDevices('camera'),
              content: (
                <>
                  <DeviceList name="latch-call-camera" label="Camera" devices={devices.cameras} selected={devices.cameraId}
                    fallback="Default camera" disabled={view.camera === null} onPick={id => void devices.switchDevice('video', id)} />
                  {canEffects ? (
                    <>
                      <hr />
                      <EffectsList effects={devices.effects} disabled={view.camera === null} onChange={devices.setEffects} />
                    </>
                  ) : null}
                </>
              ),
            },
          }}
          more={{
            open: moreOpen,
            onToggle: () => setMoreOpen(open => !open),
            items: moreItems,
          }}
        />
      }
      flyouts={flyouts.length ? <FlyoutStack panels={flyouts} /> : undefined}
    />
  );
}
