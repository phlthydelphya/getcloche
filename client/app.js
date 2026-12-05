import { createMlsClient, b64encode, b64decode } from './mls.js';

const $ = id => document.getElementById(id);
const enc = new TextEncoder();
const dec = new TextDecoder();
const state = {
  ws: null, pc: null, mls: null, authority: null, localStream: null, media: null,
  roomId: '', groupId: null, clientId: '', admin: '', token: '',
  members: new Set(), inGroup: false, lastSeq: 0, sentCommits: new Set(), unverified: false, hostDeparted: false,
  pending: new Map(), preGroup: [], remoteTiles: new Map(), forkedSenders: new Set(),
  generation: 0, guest: null, host: null,
  view: null, security: 'securing', epoch: null, ended: null,
  shareSlots: 0, sharePending: false, share: null, shareRefused: null, browser: null,
  // The input the sharer picked for the share's sound (an OBS output, say); '' is the
  // shared tab's or window's own sound. This page only: nothing is stored.
  shareSoundId: '',
  sharers: new Set(), shareAudio: new Map(),
  directives: freshDirectives(),
  chat: { listener: null, pending: [], nextRef: 0, foreignCommits: 0 },
  dm: freshDm(), // direct chats: peer clientId -> two-person pair group (see sendDirect)
  // Owner ruling 2026-11-22: what each member says of itself in the group, sealed like a hand.
  // `names` are the names the host let people in with, as only the host may say them; `cameras`
  // and `mics` are each member's camera and mic on or off. Memory only, for this call. `refs` are our own
  // announcements still waiting for their echo; `timer` is a retry after the server refused one.
  peers: { names: new Map(), cameras: new Map(), mics: new Map(), refs: new Set(), timer: null },
  // Visible encryption v1: this epoch's comparison code, and the host's latest ask to compare.
  verify: null, verifyAsk: null, verifyRefs: new Set(), verifySeq: 0,
  notice: null,
  cohostWaiting: new Map(), // Slice 5: a co-host's copy of the waiting room, knockId hex -> { clientId, name, busy }
  pool: freshPool(), // Slice 7: pooled receive slots (every server since Slice 8)
};

function log(msg) {
  const el = $('log');
  el.textContent = (el.textContent + `${new Date().toLocaleTimeString()}  ${msg}\n`).slice(-16000);
}

function send(msg) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) throw new Error('signaling disconnected');
  state.ws.send(JSON.stringify(msg));
  if (msg.type === 'ready') state.readySent = true;
  // Our own commits are already merged locally; their echo is recognised by its
  // bytes, never by the server-written `from` (S2).
  if (msg.type === 'mls-commit') state.sentCommits.add(msg.data);
}

function sessionStillActive(generation) {
  if (generation !== state.generation) throw new Error('session ended');
}

// CALL-01: the React room renders only what is published here. It carries
// states and the names guests knocked with, never a reason, key or address.
function localEnabled(kind) {
  const track = state.localStream?.getTracks().find(t => t.kind === kind);
  return track ? track.enabled : null;
}

// Slice 4: who may moderate, as the server last told this client: the host it
// named, and the co-hosts the host promoted.
function isModerator(id) {
  const d = state.directives;
  return !!d && typeof id === 'string' && !!id && (id === d.host || d.cohosts.ids.includes(id));
}
// Slice 6: a moderator turned this kind ('guestShare' or 'guestChat') off for
// guests, and this member is a guest: neither the host nor a co-host.
function guestRestricted(kind) {
  return !state.host && !isModerator(state.clientId) && state.directives?.[kind]?.on === true;
}
function roleOf(id) {
  if (id && id === state.directives?.host) return 'host';
  return state.directives?.cohosts.ids.includes(id) ? 'cohost' : 'guest';
}

function roster() {
  const self = { id: state.clientId, name: state.host ? 'Host' : (state.guest?.name || undefined), isYou: true,
    role: state.host ? 'host' : roleOf(state.clientId) };
  if (state.guest && !state.inGroup) return [self];
  const others = [...state.members].filter(id => id !== state.clientId)
    .map(id => ({ id, name: state.host?.names.get(id) ?? state.peers.names.get(id), isYou: false, role: roleOf(id),
      ...(state.peers.cameras.has(id) ? { camera: state.peers.cameras.get(id) } : {}),
      ...(state.peers.mics.has(id) ? { mic: state.peers.mics.get(id) } : {}) }));
  return [self, ...others];
}

function waitingRoom() {
  if (!state.host) {
    // Slice 5: a co-host lists the knocks the server shows it, to relay answers to the host.
    if (!isModerator(state.clientId)) return [];
    return [...state.cohostWaiting].map(([key, p]) => ({ key, name: p.name, busy: p.busy, ...(p.returning ? { returning: true } : {}) }));
  }
  return [...state.host.prompts].map(([key, p]) => ({ key, name: p.name, busy: p.busy, ...(p.retry ? { retry: p.retry } : {}), ...(p.returning ? { returning: true } : {}) }));
}

function publish() {
  state.view?.({
    role: state.host ? 'host' : state.guest ? 'guest' : null,
    // F-a (owner 21:39): only the host and members in the group may share the room.
    canInvite: !!state.host || !!(state.guest && state.inGroup),
    security: state.security, epoch: state.epoch, ended: state.ended,
    verify: state.verify, verifyAsk: state.verifyAsk,
    mic: localEnabled('audio'), camera: localEnabled('video'),
    people: roster(), waiting: waitingRoom(), share: shareView(),
    tiles: videoTiles(), audioTiles: audioTiles(), localStream: state.localStream ?? null,
    // Pooled video can be off while its owner is still sharing. Keep those choices in the layout.
    remoteShareIds: state.pool.pageSent
      ? [...state.sharers].filter(id => id !== state.clientId && state.members.has(id))
      : undefined,
    // The sharer's own share (video only, muted), so its own layout knows a share is on.
    localShare: state.share?.preview?.srcObject ?? null,
    spotlight: state.directives?.host ? { ids: state.directives.spotlight.ids, seq: state.directives.spotlight.seq } : null,
    multiPin: state.directives && state.directives.all.on !== null ? { all: state.directives.all.on, granted: state.directives.mine.on } : null,
    grants: state.host && state.directives?.host ? [...state.directives.grants.ids] : null,
    // Slice 4: this member's co-host role, the room lock, and a brief moderation notice.
    cohost: !state.host && !!state.directives?.cohosts.ids.includes(state.clientId),
    locked: state.directives?.locked.on === true,
    // Slice 6: a moderator turned guest screen share or guest chat off.
    guestShareDisabled: state.directives?.guestShare.on === true,
    guestChatDisabled: state.directives?.guestChat.on === true,
    notice: state.notice ?? null,
    // UI Pass 2: a guest's knock is out and unanswered; the waiting screen shows the status line.
    knock: state.guest && !state.inGroup && state.guest.knocking ? { note: state.guest.status ?? '' } : null,
    // Host reclaim: this tab holds the host pass outside the group.
    hostPass: !!state.host?.pass,
  });
}

// UX-01 pin/spotlight §2-§3: the host-held room state, as the server last told
// this client. Each part keeps the seq it came with, and an older or repeated
// seq is ignored. `host` is who may direct (kit M4). The server names it in the
// snapshot at joined or the Welcome; host-departed takes it away. Until the
// server has said, nothing is published: the toggle is never our own default.
function freshDirectives() {
  return { host: null, spotlight: { ids: [], seq: 0 }, all: { on: null, seq: 0 }, mine: { on: false, seq: 0 },
    grants: { ids: [], seq: 0 }, cohosts: { ids: [], seq: 0 }, locked: { on: false, seq: 0 },
    guestShare: { on: false, seq: 0 }, guestChat: { on: false, seq: 0 } };
}

const directiveIds = ids => (Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []);

function applyDirectiveState(s) {
  const d = state.directives;
  if (!d || !s || typeof s !== 'object' || !Number.isSafeInteger(s.seq) || s.seq < 0) return;
  if (typeof s.host === 'string' && s.host) d.host = s.host;
  if (s.seq >= d.spotlight.seq) d.spotlight = { ids: directiveIds(s.spotlight), seq: s.seq };
  if (d.all.on === null || s.seq >= d.all.seq) d.all = { on: s.multiPinAll === true, seq: s.seq };
  if (s.seq >= d.mine.seq) d.mine = { on: s.multiPin === true, seq: s.seq };
  // The server lists every grant in the host's own snapshot only (6b, G-1); an
  // absent list there means nobody holds one.
  if (s.host === state.clientId && s.seq >= d.grants.seq) d.grants = { ids: directiveIds(s.grants), seq: s.seq };
  if (s.seq >= d.cohosts.seq) d.cohosts = { ids: directiveIds(s.cohosts), seq: s.seq };
  if (s.seq >= d.locked.seq) d.locked = { on: s.locked === true, seq: s.seq };
  if (s.seq >= d.guestShare.seq) d.guestShare = { on: s.guestShareDisabled === true, seq: s.seq };
  if (s.seq >= d.guestChat.seq) d.guestChat = { on: s.guestChatDisabled === true, seq: s.seq };
  publish();
}

function onHostDirective(msg) {
  const d = state.directives;
  const dir = msg.directive;
  // Slice 4: the host or a co-host asks this client to mute. The mic is ours,
  // so this client turns it off; the server holds no mute state.
  if (d && dir && (dir.action === 'mute_participant' || dir.action === 'mute_all')) {
    if (msg.from !== state.clientId && isModerator(msg.from)) mutedByModerator();
    return;
  }
  // Slice 5: a co-host's answer to a knock, relayed by the server. Only the
  // host's client acts, through its own prompt, so the Add, the Welcome and the
  // tagged decision stay the host's.
  if (d && dir && (dir.action === 'admit_guest' || dir.action === 'deny_guest' || dir.action === 'admit_all')) {
    if (state.host && msg.from !== state.clientId && isModerator(msg.from)) relayedAnswer(dir);
    return;
  }
  // Slice 6: the host or a co-host turned guest share or guest chat off or back
  // on. The server has already ended a guest's live share (share-state).
  if (d && dir && (dir.action === 'disable_guest_share' || dir.action === 'disable_guest_chat')) {
    if (!isModerator(msg.from) || typeof dir.enabled !== 'boolean' || !Number.isSafeInteger(dir.seq) || dir.seq < 1) return;
    const key = dir.action === 'disable_guest_share' ? 'guestShare' : 'guestChat';
    if (dir.seq <= d[key].seq) return;
    d[key] = { on: dir.enabled, seq: dir.seq };
    publish();
    return;
  }
  if (!d || !dir || !d.host || msg.from !== d.host) return; // kit M4
  if (!Number.isSafeInteger(dir.seq) || dir.seq < 1) return;
  if (dir.action === 'spotlight') {
    if (dir.seq <= d.spotlight.seq) return;
    d.spotlight = { ids: directiveIds(dir.spotlight), seq: dir.seq };
  } else if (dir.action === 'multipin' && typeof dir.enabled === 'boolean') {
    if (!dir.target) {
      if (d.all.on !== null && dir.seq <= d.all.seq) return;
      d.all = { on: dir.enabled, seq: dir.seq };
    } else if (dir.target === state.clientId) {
      if (dir.seq <= d.mine.seq) return;
      d.mine = { on: dir.enabled, seq: dir.seq };
    } else if (state.host && typeof dir.target === 'string') {
      // The host's copy of someone else's grant (§3 :172): its grant list (6b).
      if (dir.seq <= d.grants.seq) return;
      const ids = d.grants.ids.filter(id => id !== dir.target);
      d.grants = { ids: dir.enabled ? [...ids, dir.target].sort() : ids, seq: dir.seq };
    } else return; // someone else's grant reaches only the host; a guest ignores one
  } else if (dir.action === 'promote_cohost' || dir.action === 'demote_cohost') {
    if (typeof dir.target !== 'string' || !dir.target || dir.seq <= d.cohosts.seq) return;
    const ids = d.cohosts.ids.filter(id => id !== dir.target);
    d.cohosts = { ids: dir.action === 'promote_cohost' ? [...ids, dir.target].sort() : ids, seq: dir.seq };
    if (dir.action === 'demote_cohost' && dir.target === state.clientId) state.cohostWaiting.clear();
  } else if (dir.action === 'lock_room' && typeof dir.enabled === 'boolean') {
    if (dir.seq <= d.locked.seq) return;
    d.locked = { on: dir.enabled, seq: dir.seq };
  } else return;
  publish();
}

let noticeTimer = null;
// A brief moderation notice; it clears itself after four seconds.
function flashNotice(text) {
  state.notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { state.notice = null; publish(); }, 4000);
}
function mutedByModerator() {
  log('mic muted by the host');
  flashNotice('Muted by host');
  setLocalTrack('audio', false);
}

// A departed member's role ends with its seat (the server drops it too).
function dropDepartedRole(clientId) {
  if (state.directives) state.directives.cohosts.ids = state.directives.cohosts.ids.filter(id => id !== clientId);
}

// The host's directives (§2-§3). A tile only ever adds or removes its own
// person (F9): there is no replace-all, and clear is the Clear button's alone.
// It waits until this socket has sent ready: before that the server refuses
// the host as not ready, uncoded, and that would end the session (review F2).
function sendDirective(directive) {
  if (!state.host || !state.readySent) return;
  try { send({ type: 'host-directive', directive }); } catch { log('directive: not sent (signaling disconnected)'); }
}
function spotlight(clientId, on) {
  if (typeof clientId !== 'string' || !clientId) return;
  sendDirective({ action: 'spotlight', op: on ? 'add' : 'remove', target: clientId });
}
function clearSpotlight() { sendDirective({ action: 'spotlight', op: 'clear' }); }

// Slice 4 moderation. Roles, the lock and the end are the host's alone
// (sendDirective); mute and remove are the host's and the co-hosts'. The server
// refuses anyone else, and nobody may mute or remove the host.
function sendModeration(directive) {
  if (!state.readySent || !(state.host || isModerator(state.clientId))) return;
  try { send({ type: 'host-directive', directive }); } catch { log('moderation: not sent (signaling disconnected)'); }
}
const validTarget = id => typeof id === 'string' && !!id && id !== state.clientId;
function muteParticipant(clientId) { if (validTarget(clientId)) sendModeration({ action: 'mute_participant', target: clientId }); }
function muteAll() { sendModeration({ action: 'mute_all' }); }
function removeParticipant(clientId) { if (validTarget(clientId)) sendModeration({ action: 'kick_participant', target: clientId }); }
// Send to waiting room (plan 2026-11-25): the guest leaves like a removal and knocks again.
function sendToWaiting(clientId) { if (validTarget(clientId)) sendModeration({ action: 'send_to_waiting', target: clientId }); }
function setCohost(clientId, on) {
  if (validTarget(clientId)) sendDirective({ action: on ? 'promote_cohost' : 'demote_cohost', target: clientId });
}
function lockRoom(on) { sendDirective({ action: 'lock_room', enabled: on === true }); }
// Slice 6: the host and the co-hosts turn guest screen share and guest chat off (true) or back on.
function setGuestShareDisabled(on) { sendModeration({ action: 'disable_guest_share', enabled: on === true }); }
function setGuestChatDisabled(on) { sendModeration({ action: 'disable_guest_chat', enabled: on === true }); }
function endMeeting() {
  // Host reclaim: a host pass holder is outside the group and never sends
  // ready, and ending the meeting is the one thing the server lets it do.
  if (state.host?.pass) {
    try { send({ type: 'host-directive', directive: { action: 'end_meeting' } }); } catch { log('directive: not sent (signaling disconnected)'); }
    return;
  }
  sendDirective({ action: 'end_meeting' });
}

// Slice 5: Admit all. The host lets each listed guest in, one after another;
// a co-host asks the host to.
function admitAll() {
  if (state.host) { void admitAllPrompts(); return; }
  if (!isModerator(state.clientId) || state.cohostWaiting.size === 0) return;
  for (const p of state.cohostWaiting.values()) markRelayBusy(p);
  sendModeration({ action: 'admit_all' });
  publish();
}
async function admitAllPrompts() {
  const host = state.host;
  if (!host) return;
  const generation = state.generation;
  for (const key of [...host.prompts.keys()]) {
    if (generation !== state.generation) return;
    const prompt = host.prompts.get(key);
    if (prompt && !prompt.busy) await prompt.act('letIn');
  }
}
function relayedAnswer(dir) {
  if (dir.action === 'admit_all') { void admitAllPrompts(); return; }
  if (typeof dir.target !== 'string' || !dir.target) return;
  const prompt = [...state.host.prompts.values()].find(p => p.clientId === dir.target);
  if (!prompt) { log('host: a relayed answer named no listed knock'); return; }
  void prompt.act(dir.action === 'admit_guest' ? 'letIn' : 'deny');
}

// A co-host's relayed answer greys its row until the knock leaves the list. If
// the host's Let in only asks for a retry, nothing withdraws it, so the row
// comes back after a while.
const RELAY_BUSY_MS = 15000;
function markRelayBusy(p) {
  p.busy = true;
  clearTimeout(p.timer);
  p.timer = setTimeout(() => { p.busy = false; publish(); }, RELAY_BUSY_MS);
}
async function cohostKnock(msg) {
  const guest = state.guest;
  if (!guest || !isModerator(state.clientId) || typeof msg.clientId !== 'string' || !msg.clientId) return;
  let knockId, nameCt;
  try { knockId = b64decode(msg.knock.knockId); nameCt = b64decode(msg.knock.nameCt); } catch { return; }
  const generation = state.generation;
  const admission = guest.admission;
  // The name is sealed under S, which every admitted member holds; a knock that
  // does not open shows the host's placeholder.
  let name = null;
  try { name = await admission.decryptDisplayName?.(guest.keys, { roomId: state.roomId, clientId: msg.clientId }, nameCt); } catch { name = null; }
  if (generation !== state.generation) return;
  state.cohostWaiting.set(hexKey(knockId), { clientId: msg.clientId, name: name || admission.PLACEHOLDER_NAME || 'Someone', busy: false, returning: msg.knock.returning === true });
  publish();
}
function cohostWithdrawn(msg) {
  const raw = msg.knock?.knockId;
  if (!raw) return;
  let key;
  try { key = hexKey(b64decode(raw)); } catch { return; }
  clearTimeout(state.cohostWaiting.get(key)?.timer);
  if (state.cohostWaiting.delete(key)) publish();
}

// The host ended the meeting, or a moderator removed this member. The session
// ends here: keys wiped and tracks stopped by leave(), with no re-knock and no
// reconnect.
function endedByModerator(kind) {
  log(kind === 'removed' ? 'removed by host' : 'the host ended the meeting');
  clearTimeout(state.guest?.timer);
  try { if (state.mls && state.groupId) state.mls.delete_group(state.groupId); } catch { /* no group */ }
  leave();
  end(kind);
}
function setMultiPinAll(enabled) { sendDirective({ action: 'multipin', enabled: enabled === true }); }
function grantMultiPin(clientId, enabled) {
  if (typeof clientId !== 'string' || !clientId) return;
  sendDirective({ action: 'multipin', target: clientId, enabled: enabled === true });
}

// The host's own refusals (a full set, a target who has gone) are survivable:
// the server's next state is the truth (F-2).
function directiveRefused(msg) {
  // waiting-full: every waiting seat is taken, so a send to the waiting room was refused.
  if (msg.code !== 'spotlight-full' && msg.code !== 'directive-target' && msg.code !== 'not-moderator' && msg.code !== 'waiting-full') return false;
  // Slice 5: a refused relay (the knock left, or the host is away) frees the co-host's row.
  for (const p of state.cohostWaiting.values()) {
    if (!msg.clientId || p.clientId === msg.clientId) { clearTimeout(p.timer); p.busy = false; }
  }
  publish();
  log(`directive: refused (${msg.code})`);
  return true;
}

function attachView(view) {
  state.view = view;
  state.ended = null;
  publish();
}

function end(kind) {
  state.ended = kind;
  publish();
}

// Toggling never stops, removes or replaces the track or its sender, so the
// sender keeps the encode transform it was given (CALL-01 scope 2).
// Every toggle, a host's mute included, tells the room (RC-1 section 3.C).
function setLocalTrack(kind, on) {
  for (const track of state.localStream?.getTracks() ?? []) if (track.kind === kind) track.enabled = on;
  publish();
  announceSelf();
}
function setMic(on) { setLocalTrack('audio', on); }
function setCamera(on) { setLocalTrack('video', on); }

// Slice 1 (AGENTS.md §3 A): a mid-call device switch. The new track goes onto the sender the
// old one had, with RTCRtpSender.replaceTrack: no renegotiation, and the sender keeps its encode
// transform, so frame encryption never pauses. The old track stops at once to free its device.
// The new track takes the old one's on/off, and the local stream keeps its identity. Resolves
// false, with the new track stopped, when there is no call to put it in or the swap fails.
// replaceTrack sets sender.track and resolves in one task, and the stream swap follows at once,
// so handleOffer never sees a stream track without its sender. One swap per kind at a time.
const replacing = new Set();
async function replaceLocalTrack(kind, track) {
  const stream = state.localStream;
  if (!stream || !track || track.kind !== kind || replacing.has(kind)) { track?.stop(); return false; }
  const generation = state.generation;
  const old = stream.getTracks().find(t => t.kind === kind) ?? null;
  track.enabled = old ? old.enabled : false;
  const sender = old ? state.pc?.getSenders().find(s => s.track === old) : null;
  replacing.add(kind);
  try {
    if (sender) await sender.replaceTrack(track);
  } catch (error) {
    log(`device: not switched (${error.message})`);
    track.stop();
    return false;
  } finally {
    replacing.delete(kind);
  }
  if (generation !== state.generation || state.localStream !== stream) { track.stop(); return false; }
  if (old) { stream.removeTrack(old); old.stop(); }
  stream.addTrack(track);
  publish();
  return true;
}

// `wipe` is for removal commits only: joins keep old epoch keys resident so in-flight
// frames still decode, while removals must revoke them to preserve post-compromise security.
// The install is the authority's: it pauses sending on a removal and resumes only after the
// worker acknowledges the new epoch (keyReady), so no frame leaves under a revoked key.
async function refreshMediaKey({ wipe = false } = {}) {
  if (!state.inGroup) return;
  // Contract section 4: MLS survives but the authority is gone. Exporter bytes cannot
  // restore it, so the session ends (failSession wipes, frees MLS and says why).
  const authority = state.authority;
  if (!authority) throw new Error('media authority missing');
  const generation = state.generation;
  const epoch = await authority.install({ removal: wipe });
  sessionStillActive(generation);
  state.security = 'verified'; state.epoch = Number(epoch);
  state.verify = roomCode();
  publish();
  log(`media key installed (epoch ${epoch})`);
  // Said again each epoch, so someone just let in can read it.
  announceSelf();
}

// --- MediaAuthority (P-0a M4; contract 2026-09-24-p0-media-v2-contract.md sections 2 and 4) ---
// One per live LatchClient. It owns the transform worker, its MessagePort and the local
// transition generation, and holds no serial state: a serial exists only because WASM's
// allocate_sender_key issued it, and a key only because sender_key returned it. Nothing
// here is persisted anywhere, and no transition can reset a counter, a budget or a prefix.
const MEDIA_USAGE_LIMIT = 'media key usage limit reached; rejoin required';
const MEDIA_INSTALL_TIMEOUT_MS = 10000;

function createMediaAuthority({ mls, groupId, onFatal, reattach = () => {} }) {
  let transitionGeneration = 0n; // BigInt: advancing it consumes no wire nonce and cannot wrap
  let worker = null; let port = null; let serial = -1;
  let closed = false; let recovering = false; let requestId = 0;
  let removalPauses = 0; // removal pauses posted so far; a recovery resume must not outlive one
  const pending = new Map(); // install requestId -> { generation, epoch, resolve, reject }
  const statRequests = new Map();
  let queue = Promise.resolve(); // transitions are serialized

  const fatal = error => { if (!closed) onFatal(error); };
  const rejectAll = error => { for (const request of [...pending.values()]) request.reject(error); pending.clear(); };

  // The factory. The serial is consumed inside WASM before anything below can fail, so a failed
  // creation or postMessage still burns it. The port is transferred to exactly this worker.
  function spawn() {
    const granted = mls.allocate_sender_key(groupId()).serial;
    let created = null;
    try {
      created = new Worker('crypto-worker.js');
      const channel = new MessageChannel();
      created.onmessage = ({ data }) => onReply(created, data);
      created.onerror = event => lost(created, event);
      channel.port1.onmessage = ({ data }) => onReply(created, data);
      created.postMessage({ operation: 'bootstrap', port: channel.port2, serial: granted }, [channel.port2]);
      worker = created; port = channel.port1; serial = granted;
    } catch (error) {
      try { created?.terminate(); } catch { /* already gone */ }
      mls.retire_sender_serial(groupId(), granted);
      throw error;
    }
  }

  function retireWorker() {
    const dead = worker; const deadSerial = serial;
    worker = port = null; serial = -1;
    try { dead?.terminate(); } catch { /* already gone */ }
    if (deadSerial >= 0) mls.retire_sender_serial(groupId(), deadSerial);
  }

  function onReply(source, data) {
    if (closed || source !== worker || !data) return;
    switch (data.operation) {
      case 'keyReady': {
        const request = pending.get(data.requestId);
        if (!request) return; // an acknowledgement nobody is waiting for is stale
        pending.delete(data.requestId);
        // Both the generation (a BigInt) and the epoch must be exactly the ones asked for.
        if (data.generation !== request.generation || data.epoch !== request.epoch) {
          request.reject(new Error('stale media key acknowledgement'));
        } else request.resolve(data.epoch);
        return;
      }
      case 'rejected': {
        const request = pending.get(data.requestId);
        if (!request) return;
        pending.delete(data.requestId);
        request.reject(new Error(`media key install rejected: ${data.reason}`));
        return;
      }
      case 'stats': {
        const request = statRequests.get(data.requestId);
        statRequests.delete(data.requestId);
        request?.(data.stats);
        return;
      }
      case 'error': {
        const error = new Error(data.error);
        rejectAll(error);
        fatal(error);
        return;
      }
      default:
    }
  }

  // The worker died (script error, crash) while the authority and MLS survive: pause, retire its
  // serial, burn a fresh one through the factory, install, attach every new transform, then
  // resume. Any failure ends the session. An install in flight means its outcome is unknown.
  function lost(dead, event) {
    if (closed || dead !== worker) return;
    const error = new Error(event?.message || 'media worker lost');
    if (pending.size) { rejectAll(error); fatal(error); return; }
    retireWorker();
    recovering = true;
    enqueue(false).catch(fatal);
  }

  async function transition(removal, pausesAtStart, snapshot) {
    const { target, targetWorker, serial, descriptor, sendKey } = snapshot;
    if (closed || targetWorker !== worker) throw new Error('session ended');
    const generation = transitionGeneration++;
    const id = ++requestId;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('media key installation timed out'));
      }, MEDIA_INSTALL_TIMEOUT_MS);
      pending.set(id, {
        generation, epoch: descriptor.epoch,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
    });
    target.postMessage({ operation: 'install', requestId: id, generation, serial, removal, sendKey, descriptor }, [sendKey.buffer]);
    await ready;
    if (closed || targetWorker !== worker) throw new Error('session ended');
    if (recovering) {
      reattach(targetWorker); recovering = false;
      // A removal paused this worker after the recovery began. Its own install, still queued, holds
      // the post-removal key; only its keyReady may resume sending (F-M4-1).
      if (removalPauses === pausesAtStart) target.postMessage({ operation: 'setEnabled', enabled: true });
    }
    // A removal paused sending when it was merged; only this acknowledged epoch resumes it, and only if no
    // later removal paused sending since: that one's install holds the newer key (F-M4-4).
    if (removal && removalPauses === pausesAtStart) target.postMessage({ operation: 'setEnabled', enabled: true });
    return descriptor.epoch;
  }

  function enqueue(removal) {
    if (closed) return Promise.reject(new Error('session ended'));
    try {
      if (!worker) {
        spawn();
        if (recovering) port.postMessage({ operation: 'setEnabled', enabled: false });
      }
      if (removal) { removalPauses++; port.postMessage({ operation: 'setEnabled', enabled: false }); }
      const ticket = removalPauses;
      // Both exports are synchronous: capture this epoch and its serial's key
      // before another MLS operation can advance the group while we are queued.
      const snapshot = { target: port, targetWorker: worker, serial,
        descriptor: mls.media_epoch_descriptor(groupId()), sendKey: mls.sender_key(groupId(), serial) };
      const run = () => transition(removal, ticket, snapshot);
      const result = queue.then(run, run);
      queue = result.catch(() => {});
      return result;
    } catch (error) { return Promise.reject(error); }
  }

  return {
    // Resolves with the installed epoch once the worker acknowledges it; rejects on a stale,
    // rejected or missing acknowledgement, which the caller treats as a failed session.
    install({ removal = false } = {}) {
      return enqueue(removal);
    },
    // Resolves when every queued transition, including a worker replacement, has finished.
    idle() { return queue; },
    // The live worker for a new transform. There is no untransformed fallback: no worker, no transform.
    worker() {
      if (closed || !worker) throw new Error('media worker unavailable');
      return worker;
    },
    stats() {
      if (closed || !port) return Promise.resolve(null);
      const target = port;
      return new Promise(resolve => {
        const id = `stats${++requestId}`;
        const timer = setTimeout(() => { statRequests.delete(id); resolve(null); }, 2000);
        statRequests.set(id, value => { clearTimeout(timer); resolve(value); });
        target.postMessage({ operation: 'stats', requestId: id });
      });
    },
    // Leave, removal of self, teardown: wipe, terminate and retire the serial. Terminal.
    close() {
      if (closed) return;
      try { port?.postMessage({ operation: 'wipeKeys' }); } catch { /* port already closed */ }
      closed = true;
      rejectAll(new Error('session ended'));
      retireWorker();
    },
  };
}

// The fixed, named ways media setup ends that deserve their own words. Anything else stays lostLine.
function classifyMediaFailure(error) {
  const message = String(error?.message ?? error ?? '');
  if (message.includes(MEDIA_USAGE_LIMIT) || message.includes('media sender serials exhausted')) return 'keyLimit';
  if (/latch_media_profile|media v2/.test(message)) return 'incompatible';
  return null;
}

async function removeMember(targetId) {
  const generation = state.generation;
  const remove = async () => {
    sessionStillActive(generation);
    const target = state.mls.members(state.groupId).find(m => dec.decode(m.identity) === targetId);
    if (!target) return;
    const commit = state.mls.remove_member(state.groupId, target.index);
    send({ type: 'mls-commit', data: b64encode(commit) });
    await refreshMediaKey({ wipe: true });
    log(`removed ${targetId} from MLS`);
  };
  // Departures and admissions share one queue. No removal may advance the
  // group or the server's sequence between an Add and its Welcome.
  return state.host?.admitted ? state.host.admitted.runMlsOperation(remove) : remove();
}

async function removeDepartedOnReclaim(admitting) {
  if (!state.inGroup) return;
  for (const member of state.mls.members(state.groupId)) {
    const id = dec.decode(member.identity);
    if (
      id !== state.clientId &&
      !state.members.has(id) &&
      !admitting.has(id)
    ) await removeMember(id);
  }
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Spec 3.6: host authority over Adds (R1), over `latch_host` itself (3.7), and over
// Removes, plus the frozen room that outlives the host. Every fact is read pre-merge —
// the commit is staged, so `group_extensions` still reports the host the commit was
// written against, `members` is still the tree it was written against, and
// `result.sender` was resolved against that same tree (5.5). The proposal breakdown is
// the resolved queue (5.6), so a proposal reached by reference counts exactly as an
// inline one does.
//
// A non-host sender gets three arms, decided from MLS facts alone — no clock, no server:
//   * the host is present and this commit leaves it alone — the host alone may add,
//     remove, or move `latch_host`;
//   * this commit removes the host — the freeze transition. Removal-only is allowed
//     from any member, because refusing it would strand the room at the departed host's
//     epoch forever: `latch_host` names a leaf that is gone, so no future commit could
//     ever match it and no removal could ever land again;
//   * the host is already gone — the frozen room, same removal-only rule.
//
// The lowest-live-leaf ordering §3.6 names is deliberately NOT enforced: receivers check
// the commit's contents, not the committer's rank. That is the residual the owner
// accepted on 2026-09-21 (Revision 5, finding 3) — the 10 s fallback cannot be made
// deterministic across clock skew, and dropping it would let one offline member stall a
// removal, leaving a departed participant holding a live media key.
function commitVerdict(result) {
  const proposals = result.proposals;
  if (!proposals) return { ok: true };
  const host = state.mls.group_extensions(state.groupId).latchHost.signatureKey;
  // Only a `member` sender resolves to a leaf; anything else carries no signature key
  // and so can never match the host, which is the intended deny-by-default.
  const signer = result.sender && result.sender.kind === 'member' ? result.sender.signatureKey : null;
  const isHost = bytesEqual(signer, host);

  // Spec 1.10. Latch has no legitimate Update: `mls-wasm` exposes no self-update API, so
  // every Update on the wire is someone else's. An Update can carry a new
  // `credential_with_key` and rotate a leaf's signature key — including the host's, which
  // is what `latch_host` pins — and 5.6 reports only that an Update is present, never its
  // target leaf or its new key, so a targeted rule is not implementable from what we can
  // see. The blanket rule is: refuse any commit carrying one, whoever sent it and whatever
  // leaf it names. This runs ahead of the handoff arm and the host-authority return
  // because the host's own leaf is the one the pin depends on.
  if (proposals.update && proposals.update.length > 0) {
    return { ok: false, reason: 'someone tried to rotate a member key' };
  }

  // Latch has no legitimate PreSharedKey proposal either: `mls-wasm` exposes no PSK API
  // and none of its commit builders proposes one. At OpenMLS 0.9.0 the group's creator
  // keeps resumption PSKs and a member who joined through a Welcome keeps none, so a
  // commit carrying only a resumption PSK stages at the host alone: accepting it would
  // move the host to an epoch nobody else can reach. The blanket rule, like the Update
  // rule and for the same reason: refuse any commit carrying one, whoever sent it, ahead
  // of the handoff arm and the host-authority return. A commit that also removes someone
  // keeps the reason the removal arm gave it before this rule moved up.
  if (proposals.psk > 0) {
    const removes = (proposals.remove || []).length + (proposals.selfRemove || []).length > 0;
    return {
      ok: false,
      reason: removes
        ? 'someone tried to change the room while removing a member'
        : 'someone tried to restructure the room',
    };
  }

  // Spec 3.7, host handoff. Any commit carrying a GroupContextExtensions proposal is
  // gated here, for the host and non-host alike: the blanket host authority below must
  // not wave a malformed handoff through.
  if (proposals.groupContextExtensionsCount > 0) {
    if (!isHost) {
      // The count, not the decoded `latch_host`, is what this reads: a
      // GroupContextExtensions proposal that *strips* the extension decodes to
      // nothing, and letting it through would leave the room with no host at all.
      // Without this check the Add rule below is bypassable in two commits: crown
      // yourself, then add your plant.
      return { ok: false, reason: 'someone tried to take over the room' };
    }
    // Defensive only: unreachable through OpenMLS, which refuses to build or
    // commit carrying more than one GroupContextExtensions proposal
    // (TooManyGCEProposals, pinned by a native mls-wasm test). The WASM
    // decodes last-wins, so if this ever fires, the decoded value below would
    // be meaningless.
    if (proposals.groupContextExtensionsCount > 1) {
      return { ok: false, reason: 'invalid handoff' };
    }
    const proposed = proposals.groupContextExtensions;
    if (!proposed) {
      return { ok: false, reason: 'the host tried to leave the room with no host' };
    }
    if (bytesEqual(proposed.signatureKey, host)) {
      return { ok: false, reason: 'a handoff must name a different member' };
    }
    // Membership is checked against the pre-merge tree: the new host must already be
    // in the room, so a handoff cannot crown someone this very commit is adding.
    const proposedLeaf = state.mls.members(state.groupId)
      .find(m => bytesEqual(m.signatureKey, proposed.signatureKey));
    if (!proposedLeaf) {
      return { ok: false, reason: 'a handoff must name a current member' };
    }
    const leaving = index => (proposals.remove || []).includes(index)
      || (proposals.selfRemove || []).includes(index);
    if (leaving(proposedLeaf.index)) {
      return { ok: false, reason: 'a handoff cannot name a member this commit removes' };
    }
    return { ok: true };
  }

  if (isHost) return { ok: true };

  const count = list => (list ? list.length : 0);
  if (count(proposals.add) > 0) {
    return { ok: false, reason: 'someone tried to add a guest without the host' };
  }
  // ReInit, ExternalInit and custom proposals are never part of an honest non-host commit.
  if (proposals.other > 0) {
    return { ok: false, reason: 'someone tried to restructure the room' };
  }
  const removals = count(proposals.remove) + count(proposals.selfRemove);
  if (removals === 0) return { ok: true };

  // A non-host removal is legal only in a room the host is leaving or has left, and only
  // when the commit carries nothing but removals (3.6, frozen room). Updates and PSKs are
  // already gone by here under the blanket rules above, and a GroupContextExtensions
  // proposal under the handoff arm, so the commit is removal-only.
  const hostLeaf = state.mls.members(state.groupId).find(m => bytesEqual(m.signatureKey, host));
  const leaving = index => (proposals.remove || []).includes(index)
    || (proposals.selfRemove || []).includes(index);
  if (hostLeaf && !leaving(hostLeaf.index)) {
    return { ok: false, reason: 'someone tried to remove a member without the host' };
  }
  return { ok: true };
}

async function applyCommit(msg) {
  if (state.sentCommits.delete(msg.data)) { state.lastSeq = msg.seq; return; }
  if (!state.inGroup) {
    if (state.preGroup.length >= 128) throw new Error('too many commits before Welcome; rejoin required');
    state.preGroup.push(msg); state.lastSeq = msg.seq; return;
  }
  let result;
  try {
    result = state.mls.process_message(state.groupId, b64decode(msg.data));
  } catch (error) {
    // Fork tolerance. A member whose commit was refused self-merged it (all
    // Latch commit builders do), so it now lives on an epoch nobody else
    // holds: its later traffic fails the epoch check or AEAD decryption here,
    // before sender resolution, and OpenMLS leaves group state untouched. That
    // noise is benign, so it is dropped and the sequence advances; an MLS
    // error from any other sender still ends the session. Attribution comes
    // from the signaling envelope's `from`, since a failed message carries no
    // resolvable MLS sender [honest-server].
    if (!state.forkedSenders.has(msg.from)) throw error;
    state.lastSeq = msg.seq;
    log(`ignored a message from a forked member (${error.message})`);
    return;
  }
  state.lastSeq = msg.seq;
  if (result.kind === 'commit') {
    // A commit is staged, never merged, until the policy gate rules on it (spec 5.7).
    const verdict = commitVerdict(result);
    if (!verdict.ok) {
      state.mls.reject_staged_commit(state.groupId);
      state.unverified = true;
      // The refused commit merged on its author's side, so its author is now
      // forked: remember it, or its next message would tear this session down.
      // Refusing costs this client nothing: it stays at the honest epoch and
      // keeps decrypting.
      state.forkedSenders.add(msg.from);
      log(verdict.reason);
      return;
    }
    if (result.self_removed) {
      // Nothing to merge into: this client is leaving. Drop the staged commit so it
      // cannot be merged later, then tear the session down.
      state.mls.reject_staged_commit(state.groupId);
      throw new Error('removed from MLS group');
    }
    state.mls.accept_staged_commit(state.groupId);
    state.chat.foreignCommits++;
    await refreshMediaKey({ wipe: !!result.removed });
  } else if (result.kind === 'proposal') {
    // Relayed proposals are never stored (spec 5.10), so there is nothing to commit.
    // This is the only record of what the discarded proposal was.
    log(`discarded a relayed ${result.proposal_kind || 'unknown'} proposal`);
  }
}

async function onMlsCommit(msg) {
  if (!Number.isSafeInteger(msg.seq) || msg.seq < 1) throw new Error('invalid MLS sequence');
  if (msg.seq <= state.lastSeq) return;
  // WebSockets are ordered; a gap means this in-memory session cannot recover.
  if (msg.seq !== state.lastSeq + 1) throw new Error('MLS sequence gap; rejoin required');
  await applyCommit(msg);
}

// Slice 3 (UX-04 Task 4): chat, raised hands and reactions ride the room's MLS
// group as application messages (plan 2026-10-03-ux04-chat-wiring.md, D2-D15).
// Only sealed bytes reach the wire. A chat frame never touches the commit
// sequence, and nothing here may throw into a WS handler (failSession): a bad
// frame is dropped. Nothing here is stored: it lives in memory for this call.
function chatEmit(event) {
  try { state.chat.listener?.(event); } catch (error) { log(`chat view failed: ${error.message}`); }
}

function attachChat(listener) { state.chat.listener = listener; }

function resetChat() {
  resetDirect();
  state.chat.pending = [];
  state.chat.foreignCommits = 0;
  clearTimeout(state.peers.timer);
  state.peers = { names: new Map(), cameras: new Map(), mics: new Map(), refs: new Set(), timer: null };
  chatEmit({ type: 'reset' });
}

// Owner ruling 2026-11-22: everyone in the room sees everyone's name, and a resting camera shows
// its still life to everyone, not a black window. Each member says its camera's and mic's state
// in the group, and the host adds the names it let people in with: a guest's name is the one the host
// saw on its knock, never one a member gives itself. The envelope is chat's `v: 2`, padded the
// same, so the relay can't tell it from a message, and the chat view drops its kind.
const PEER_PAD = 256;
const PEER_MAX = 4608; // chatEnvelope.ts MAX_PLAINTEXT
const PEER_NAME_BYTES = 64; // chatEnvelope.ts MAX_NAME_BYTES
// chatEnvelope.ts NAME_BAD: controls, bidi overrides and invisible joiners become U+FFFD.
const PEER_NAME_BAD = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200D\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

function peerEnvelope(names) {
  const raw = enc.encode(JSON.stringify({ v: 2, kind: 'state', camera: localEnabled('video') === true,
    mic: localEnabled('audio') === true, ...(names ? { names } : {}) }));
  const size = Math.ceil(raw.length / PEER_PAD) * PEER_PAD;
  if (size > PEER_MAX) return null;
  const out = new Uint8Array(size).fill(0x20);
  out.set(raw);
  return out;
}

function announceSelf() {
  // The server closes a socket that chats before its ready, which a host's first key precedes.
  if (!state.inGroup || state.security !== 'verified' || !state.readySent) return;
  clearTimeout(state.peers.timer);
  let names = null;
  if (state.host) {
    names = {};
    const own = typeof state.media?.name === 'string' ? state.media.name.trim() : '';
    if (own) names[state.clientId] = own;
    for (const id of state.members) {
      const name = state.host.names.get(id);
      if (id !== state.clientId && typeof name === 'string' && name) names[id] = name;
    }
  }
  // A room too big for one envelope still says its camera and mic; the names wait for a smaller room.
  const bytes = peerEnvelope(names) ?? peerEnvelope(null);
  const result = sendChat(bytes);
  if (result.ok) state.peers.refs.add(result.ref);
}

function parsePeerEnvelope(data) {
  if (!(data instanceof Uint8Array) || data.length > PEER_MAX) return null;
  let e;
  try { e = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); } catch { return null; }
  if (!e || typeof e !== 'object' || Array.isArray(e) || e.v !== 2 || e.kind !== 'state' || typeof e.camera !== 'boolean') return null;
  let names = null;
  if (e.names !== undefined) {
    if (!e.names || typeof e.names !== 'object' || Array.isArray(e.names)) return null;
    names = new Map();
    for (const [id, name] of Object.entries(e.names)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof name !== 'string' || name === '' || enc.encode(name).length > PEER_NAME_BYTES) continue;
      names.set(id, name.replace(PEER_NAME_BAD, '\uFFFD'));
    }
  }
  // A client from before the mic was said sends none: its mic stays unknown, never assumed.
  return { camera: e.camera, mic: typeof e.mic === 'boolean' ? e.mic : null, names };
}

// Visible encryption v1. The room code is made from the epoch authenticator (RFC 9420
// section 8.7), which every member holding the same group state shares and which is new at
// every epoch. Four groups of five digits, each from five bytes (Signal's safety-number
// method), so about 66 bits: far more than a server could grind to fake a match in a live
// call. Codes are compared aloud; nothing here can tell anyone they matched.
const VERIFY_BYTES = 20;

function verifyCode(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < VERIFY_BYTES) return null;
  const groups = [];
  for (let i = 0; i < VERIFY_BYTES; i += 5) {
    let n = 0;
    for (let j = i; j < i + 5; j++) n = n * 256 + bytes[j]; // below 2^40: exact in a double
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

// Both reads are synchronous, so the code and its epoch always belong together. The code is
// for display only: without one the drawer shows none, and nothing else depends on it.
function roomCode() {
  if (!state.inGroup || !state.mls || !state.groupId) return null;
  try {
    const code = verifyCode(state.mls.epoch_authenticator(state.groupId));
    return code ? { epoch: Number(state.mls.epoch(state.groupId)), code } : null;
  } catch (error) {
    log(`room code unavailable (${error.message})`);
    return null;
  }
}

const VERIFY_ASK = JSON.stringify({ v: 2, kind: 'verify' });

function isVerifyAsk(data) {
  if (!(data instanceof Uint8Array) || data.length !== VERIFY_ASK.length) return false;
  return dec.decode(data) === VERIFY_ASK;
}

// The host asks everyone to compare the room code, sealed like chat so the server can't
// tell it from a message. Each member's drawer opens on its own code.
function askVerify() {
  if (!state.host) return { ok: false, reason: 'not-host' };
  const result = sendChat(enc.encode(VERIFY_ASK));
  if (result.ok) {
    state.verifyRefs.add(result.ref);
    state.verifyAsk = { seq: ++state.verifySeq, fromHost: false };
    publish();
  }
  return result;
}

function sendChat(bytes) {
  if (!state.inGroup || state.security !== 'verified' || !state.mls || !state.groupId) return { ok: false, reason: 'not-ready' };
  let data;
  try {
    data = b64encode(state.mls.create_app_message(state.groupId, bytes));
    send({ type: 'chat', data });
  } catch (error) {
    log(`chat not sent: ${error.message}`);
    return { ok: false, reason: 'offline' };
  }
  const ref = ++state.chat.nextRef;
  // The echo arrives through the socket's order, so it can't beat this push.
  state.chat.pending.push({ ref, data, foreign: state.chat.foreignCommits });
  return { ok: true, ref };
}

function onChat(msg) {
  if (!state.inGroup || !state.mls || typeof msg.data !== 'string' || msg.data === '') return;
  const mine = state.chat.pending.findIndex(p => p.data === msg.data);
  if (mine >= 0) {
    // Our own echo, recognised by its bytes (as commits are, S2). A commit from
    // someone else accepted since we sealed was ordered first by the server,
    // so no one could open this one (plan D4, D15).
    const [p] = state.chat.pending.splice(mine, 1);
    const crossed = state.chat.foreignCommits !== p.foreign;
    if (state.peers.refs.delete(p.ref)) {
      // Sealed before a commit the server ordered first: no one could open it, so say it again.
      if (crossed) announceSelf();
      return;
    }
    if (state.verifyRefs.delete(p.ref)) {
      // The same for the host's ask to compare codes: ask again in the epoch everyone is in.
      if (crossed) askVerify();
      return;
    }
    chatEmit({ type: 'delivered', ref: p.ref, crossed });
    return;
  }
  let opened;
  try {
    opened = state.mls.open_app_message(state.groupId, b64decode(msg.data));
  } catch (error) {
    log(`dropped a chat message (${error.message})`);
    return;
  }
  const identity = opened?.sender?.identity;
  const signatureKey = opened?.sender?.signatureKey;
  if (!identity || !signatureKey || !(opened.data instanceof Uint8Array)) { log('dropped a chat message with no MLS sender'); return; }
  const clientId = dec.decode(identity);
  let isHost = false;
  try { isHost = bytesEqual(signatureKey, state.mls.group_extensions(state.groupId).latchHost.signatureKey); } catch { /* no host key: not the host */ }
  const peer = parsePeerEnvelope(opened.data);
  if (peer) {
    state.peers.cameras.set(clientId, peer.camera);
    if (peer.mic !== null) state.peers.mics.set(clientId, peer.mic);
    // Names count only from the host MLS proves (latch_host); anyone else's list is dropped.
    if (peer.names && isHost && !state.host) state.peers.names = peer.names;
    publish();
    return;
  }
  if (isVerifyAsk(opened.data)) {
    // Only the host MLS proves can ask the room to compare codes; anyone else's ask is dropped.
    if (isHost && !state.host) {
      state.verifyAsk = { seq: ++state.verifySeq, fromHost: true };
      publish();
    }
    return;
  }
  // Slice 6: the server can't read chat, so each receiver drops a guest's text
  // while guest chat is off. Hands and reactions still go through.
  const textOff = state.directives?.guestChat.on === true && !isHost && !isModerator(clientId);
  chatEmit({ type: 'received', data: opened.data, from: { clientId, signatureKey, rosterName: state.host?.names?.get(clientId) ?? state.peers.names.get(clientId), isHost, textOff } });
}

function onChatRefused(msg) {
  // The server answers our frames in the order we sent them, and every earlier
  // echo has already been matched, so the oldest pending send is the refused one.
  const p = state.chat.pending.shift();
  if (!p) return;
  if (state.peers.refs.delete(p.ref)) {
    clearTimeout(state.peers.timer);
    const wait = Number.isSafeInteger(msg.retryAfterMs) && msg.retryAfterMs > 0 ? msg.retryAfterMs : 1000;
    state.peers.timer = setTimeout(announceSelf, wait);
    return;
  }
  // A refused ask to compare codes: the host can ask again from the drawer.
  if (state.verifyRefs.delete(p.ref)) return;
  const reason = msg.reason === 'size' ? 'size' : 'rate';
  const retryAfterMs = Number.isSafeInteger(msg.retryAfterMs) && msg.retryAfterMs > 0 ? msg.retryAfterMs : 0;
  chatEmit({ type: 'refused', ref: p.ref, reason, retryAfterMs });
}

// Direct chats (owner ruling 2026-11-23): two members talk through a
// two-person MLS group of their own, made on the first message, and the
// server sends each frame to the other member only, so no one else in the
// room can tell it happened. The member with the lower clientId always makes
// the pair group and the other always supplies the key package, so two people
// starting at once still end with one group. Each side binds the other to the
// signature key it holds in the room group (add_pair_member,
// join_pair_from_welcome), so a package or Welcome the server made is refused.
// A pair's epoch never moves, so room commits never cost a direct message.
// Memory only, for this call; a pair dies when either member leaves.
const DM_OPEN_MS = 4000; // wait this long for the other side before asking again
const DM_OPEN_TRIES = 3;
const DM_QUEUE_MAX = 20; // messages typed while a pair is still being made

function freshDm() { return { pairs: new Map(), nextRef: 0 }; }

function dmReady() {
  return state.inGroup && state.security === 'verified' && !!state.mls && !!state.groupId && state.readySent;
}

function dmPair(peerId) {
  let pair = state.dm.pairs.get(peerId);
  if (!pair) {
    pair = { gid: null, prev: null, queue: [], tries: 0, timer: null };
    state.dm.pairs.set(peerId, pair);
  }
  return pair;
}

function dmFailQueue(pair, reason) {
  const queued = pair.queue;
  pair.queue = [];
  for (const q of queued) chatEmit({ type: 'direct-refused', ref: q.ref, reason });
}

function dmSeal(peerId, pair, bytes, ref) {
  try {
    const data = b64encode(state.mls.create_app_message(pair.gid, bytes));
    send({ type: 'direct', to: peerId, kind: 'msg', data, ref });
    return true;
  } catch (error) {
    log(`direct message not sent: ${error.message}`);
    return false;
  }
}

function dmReadyPair(peerId, pair, gid) {
  // A replaced group is kept one step back: when both sides started at once,
  // the other side may already have sealed to it before its new Welcome lands.
  if (pair.gid && !bytesEqual(pair.gid, gid)) {
    if (pair.prev) {
      try { state.mls.delete_group(pair.prev); } catch { /* already gone */ }
    }
    pair.prev = pair.gid;
  }
  pair.gid = gid;
  clearTimeout(pair.timer);
  pair.timer = null;
  pair.tries = 0;
  const queued = pair.queue;
  pair.queue = [];
  for (const q of queued) {
    if (!dmSeal(peerId, pair, q.bytes, q.ref)) chatEmit({ type: 'direct-refused', ref: q.ref, reason: 'offline' });
  }
}

function dmAsk(peerId) {
  const pair = state.dm.pairs.get(peerId);
  if (!pair || pair.gid || !dmReady()) return;
  if (pair.tries >= DM_OPEN_TRIES) {
    pair.tries = 0;
    dmFailQueue(pair, 'offline');
    return;
  }
  pair.tries++;
  try {
    if (state.clientId < peerId) send({ type: 'direct', to: peerId, kind: 'kp-request' });
    else send({ type: 'direct', to: peerId, kind: 'kp', data: b64encode(state.mls.key_package()) });
  } catch (error) {
    log(`direct setup not sent: ${error.message}`);
  }
  pair.timer = setTimeout(() => { pair.timer = null; dmAsk(peerId); }, DM_OPEN_MS);
}

/** Seal and send one direct message to peerId, making the pair first if need be. */
function sendDirect(peerId, bytes) {
  if (!dmReady()) return { ok: false, reason: 'not-ready' };
  if (typeof peerId !== 'string' || peerId === state.clientId || !state.members.has(peerId)) return { ok: false, reason: 'gone' };
  if (!(bytes instanceof Uint8Array)) return { ok: false, reason: 'size' };
  const ref = ++state.dm.nextRef;
  const pair = dmPair(peerId);
  if (pair.gid) return dmSeal(peerId, pair, bytes, ref) ? { ok: true, ref } : { ok: false, reason: 'offline' };
  if (pair.queue.length >= DM_QUEUE_MAX) return { ok: false, reason: 'rate' };
  pair.queue.push({ bytes, ref });
  if (!pair.timer) dmAsk(peerId);
  return { ok: true, ref };
}

function onDirect(msg) {
  if (!dmReady()) return;
  const from = msg.from;
  if (typeof from !== 'string' || from === state.clientId || !state.members.has(from)) return;
  const peer = enc.encode(from);
  try {
    switch (msg.kind) {
      case 'kp-request':
        // Only the higher clientId supplies packages. A fresh one each time:
        // the asker may have lost the last, and the server paces the asking.
        if (state.clientId < from) return;
        // Our own package is already on its way (we started too): one is enough.
        if (state.dm.pairs.get(from)?.timer && !state.dm.pairs.get(from)?.gid) return;
        send({ type: 'direct', to: from, kind: 'kp', data: b64encode(state.mls.key_package()) });
        return;
      case 'kp': {
        if (state.clientId > from || typeof msg.data !== 'string') return;
        const gid = crypto.getRandomValues(new Uint8Array(16));
        state.mls.create_group(gid);
        let welcome;
        try {
          welcome = state.mls.add_pair_member(gid, b64decode(msg.data), state.groupId, peer);
        } catch (error) {
          state.mls.delete_group(gid);
          throw error;
        }
        send({ type: 'direct', to: from, kind: 'welcome', data: b64encode(welcome) });
        dmReadyPair(from, dmPair(from), gid);
        return;
      }
      case 'welcome': {
        if (state.clientId < from || typeof msg.data !== 'string') return;
        const gid = state.mls.join_pair_from_welcome(b64decode(msg.data), state.groupId, peer);
        dmReadyPair(from, dmPair(from), gid);
        return;
      }
      case 'msg': {
        const pair = state.dm.pairs.get(from);
        if (!pair?.gid || typeof msg.data !== 'string') return;
        const sealed = b64decode(msg.data);
        let opened;
        try {
          opened = state.mls.open_app_message(pair.gid, sealed);
        } catch (error) {
          if (!pair.prev) throw error;
          opened = state.mls.open_app_message(pair.prev, sealed);
        }
        const identity = opened?.sender?.identity;
        const signatureKey = opened?.sender?.signatureKey;
        if (!identity || dec.decode(identity) !== from || !signatureKey || !(opened.data instanceof Uint8Array)) {
          log('dropped a direct message from someone other than its pair');
          return;
        }
        let isHost = false;
        try { isHost = bytesEqual(signatureKey, state.mls.group_extensions(state.groupId).latchHost.signatureKey); } catch { /* not the host */ }
        // Slice 6, as for room chat: a guest's text while guest chat is off is dropped.
        const textOff = state.directives?.guestChat.on === true && !isHost && !isModerator(from);
        chatEmit({ type: 'direct-received', data: opened.data, from: { clientId: from, signatureKey, rosterName: state.host?.names?.get(from) ?? state.peers.names.get(from), isHost, textOff } });
        return;
      }
      default:
        return;
    }
  } catch (error) {
    // Nothing here may throw into a WS handler: a bad frame is dropped.
    log(`dropped a direct ${typeof msg.kind === 'string' ? msg.kind.slice(0, 16) : 'frame'} (${error.message})`);
  }
}

function onDirectRefused(msg) {
  // Setup frames carry no ref; their timer asks again.
  if (!Number.isSafeInteger(msg.ref) || msg.ref < 1) return;
  const reason = ['size', 'rate', 'gone', 'off'].includes(msg.reason) ? msg.reason : 'rate';
  chatEmit({ type: 'direct-refused', ref: msg.ref, reason });
}

function dropPair(peerId) {
  const pair = state.dm.pairs.get(peerId);
  if (!pair) return;
  state.dm.pairs.delete(peerId);
  clearTimeout(pair.timer);
  for (const gid of [pair.gid, pair.prev]) {
    if (!gid) continue;
    try { state.mls?.delete_group(gid); } catch { /* already gone */ }
  }
  dmFailQueue(pair, 'gone');
}

function resetDirect() {
  for (const id of [...state.dm.pairs.keys()]) dropPair(id);
  state.dm = freshDm();
}


function iceGatheringComplete(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check);
      error ? reject(error) : resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const timer = setTimeout(() => finish(new Error('ICE gathering timed out')), 10000);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

// Every transform names its kind: the worker decides the codec shape from it, never from the wire.
function attachTransform(endpoint, operation, kind) {
  if (kind !== 'audio' && kind !== 'video') throw new Error('media transform without a kind');
  // authority.worker() throws when there is no live worker: no worker, no transform, and the
  // track is never left to flow untransformed.
  if (!endpoint.transform) endpoint.transform = new RTCRtpScriptTransform(state.authority.worker(), { operation, kind });
}

// The kind of a transceiver's media, by its track or, for the share transceivers, its mid.
function transceiverKind(transceiver) {
  const kind = transceiver.receiver?.track?.kind ?? transceiver.sender?.track?.kind
    ?? (transceiver.mid === 'sa' ? 'audio' : transceiver.mid === 'sv' ? 'video' : undefined);
  if (kind !== 'audio' && kind !== 'video') throw new Error('transceiver without a media kind');
  return kind;
}

// The recovery row "worker dies": the replacement worker gets a fresh transform on every endpoint
// that already had one, before sending resumes. Failure here ends the session.
function reattachTransforms(worker) {
  for (const transceiver of state.pc?.getTransceivers?.() ?? []) {
    if (transceiver.sender?.transform) {
      transceiver.sender.transform = new RTCRtpScriptTransform(worker, { operation: 'encode', kind: transceiverKind(transceiver) });
    }
    if (transceiver.receiver?.transform) {
      transceiver.receiver.transform = new RTCRtpScriptTransform(worker, { operation: 'decode', kind: transceiverKind(transceiver) });
    }
  }
}

async function handleOffer(sdp) {
  const pc = state.pc;
  const generation = state.generation;
  await pc.setRemoteDescription({ type: 'offer', sdp });
  sessionStillActive(generation);
  // SCREEN-01: the share senders get their encode transform before any track.
  for (const t of pc.getTransceivers()) {
    if (t.mid === 'sa' || t.mid === 'sv') {
      attachTransform(t.sender, 'encode', t.mid === 'sa' ? 'audio' : 'video');
      t.direction = 'sendonly';
    }
  }
  for (const track of state.localStream.getTracks()) {
    if (!pc.getSenders().some(sender => sender.track === track)) {
      attachTransform(pc.addTrack(track, state.localStream), 'encode', track.kind);
    }
  }
  await pc.setLocalDescription(await pc.createAnswer());
  await iceGatheringComplete(pc);
  sessionStillActive(generation);
  send({ type: 'answer', sdp: pc.localDescription.sdp });
}

async function startShare(stream) {
  const [sa, sv] = ['sa', 'sv'].map(mid => state.pc.getTransceivers().find(t => t.mid === mid)?.sender);
  if (!sa?.transform || !sv?.transform) throw new Error('share encode transform missing');
  await Promise.all([
    sa.replaceTrack(stream.getAudioTracks()[0] ?? null),
    sv.replaceTrack(stream.getVideoTracks()[0] ?? null),
  ]);
}

// SCREEN-01 2.1 [N5, N6]: the Chrome or Edge full version, read once at page
// load. While the read is pending, and after it rejects, the version is unread.
function readBrowser() {
  globalThis.navigator?.userAgentData?.getHighEntropyValues(['fullVersionList']).then(values => {
    const entry = values.fullVersionList?.find(b => b.brand === 'Google Chrome' || b.brand === 'Microsoft Edge');
    state.browser = entry ? { brand: entry.brand, version: entry.version } : null;
    publish();
  }, () => {});
}
readBrowser();

// The Chrome and Edge versions T-A2 passed on (2.1, rev 7.1 K3), as
// `${brand} ${full version}` exactly as T-A2 records them. Window sound goes
// out only on these.
const WINDOW_AUDIO_VERSIONS = new Set();

function windowAudioListed() {
  return !!state.browser && WINDOW_AUDIO_VERSIONS.has(`${state.browser.brand} ${state.browser.version}`);
}

// 2.7 [n7]: the meeting tab is known to be left out of the tab list only on
// Google Chrome 107 or later.
function tabSuggested() {
  return state.browser?.brand === 'Google Chrome' && parseInt(state.browser.version, 10) >= 107;
}

// Kit A4: no button where the browser cannot capture a screen.
function canShare() {
  return state.shareSlots > 0 && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

// 2.1 window-audio check, an exact-match allow-list: Chrome falls back to
// system audio (the meeting's own playback) under the same request.
function keepShareAudio(surface, track) {
  if (surface === 'browser') return true;
  return surface === 'window' && track.label === 'Application Audio'
    && track.getSettings().restrictOwnAudio === true && windowAudioListed();
}

function windowLine() {
  const line = "This window's sound can't be shared on its own here.";
  return tabSuggested() ? `${line} You can share a browser tab instead to include its sound.` : line;
}

const SHARE_NOTES = {
  screen: { id: 'share-note-screen', text: 'Whole screens are shared without sound.' },
  // K-3: only where window sound can actually go out.
  window: { id: 'share-note-window', text: "Pick a different window, and switch on 'Also share app audio' for sound." },
};

function shareView() {
  if (!canShare()) return null;
  const share = state.share;
  return {
    pending: state.sharePending,
    // The share button's description, linked by aria-describedby before the picker opens.
    notes: windowAudioListed() ? [SHARE_NOTES.screen, SHARE_NOTES.window] : [SHARE_NOTES.screen],
    sharing: !!share,
    withoutSound: share && !share.hasSound ? 'Sharing without sound' : null,
    windowLine: share?.windowLine ?? null,
    notice: share?.surface === 'monitor'
      ? "Sharing your whole screen shows your notifications, and its sound isn't shared. Share a tab or window instead?"
      : null,
    refused: state.shareRefused,
    soundId: state.shareSoundId,
    // Slice 6: a moderator turned guest screen share off, and this member is a guest.
    blocked: guestRestricted('guestShare'),
  };
}

// 2.1 items 1-3, straight from the share button's click (the picker needs the
// user gesture). sharePending holds until the share ends, is cancelled or is
// refused, so a second click starts no second capture (D3).
async function shareScreen() {
  if (!canShare() || state.sharePending || guestRestricted('guestShare')) return;
  const generation = state.generation;
  state.sharePending = true; state.shareRefused = null;
  publish();
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } },
      audio: { restrictOwnAudio: true },
      selfBrowserSurface: 'exclude',
      systemAudio: 'exclude',
      windowAudio: 'window',
      displaySurface: 'browser',
      surfaceSwitching: 'exclude',
    });
  } catch (error) {
    // Item 2: a cancelled or failed picker only resets the share UI. Never
    // leave(), failSession() or end(): those are for camera and mic refusal.
    log(`share: no capture (${error?.name})`);
    state.sharePending = false;
    publish();
    return;
  }
  // A whole screen never has sound (06:38), and a window keeps it only
  // through the check above; the rest of the share goes ahead.
  const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
  const soundId = state.shareSoundId;
  let dropped = false;
  for (const track of stream.getAudioTracks()) {
    if (!soundId && keepShareAudio(surface, track)) continue;
    track.stop(); stream.removeTrack(track); dropped = true;
  }
  if (soundId) {
    // A picked input takes the place of the capture's own sound, on any surface.
    const sound = await openShareSound(soundId);
    if (stream.getVideoTracks()[0]?.readyState !== 'live' || generation !== state.generation) {
      // The browser's stop, or a leave, came while the input was opening.
      sound?.stop();
      for (const track of stream.getTracks()) track.stop();
      state.sharePending = false;
      publish();
      return;
    }
    if (sound) stream.addTrack(sound);
  }
  state.share = {
    stream, surface, hasSound: stream.getAudioTracks().length > 0,
    soundId: soundId && stream.getAudioTracks().length > 0 ? soundId : '',
    windowLine: dropped && !soundId && surface === 'window' ? windowLine() : null,
    preview: sharePreview(stream),
  };
  const video = stream.getVideoTracks()[0];
  if (video) {
    video.contentHint = 'detail';
    video.onended = () => { if (state.share?.stream === stream) endShare(); };
  }
  for (const track of stream.getAudioTracks()) track.onended = () => shareAudioEnded(stream);
  try {
    sessionStillActive(generation);
    await startShare(stream);
    if (state.share?.stream !== stream) return;
    sessionStillActive(generation);
    send({ type: 'share-start' });
  } catch (error) {
    log(`share: not started (${error.message})`);
    if (state.share?.stream === stream) stopShareTracks();
  }
  publish();
}

// The share's sound from an input the sharer picked: music and app sound go out as they are,
// with no echo cancelling, noise suppression or level control, which are for voices. Resolves
// null when the input can't be opened; the share then goes on without sound.
async function openShareSound(deviceId) {
  try {
    const sound = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    } });
    return sound.getAudioTracks()[0] ?? null;
  } catch (error) {
    log(`share: no sound input (${error?.name})`);
    return null;
  }
}

// The sharer picks where the share's sound comes from ('' for the captured tab's or window's
// own). The next share uses it. During a share a picked input takes over the sound at once,
// with no new picker; '' takes a picked input's sound off, since the capture's own sound was
// stopped when the input took over.
async function setShareSound(deviceId) {
  const id = typeof deviceId === 'string' ? deviceId : '';
  if (id === state.shareSoundId) return;
  state.shareSoundId = id;
  publish();
  const share = state.share;
  if (!share || (!id && !share.soundId)) return;
  const sound = id ? await openShareSound(id) : null;
  if (state.share !== share || state.shareSoundId !== id) { sound?.stop(); return; }
  if (id && !sound) return;
  const sa = state.pc?.getTransceivers().find(t => t.mid === 'sa')?.sender;
  try {
    await sa?.replaceTrack(sound);
  } catch (error) {
    log(`share: sound not switched (${error.message})`);
    sound?.stop();
    return;
  }
  if (state.share !== share) { sound?.stop(); return; }
  for (const track of share.stream.getAudioTracks()) {
    track.onended = null; track.stop(); share.stream.removeTrack(track);
  }
  if (sound) {
    share.stream.addTrack(sound);
    sound.onended = () => shareAudioEnded(share.stream);
  }
  share.hasSound = !!sound;
  share.soundId = sound ? id : '';
  share.windowLine = null;
  publish();
}

// 2.1 item 7: the sharer's own preview carries the share video only, muted.
// Own share audio is never played locally.
function sharePreview(stream) {
  const preview = document.createElement('video');
  preview.autoplay = true; preview.muted = true; preview.playsInline = true; preview.className = 'tile';
  preview.srcObject = new MediaStream(stream.getVideoTracks());
  $('grid').appendChild(preview);
  return preview;
}

// The sa and sv senders go back to no track before every share track stops.
function stopShareTracks() {
  for (const mid of ['sa', 'sv']) {
    state.pc?.getTransceivers().find(t => t.mid === mid)?.sender.replaceTrack(null).catch(() => {});
  }
  const preview = state.share?.preview;
  if (preview) { preview.srcObject = null; preview.remove(); }
  for (const track of state.share?.stream.getTracks() ?? []) track.stop();
  state.share = null; state.sharePending = false;
}

// Item 3: the server's coded refusals of a share-start. no-media-slot is also
// the member's own media refusal, so it is a share refusal only while a share
// is in hand.
function shareRefused(msg) {
  const shareOnly = msg.code === 'no-share-slot' || msg.code === 'share-rate' || msg.code === 'guest-share-disabled';
  if (!shareOnly && !(msg.code === 'no-media-slot' && state.share)) return false;
  log(`share: refused (${msg.code})`);
  if (state.share) {
    stopShareTracks();
    state.shareRefused = msg.code;
    publish();
  }
  return true;
}

// 2.1 item 4: every stop source ends here: the stop button, the browser's own
// stop, leave(), dropMedia() and the server's unasked share-state. share-stop
// goes out only while the socket is open; the guest re-knock nulls it first.
function endShare({ notify = true } = {}) {
  if (!state.share) return;
  stopShareTracks();
  if (notify && state.ws?.readyState === WebSocket.OPEN) send({ type: 'share-stop' });
  publish();
}

function stopSharing() {
  endShare();
}

// [R2-6] Only the sound was withdrawn, so the video share goes on. A browser
// stop ends both tracks: the video is already ended here, and its own handler
// sends the one share-stop.
function shareAudioEnded(stream) {
  const share = state.share;
  if (share?.stream !== stream || stream.getVideoTracks()[0]?.readyState === 'ended') return;
  state.pc?.getTransceivers().find(t => t.mid === 'sa')?.sender.replaceTrack(null).catch(() => {});
  share.hasSound = false;
  share.soundId = '';
  publish();
}

// Our own sharing: false is the server freeing our slot unasked, so there is
// no share-stop to send.
function onShareState(msg) {
  if (msg.sharing === true) state.sharers.add(msg.clientId);
  else { state.sharers.delete(msg.clientId); dropTiles(`${msg.clientId}.share/`); }
  for (const [track, held] of state.shareAudio) if (held.member === msg.clientId) syncShareAudio(track, held);
  if (msg.clientId === state.clientId && msg.sharing === false) endShare({ notify: false });
  else if (state.pool.pageSent) publish();
}

// 2.7 receiver audio guard: a member's s<i>a audio reaches an audio element
// only while that member's share-state is true. The bridge keeps forwarding
// whatever a buggy or hostile sender puts on sa (2.4, T-J1).
const SHARE_AUDIO_MID = /^s\d+a$/;

function holdShareAudio(event) {
  const { track } = event;
  const stream = event.streams[0]?.id ?? '';
  const held = state.shareAudio.get(track) ?? { member: null, el: null, stream: '' };
  held.stream = stream;
  state.shareAudio.set(track, held);
  track.onended = () => { detachShareAudio(held); state.shareAudio.delete(track); };
  relabelShareAudio(track, held);
}

// The member a share audio slot plays for: from its stream id `<clientId>.share`,
// or for a pooled slot (stream id = its mid) from the page-map. An empty slot
// carries no msid, so there is no member to play it for.
function relabelShareAudio(track, held) {
  const member = POOLED_STREAM.test(held.stream) ? state.pool.pageMap.get(held.stream) || null
    : held.stream.endsWith('.share') ? held.stream.slice(0, -'.share'.length) : null;
  if (held.member !== member) detachShareAudio(held);
  held.member = member;
  syncShareAudio(track, held);
}

function syncShareAudio(track, held) {
  if (!held.member || !state.sharers.has(held.member)) { detachShareAudio(held); return; }
  if (held.el) return;
  const el = document.createElement('audio');
  el.autoplay = true; el.hidden = true; el.className = 'tile';
  el.srcObject = new MediaStream([track]);
  held.el = el;
  $('grid').appendChild(el);
}

function detachShareAudio(held) {
  if (!held.el) return;
  held.el.srcObject = null; held.el.remove(); held.el = null;
}

function dropShareAudio() {
  for (const held of state.shareAudio.values()) detachShareAudio(held);
  state.shareAudio.clear();
}

// Share tiles follow the server's share-state and member-left, not the track:
// Chrome 154 leaves a stopped share's s<i>v track live and unmuted, firing
// neither mute nor ended (19a diag3-run-cdefdfd).
function dropTiles(prefix) {
  let dropped = false;
  for (const [key, tile] of state.remoteTiles) if (key.startsWith(prefix)) {
    tile.remove(); state.remoteTiles.delete(key); dropped = true;
  }
  if (dropped) publish();
}

// UX-03: the React layout renders remote video from these streams. app.js
// still owns each track's element and decides when it shows.
const shownVideo = new WeakSet();

function videoTiles() {
  return [...state.remoteTiles]
    .filter(([key, el]) => key.endsWith('/video') && shownVideo.has(el))
    .map(([key, el]) => { const stream = key.slice(0, -'/video'.length); return { stream, id: tileLabel(stream), el }; })
    .filter(tile => tile.id !== null && pooledVideoShown(tile.stream, tile.id))
    .map(tile => ({ id: tile.id, stream: tile.el.srcObject }));
}

// Read-only, like videoTiles: each occupied member's audio, so the layout can
// work out who is speaking. A slot counts only once its media has unmuted and
// the element is in the grid; share audio never reaches state.remoteTiles.
function audioTiles() {
  return [...state.remoteTiles]
    .filter(([key, el]) => key.endsWith('/audio') && el.isConnected)
    .map(([key, el]) => ({ id: tileLabel(key.slice(0, -'/audio'.length)), stream: el.srcObject }))
    .filter(tile => tile.id !== null);
}

function addRemoteTile(event) {
  if (SHARE_AUDIO_MID.test(event.transceiver?.mid ?? '')) { holdShareAudio(event); return; }
  const { track } = event;
  const owner = event.streams[0]?.id || track.id;
  const key = `${owner}/${track.kind}`;
  const replaced = state.remoteTiles.get(key);
  replaced?.remove();
  const el = document.createElement(track.kind === 'video' ? 'video' : 'audio');
  el.autoplay = true; el.playsInline = true; el.className = 'tile';
  el.srcObject = new MediaStream([track]);
  if (track.kind === 'audio') el.hidden = true;
  state.remoteTiles.set(key, el);
  if (replaced && shownVideo.delete(replaced)) publish();
  // Receive slots are negotiated active up front, so ontrack fires for every
  // m-line including the ones no participant occupies. Unoccupied slots carry
  // no msid and would collapse into one empty tile, so the tile follows the
  // track's mute state, which only a slot carrying media clears.
  const show = () => {
    if (state.remoteTiles.get(key) !== el) return;
    if (track.kind === 'video') { shownVideo.add(el); publish(); } else if (!el.isConnected) { $('grid').appendChild(el); publish(); }
  };
  if (!track.muted) show();
  track.onunmute = show;
  track.onmute = () => { el.remove(); if (shownVideo.delete(el)) publish(); };
  track.onended = () => {
    el.remove();
    if (state.remoteTiles.get(key) === el) state.remoteTiles.delete(key);
    if (shownVideo.delete(el)) publish();
  };
}

// Slice 7: pooled receive slots (kit docs/superpowers/plans/2026-11-22-slice7-pooled-media-kit.md).
// The server sends `bridge-token` and `page-map`, and a pooled offer names its receive streams
// after their mids (r<i>a, r<i>v, s<i>a, s<i>v); every server does since Slice 8. A server
// that sends none of these (an older build) leaves every function below a no-op. The bridge
// reuses a pooled mid for another sender without renegotiation; the page-map says who each
// mid now carries.
// It labels tiles and the speaking ring only, never a key: the worker reads each frame's sender
// from the frame. Memory only, for this call.
const POOLED_STREAM = /^(r\d+[av]|s\d+[av])$/;
const POOLED_SHARE_VIDEO = /^s\d+v$/;
// One gallery page of cameras (MAX_PAGE_TILES) plus the room's two shares: the bridge's video
// ssrc-limit in jvb/custom-jvb.pooled.conf.
const POOL_CAMERA_SOURCES = 9;
const POOL_SHARE_SOURCES = 2;
// The page size the client declares: the server gives pageSize + 1 video mids (the page plus
// the stage, focus.VideoSlots), so 8 gives the 9 camera mids above.
const POOL_PAGE_SIZE = POOL_CAMERA_SOURCES - 1;
const POOL_CAMERA_HEIGHT = 720;
const POOL_SHARE_HEIGHT = 1080;
// The server answers at most one bridge-token request per second and refuses a sooner one; the
// margin keeps clock skew between the two from ever tripping it.
const BRIDGE_TOKEN_SPACING_MS = 1100;
// Bridge channels that close before opening, in a row, before the client stops asking.
const BRIDGE_MAX_FAILURES = 5;
// Audio owners change many times a second when everyone talks (kit, step 1 finding 6); the view
// follows the latest map at most this often.
const PAGE_MAP_PUBLISH_MS = 100;

function freshPool() {
  return {
    bridge: null, pageMap: new Map(), visible: [], hints: null, asked: null, sent: '', pageSent: false,
    tokenAt: 0, timer: null, failures: 0, publishTimer: null,
  };
}

// The id the view shows for a remote stream: a pooled mid becomes the member the page-map says
// it carries (`<clientId>.share` for a share video), null while nobody in the room is on it.
// Every other stream id is already a member's (or `<clientId>.share`) and passes unchanged.
function tileLabel(streamId) {
  if (!POOLED_STREAM.test(streamId)) return streamId;
  const owner = state.pool.pageMap.get(streamId);
  if (!owner) return null;
  return POOLED_SHARE_VIDEO.test(streamId) ? `${owner}.share` : owner;
}

// A pooled video tile shows only while this member asks the bridge for it. The view can show
// more cameras than there are video mids (two pins on the stage beside a full page); the bridge
// stops the rest, and their slot would hold a frozen frame. Without a stream the tile shows the
// member's still life under the right name. Before the first ask every tile shows.
function pooledVideoShown(streamId, label) {
  return !POOLED_STREAM.test(streamId) || state.pool.asked === null || state.pool.asked.has(label);
}

function onPageMap(msg) {
  if (!Array.isArray(msg.slots)) return;
  const map = new Map();
  for (const slot of msg.slots) {
    if (typeof slot?.mid !== 'string' || !POOLED_STREAM.test(slot.mid)) continue;
    if (typeof slot.clientId === 'string' && slot.clientId !== state.clientId) map.set(slot.mid, slot.clientId);
  }
  state.pool.pageMap = map;
  for (const [track, held] of state.shareAudio) relabelShareAudio(track, held);
  if (state.pool.publishTimer) return;
  state.pool.publishTimer = setTimeout(() => { state.pool.publishTimer = null; publish(); }, PAGE_MAP_PUBLISH_MS);
}

// The ReceiverVideoConstraints for the tiles on show: every source off by default (maxHeight 0,
// so off-page video stops on the wire), then at most one page of cameras (`<clientId>-v0`) and
// the two shares (`<clientId>-v1`), in the order given. `ids` are view tile ids: a member's
// clientId, or `<clientId>.share`. `hints` (the share view's) sets a height per tile id and one
// for every other tile; without it a camera gets 720 and a share 1080.
function bridgeConstraints(ids, self = '', hints = null) {
  const cameras = []; const shares = [];
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const share = id.endsWith('.share');
    const member = share ? id.slice(0, -'.share'.length) : id;
    if (!member || member === self || !/^[A-Za-z0-9_-]{1,64}$/.test(member)) continue;
    const list = share ? shares : cameras;
    if (!list.includes(member)) list.push(member);
  }
  const constraints = {};
  const height = (id, fallback) => hintHeight(hints?.heights?.[id]) ?? hintHeight(hints?.other) ?? fallback;
  for (const member of cameras.slice(0, POOL_CAMERA_SOURCES)) constraints[`${member}-v0`] = { maxHeight: height(member, POOL_CAMERA_HEIGHT) };
  for (const member of shares.slice(0, POOL_SHARE_SOURCES)) constraints[`${member}-v1`] = { maxHeight: height(`${member}.share`, POOL_SHARE_HEIGHT) };
  return { colibriClass: 'ReceiverVideoConstraints', defaultConstraints: { maxHeight: 0 }, constraints };
}

// A height the shell asked for: a whole number of pixels up to 2160, or none.
function hintHeight(value) {
  return Number.isInteger(value) && value > 0 && value <= 2160 ? value : null;
}

// The shell says which tiles are on show: the stage first, then the page, and optionally the
// height each needs (the share view). Sent when it changes.
function setVisibleTiles(ids, hints = null) {
  state.pool.visible = Array.isArray(ids) ? [...ids] : [];
  state.pool.hints = hints && typeof hints === 'object' ? hints : null;
  const asked = new Set(Object.keys(bridgeConstraints(state.pool.visible, state.clientId).constraints)
    .map(name => name.endsWith('-v1') ? `${name.slice(0, -3)}.share` : name.slice(0, -3)));
  const before = state.pool.asked;
  state.pool.asked = asked;
  sendConstraints();
  if (!before || before.size !== asked.size || [...asked].some(id => !before.has(id))) publish();
}

function sendConstraints() {
  const bridge = state.pool.bridge;
  if (!bridge || bridge.readyState !== WebSocket.OPEN) return;
  const data = JSON.stringify(bridgeConstraints(state.pool.visible, state.clientId, state.pool.hints));
  if (data === state.pool.sent) return;
  try { bridge.send(data); state.pool.sent = data; } catch { /* closing; onclose asks again */ }
}

// A bridge-token opens this endpoint's bridge channel through meet-signal's /bridge. One channel
// at a time: a token that arrives while one is open or opening is not needed, and closing a
// channel would drop this receiver's slot table on the server.
function openBridge(token) {
  const pool = state.pool;
  pool.tokenAt = Date.now();
  if (typeof token !== 'string' || !token || !state.pc) return;
  // Only a pooled server sends a token: the first one is when this member says its page size.
  if (!pool.pageSent) {
    pool.pageSent = true;
    try { send({ type: 'page', pageSize: POOL_PAGE_SIZE }); } catch { /* signaling gone */ }
    if (state.sharers.size) publish();
  }
  if (pool.bridge && pool.bridge.readyState <= WebSocket.OPEN) return;
  const generation = state.generation;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const bridge = new WebSocket(`${proto}://${location.host}/bridge?token=${encodeURIComponent(token)}`);
  let opened = false;
  pool.bridge = bridge;
  bridge.onopen = () => {
    if (state.pool.bridge !== bridge) return;
    opened = true; state.pool.failures = 0; state.pool.sent = '';
    sendConstraints();
  };
  // The bridge's own messages need nothing here: meet-signal reads its source maps and sends
  // the page-map over /ws.
  bridge.onmessage = () => {};
  bridge.onclose = () => {
    if (state.pool.bridge !== bridge) return;
    state.pool.bridge = null;
    if (generation !== state.generation) return;
    state.pool.failures = opened ? 0 : state.pool.failures + 1;
    if (state.pool.failures >= BRIDGE_MAX_FAILURES) { log('bridge channel unavailable'); return; }
    askBridgeToken();
  };
}

// Asks for a fresh token, no sooner than BRIDGE_TOKEN_SPACING_MS after the last one arrived or
// was asked for.
function askBridgeToken() {
  const pool = state.pool;
  clearTimeout(pool.timer); pool.timer = null;
  const wait = pool.tokenAt + BRIDGE_TOKEN_SPACING_MS - Date.now();
  if (wait > 0) { pool.timer = setTimeout(askBridgeToken, wait); return; }
  pool.tokenAt = Date.now();
  try { send({ type: 'bridge-token' }); } catch { /* signaling gone; the session ends there */ }
}

// The server's refusals of pooled requests (a token or page sent too soon, or without an
// endpoint) are not integrity failures: the request is dropped, and a token is asked for
// again later.
function poolRefused(msg) {
  if (typeof msg.error !== 'string') return false;
  if (msg.error.startsWith('page ')) { log(`page refused: ${msg.error}`); return true; }
  if (!msg.error.startsWith('bridge-token ')) return false;
  log(`bridge-token refused: ${msg.error}`);
  if (msg.error.includes('sooner') && !state.pool.bridge && state.pc) askBridgeToken();
  return true;
}

function closePool() {
  const pool = state.pool;
  clearTimeout(pool.timer); clearTimeout(pool.publishTimer);
  if (pool.bridge) { const bridge = pool.bridge; pool.bridge = null; try { bridge.close(); } catch { /* already gone */ } }
  state.pool = freshPool();
}

async function startMedia() {
  const generation = state.generation;
  // The pre-join already opened the camera and handed the stream over
  // (attachMedia); the live direct join has no stream yet and acquires one
  // exactly as before.
  const stream = state.localStream ?? (await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true }, video: { width: { ideal: 640 } },
  }));
  if (generation !== state.generation) { stream.getTracks().forEach(t => t.stop()); return; }
  state.localStream = stream;
  // UX-03: the React layout renders the local tile from the published stream.
  publish();
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  state.pc = pc;
  pc.ontrack = event => { attachTransform(event.receiver, 'decode', event.track.kind); addRemoteTile(event); };
  pc.onconnectionstatechange = () => {
    if (generation !== state.generation) return;
    log(`peer connection: ${pc.connectionState}`);
    if (pc.connectionState === 'failed') failSession(new Error('media connection failed'));
  };
  send({ type: 'media-join' });
}

async function join() {
  throw new Error('direct join is disabled; admission required');
}

function leave() {
  state.generation++;
  resetChat();
  endShare();
  // Say goodbye before closing so the server can end a host's seat at once
  // (ruling k). Safe when there is no socket, or the markup is already gone
  // and leave() runs a second time (Defect 7).
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try { state.ws.send(JSON.stringify({ type: 'leave' })); } catch { /* socket already gone */ }
  }
  state.authority?.close(); // wipes the worker's keys, terminates it, retires its serial
  state.pc?.close(); state.ws?.close();
  state.localStream?.getTracks().forEach(track => track.stop());
  state.mls?.free?.();
  state.ws = state.pc = state.authority = state.mls = state.localStream = null;
  closePool();
  state.inGroup = false; state.lastSeq = 0; state.token = ''; state.admin = ''; state.unverified = false;
  state.hostDeparted = false; state.noMediaSlot = false; state.shareSlots = 0; state.directives = freshDirectives(); state.readySent = false;
  clearTimeout(noticeTimer); state.notice = null;
  for (const p of state.cohostWaiting.values()) clearTimeout(p.timer);
  state.cohostWaiting.clear();
  state.members.clear(); state.pending.clear(); state.preGroup = []; state.remoteTiles.clear();
  dropShareAudio(); state.sharers.clear();
  state.host?.prompts?.clear();
  if (state.host) {
    state.host.awaitingJoin = false;
    state.host.admitting.clear();
    state.host.names.clear();
  }
  state.forkedSenders.clear(); state.sentCommits.clear();
  state.security = 'securing'; state.epoch = null;
  state.verify = null; state.verifyAsk = null; state.verifyRefs.clear();
  // Safe when the call markup is already gone: the React shell removes the
  // call container before the effect cleanup runs leave() a second time
  // (Defect 7), so a missing #grid or #notices must not throw.
  const grid = $('grid'); if (grid) grid.replaceChildren();
  const notices = $('notices'); if (notices) notices.replaceChildren();
  const joinButton = $('join'); if (joinButton) joinButton.disabled = false;
  const leaveButton = $('leave'); if (leaveButton) leaveButton.disabled = true;
  publish();
}

// Every failure, known or not, ends on the honest screen: the lost line, or
// permission when the camera or mic was refused. The reason stays in #log.
function failSession(error) {
  log(`session stopped: ${error.message}`);
  leave();
  state.security = 'failed';
  end(error?.name === 'NotAllowedError' ? 'permission' : classifyMediaFailure(error) ?? 'lostLine');
}

// 2.4 (rev 7.7 G3): the server gave up on our media, after the third rejected
// answer or when the bridge failed closed. The session ends (fails closed) on
// its own card, not lostLine, and never through failSession. leave() stops
// any share; security reads failed as failSession sets it (rev 7.8 n11).
function mediaFailed() {
  log('media failed: session stopped');
  leave();
  state.security = 'failed';
  end('mediaFailed');
}

function stepOut() {
  leave();
  log('left the room');
  end('left');
}

// --- Slice C guest flow (spec 1.6, 2.3-2.5, 3.4, 3.5) ---------------------
// S and the admission module arrive from the React adapter through
// `attachGuest`; nothing here imports admission logic directly, and with no
// attachment the direct join above is the only path (the client switch is
// off by default).

function attachGuest(invite) {
  // One page can host and later come back as a guest (Back, then Forward, once
  // the creator token is spent). Only the latest attachment may run.
  state.host = null;
  state.guest = { ...invite, keys: null, knock: null, name: '', receive: null, outcomes: null, timer: null, reknocks: 0, decisionPending: false, droppedWhilePending: false };
}

async function joinAsGuest(roomId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) throw new Error('room: 1–64 letters, digits, _ or -');
  if (!window.isSecureContext || !('RTCRtpScriptTransform' in window)) {
    throw new Error('a secure context and RTCRtpScriptTransform support are required');
  }
  if (state.ws || state.mls) return;
  state.directives = freshDirectives(); state.readySent = false;
  $('join').disabled = true; $('leave').disabled = false;
  const generation = ++state.generation;
  resetChat();
  state.roomId = roomId; state.groupId = enc.encode(roomId);
  state.clientId = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  state.guest.keys = await state.guest.admission.deriveAdmissionKeys(state.guest.secret, roomId);
  // The pre-join asked for the camera and the name before this mount; a guest
  // knocks with that name and never without one (CALL-01 owner ruling).
  if (!state.media?.name) throw new Error('the pre-join hands over the camera and a name');
  publish();
  sessionStillActive(generation);
  await guestKnock(generation, state.media.name);
}

// The pre-join's stream and name, handed over once before bindControls. The
// tracks belong to the call from here: leave() stops them.
function attachMedia(media) {
  state.media = media ?? null;
  state.localStream = media?.stream ?? null;
}

// E2EE-01 diagnostics: lets the smoke harness read the worker's drop-reason
// counters. Counts only; resolves null once the worker is gone.
function exposeWorkerStats(authority) {
  window.__e2eeStats = () => authority.stats();
}

async function guestKnock(generation, name) {
  const admission = state.guest.admission;
  const mls = await createMlsClient(state.clientId);
  if (generation !== state.generation) { mls.free(); return; }
  state.mls = mls;
  // The authority owns the worker; the first install (after the group exists) creates it.
  state.authority = createMediaAuthority({
    mls, groupId: () => state.groupId, reattach: reattachTransforms,
    onFatal: error => { if (generation === state.generation) failSession(error); },
  });
  exposeWorkerStats(state.authority);
  state.guest.kpBytes = state.mls.key_package();
  const knock = await admission.createKnock(state.guest.keys, state.roomId, state.clientId, state.guest.kpBytes, name);
  state.guest.name = name;
  state.guest.knock = knock;
  state.guest.receive = admission.createGuestReceive({
    keys: state.guest.keys, roomId: state.roomId, clientId: state.clientId,
    kpHash: knock.kpHash, knockId: knock.knockId,
    joinFromWelcome: welcome => {
      // Read the joined group, not roomId: a plant group must reach the
      // group-id check and end in no-host, not fail while being read.
      let groupId;
      try { groupId = state.mls.join_from_welcome(welcome); } catch (error) {
        // Mixed builds: a host without media v2 cannot admit us. The admission receive would
        // keep waiting on a thrown join, so say why and end here, visibly. Never a v1 fallback.
        if (classifyMediaFailure(error) === 'incompatible') failSession(error);
        throw error;
      }
      const extensions = state.mls.group_extensions(groupId);
      return {
        groupId,
        latchHost: extensions.latchHost.signatureKey,
        memberSignatureKeys: state.mls.members(groupId).map(member => member.signatureKey),
      };
    },
    discardAndReturnToGate: () => guestBackToGate('no-host', admission.OUTCOME_STRINGS['no-host']),
    onAdmitted: seq => { guestAdmitted(seq).catch(failSession); },
    record: event => log(`guest: ${event}`),
  });
  state.guest.outcomes = admission.createOutcomeGate({
    keys: state.guest.keys, roomId: state.roomId, clientId: state.clientId,
    kpHash: knock.kpHash, knockId: knock.knockId,
  });
  guestOpenSocket(generation);
}

function guestOpenSocket(generation) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.readySent = false;
  state.ws = ws;
  // The room and client IDs travel in the first message, never in the URL
  // (SEC-TOK-1). It goes out on this socket alone, once it opens, under the
  // generation guard the other handlers use; never through send(), which
  // writes to whatever state.ws is by then.
  const auth = { type: 'auth', room: state.roomId, clientId: state.clientId };
  ws.onopen = () => {
    if (generation !== state.generation) return;
    ws.send(JSON.stringify(auth));
  };
  let messages = Promise.resolve();
  ws.onmessage = event => {
    messages = messages.then(async () => {
      if (generation !== state.generation) return;
      await handleGuestMessage(JSON.parse(event.data));
    }).catch(error => { if (generation === state.generation) failSession(error); });
  };
  ws.onclose = event => {
    if (generation !== state.generation) return;
    // A frozen or ended room refuses a new guest at registration with 1008
    // "no-host" (3.6). That is a server-said no-host, not a drop: no re-knock
    // (Defect 10).
    if (event?.code === 1008 && event.reason === 'no-host') {
      const admission = state.guest.admission;
      guestBackToGate('no-host', admission.OUTCOME_STRINGS['no-host'], admission.TAG_LABELS['server-said']);
      return;
    }
    // A full room refuses registration the same way; asking again would only
    // be refused again, so it ends on the full card without a re-knock.
    if (event?.code === 1008 && event.reason === 'duplicate clientId or room full') {
      guestBackToGate('full');
      return;
    }
    // Slice 4: a moderator's ending is never a drop, so there is no re-knock.
    if (event?.code === 1008 && event.reason === 'removed-by-host') { endedByModerator('removed'); return; }
    if (event?.code === 1008 && event.reason === 'meeting-ended') { endedByModerator('meetingEnded'); return; }
    // A moderator moved this guest to the waiting room: knock again, not a drop.
    // The knock waits for the messages that came before the close, so the
    // return pass ('returned') is in hand when it goes out.
    if (event?.code === 1008 && event.reason === 'returned-to-waiting') {
      messages = messages.then(() => { if (generation === state.generation) guestReturnedToWaiting(); })
        .catch(error => { if (generation === state.generation) failSession(error); });
      return;
    }
    guestDropped();
  };
  // An error is always followed by close in the same task, so onclose alone
  // decides. Handling both spent the one re-knock twice (Defect 11).
  ws.onerror = () => {};
}

async function handleGuestMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      state.token = msg.token; state.lastSeq = msg.seq || 0; state.members = new Set(msg.members || []);
      if (msg.directives) applyDirectiveState(msg.directives);
      const generation = state.generation;
      const response = await fetch(`/api/rooms/${state.roomId}/keypackages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ clientId: state.clientId, keyPackage: b64encode(state.guest.kpBytes) }),
      });
      sessionStillActive(generation);
      if (!response.ok) throw new Error(`key package upload: ${response.status}`);
      const knock = state.guest.knock;
      const knockPayload = {
        knockId: b64encode(knock.knockId), kpHash: b64encode(knock.kpHash),
        proof: b64encode(knock.proof), nameCt: b64encode(knock.nameCt),
      };
      const inviteCreds = state.guest.invite || (state.guest.inviteId ? { inviteId: state.guest.inviteId, inviteSecret: state.guest.inviteSecret } : null);
      if (inviteCreds) {
        knockPayload.invite = {
          inviteId: inviteCreds.inviteId,
          inviteSecret: inviteCreds.inviteSecret,
        };
      }
      // Send to waiting room: the server's one-use pass goes with the next knock only.
      if (state.guest.returnPass) {
        knockPayload.returnPass = state.guest.returnPass;
        state.guest.returnPass = null;
      }
      send({ type: 'knock', knock: knockPayload });
      guestWaiting();
      break;
    }
    case 'mls-welcome': {
      if (!Number.isSafeInteger(msg.seq) || msg.seq < 1) break;
      // A Welcome is never joined on its own: the pair {data, admit} goes to
      // the 1.6 receive path, which drops anything the guest's own K_admit
      // does not cover.
      const admit = msg.admit
        ? { knockId: b64decode(msg.admit.knockId), admitAuth: b64decode(msg.admit.admitAuth) }
        : null;
      // The roster rides with the Welcome, not with "joined" (the member list
      // is room traffic); guestAdmitted takes it only if this Welcome admits.
      // It is server-supplied, as it was at "joined": neither admitAuth nor
      // MLS covers it. Removal targets still come from the group's leaves.
      state.guest.welcomeRoster = Array.isArray(msg.members) ? msg.members : null;
      state.guest.welcomeDirectives = msg.directives ?? null;
      await state.guest.receive.receive({ data: b64decode(msg.data), admit, seq: msg.seq });
      break;
    }
    case 'outcome': await guestOutcome(msg.outcome || {}); break;
    case 'host-departed':
      // Ruling k: the host's seat has ended. Freeze the room for this client
      // and, if this guest is the admin and in the group, finish the removal.
      if (state.directives) state.directives.host = null;
      state.hostDeparted = true;
      if (state.inGroup && state.admin === state.clientId) await guestRemoveDeparted();
      break;
    case 'knock-withdrawn': cohostWithdrawn(msg); break;
    case 'meeting_ended': endedByModerator('meetingEnded'); break;
    // Send to waiting room: the pass for the knock after the close that follows.
    case 'returned': state.guest.returnPass = typeof msg.returnPass === 'string' ? msg.returnPass : null; break;
    case 'error':
      if (shareRefused(msg)) break;
      if (poolRefused(msg)) break;
      if (directiveRefused(msg)) break; // a co-host's refused mute or removal
      if (msg.code === 'no-media-slot') {
        // P-S D1: admitted without media. Not fatal: keep the membership and
        // the roster, say so, and retry on each member-left (below).
        log('guest: no media slot; admitted without media until one frees');
        guestStatus('No media slot free — you are admitted; waiting for media');
        state.noMediaSlot = true;
        break;
      }
      if (msg.code === 'media-failed') { mediaFailed(); break; }
      throw new Error(msg.error);
    default:
      if (!state.inGroup) {
        log(`guest: ignoring ${msg.type} before admission`);
        break;
      }
      switch (msg.type) {
        case 'offer': await handleOffer(msg.sdp); break;
        case 'media-ready':
          log('JVB accepted media transport');
          state.shareSlots = msg.shareSlots ?? 0; publish();
          break;
        case 'share-state': onShareState(msg); break;
        case 'host-directive': onHostDirective(msg); break;
        case 'mls-commit': await onMlsCommit(msg); break;
        case 'chat': onChat(msg); break;
        case 'chat-refused': onChatRefused(msg); break;
        case 'direct': onDirect(msg); break;
        case 'direct-refused': onDirectRefused(msg); break;
        case 'knock': await cohostKnock(msg); break;
        // A co-host hears a removal's fresh invite; the share panel takes the link (adapter.ts).
        case 'invite-rotated': flashNotice('Guest removed — invite link refreshed'); publish(); break;
        case 'bridge-token': openBridge(msg.token); break;
        case 'page-map': onPageMap(msg); break;
        case 'member-joined':
          state.members.add(msg.clientId);
          if (msg.admin) state.admin = msg.admin;
          publish();
          break;
        case 'member-left':
          state.members.delete(msg.clientId);
          dropPair(msg.clientId);
          dropDepartedRole(msg.clientId);
          if (msg.admin) state.admin = msg.admin;
          publish();
          dropTiles(`${msg.clientId}/`);
          dropTiles(`${msg.clientId}.share/`);
          if (state.admin === state.clientId && state.inGroup) await guestRemoveDeparted();
          if (state.noMediaSlot) {
            state.noMediaSlot = false;
            send({ type: 'media-join' });
          }
          break;
        default: log(`guest: ignoring ${msg.type}`); break;
      }
      break;
  }
}

function guestWaiting() {
  const admission = state.guest.admission;
  state.guest.startedAt = Date.now();
  state.guest.knocking = true;
  clearTimeout(state.guest.timer);
  // Sent here by a moderator: the line says so, and never turns into "the host may be away".
  if (state.guest.returned) { guestStatus(admission.RETURNED_TEXT); return; }
  guestStatus(admission.waitingText(0));
  state.guest.timer = setTimeout(
    () => guestStatus(admission.waitingText(admission.WAITING_LATE_AFTER_MS)),
    admission.WAITING_LATE_AFTER_MS,
  );
}

function guestStatus(text) {
  const el = $('status');
  if (el) el.textContent = text;
  if (state.guest) {
    state.guest.status = text;
    publish();
  }
}


async function guestRemoveDeparted() {
  const host = state.mls.group_extensions(state.groupId).latchHost.signatureKey;
  const hostLeaf = state.mls.members(state.groupId).find(m => bytesEqual(m.signatureKey, host));
  // Ruling k: a bare member-left never removes the host. A removal-only commit
  // is allowed only once the room is frozen: host-departed was received, or
  // the host leaf is already gone from the group. After that, every leaf other
  // than self whose id is no longer in state.members is removed.
  if (!state.hostDeparted && hostLeaf) return;
  const targets = [];
  for (const leaf of state.mls.members(state.groupId)) {
    const id = dec.decode(leaf.identity);
    if (id !== state.clientId && !state.members.has(id)) targets.push(leaf.index);
  }
  if (targets.length > 0) await removeMembers(targets);
}

async function removeMembers(indices) {
  const commit = state.mls.remove_members(state.groupId, new Uint32Array(indices));
  send({ type: 'mls-commit', data: b64encode(commit) });
  await refreshMediaKey({ wipe: true });
  log(`removed ${indices.length} member(s) from MLS`);
}

async function guestOutcome(outcome) {
  const guest = state.guest;
  // The server closes the connection right after a terminal outcome, and that
  // close can arrive while the decision is still being verified. Mark the
  // decision synchronously, and record a drop that lands while it is pending:
  // a genuine drop during verification is not routed by the outcome itself,
  // so swallowing it would leave the guest on a dead socket (Slice C note).
  guest.decisionPending = true;
  guest.droppedWhilePending = false;
  const decision = await guest.outcomes.accept({
    knockId: outcome.knockId ? b64decode(outcome.knockId) : new Uint8Array(0),
    decision: outcome.decision,
    tag: outcome.tag ? b64decode(outcome.tag) : null,
  });
  guest.decisionPending = false;
  const dropped = guest.droppedWhilePending;
  guest.droppedWhilePending = false;
  if (!decision) {
    // An ignored outcome settles nothing, so a drop recorded while it was
    // being verified still counts as a drop.
    if (dropped) guestDropped();
    return;
  }
  log(`guest: outcome ${decision.reason} (${decision.label})`);
  guestStatus(`${decision.message} — ${decision.label}`);
  if (decision.effect === 'stay') {
    if (dropped) guestDropped();
    return;
  }
  guestBackToGate(decision.reason, decision.message, decision.label);
}

async function guestAdmitted(seq) {
  clearTimeout(state.guest.timer);
  state.inGroup = true;
  state.guest.knocking = false;
  state.guest.returned = false;
  // The knock is answered, so its line leaves the status the room shows (guestStatus publishes).
  guestStatus('');
  if (seq !== undefined) state.lastSeq = seq;
  if (state.guest.welcomeRoster) state.members = new Set(state.guest.welcomeRoster);
  if (state.guest.welcomeDirectives) applyDirectiveState(state.guest.welcomeDirectives);
  // The Welcome admitted the guest into the seat it holds (B2), so it readies
  // there. The package the host fetched is single-use and gone, so a fresh
  // one is uploaded first — the server refuses ready without it.
  const generation = state.generation;
  const response = await fetch(`/api/rooms/${state.roomId}/keypackages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ clientId: state.clientId, keyPackage: b64encode(state.mls.key_package()) }),
  });
  sessionStillActive(generation);
  if (!response.ok) throw new Error(`key package upload: ${response.status}`);
  send({ type: 'ready' });
  await refreshMediaKey();
  await startMedia();
  log(`joined ${state.roomId} as ${state.clientId}`);
}

// guestKnockAgain ends this guest's visit on this device (group, media, socket)
// and knocks again with a new clientId, key package and knockId, keeping the name.
function guestKnockAgain() {
  const guest = state.guest;
  const generation = state.generation;
  clearTimeout(guest.timer);
  state.authority?.close(); // before the group goes: retiring the serial needs it
  try { if (state.mls && state.groupId) state.mls.delete_group(state.groupId); } catch { /* no group yet */ }
  state.mls?.free?.();
  state.ws = state.mls = state.authority = null;
  state.inGroup = false; state.noMediaSlot = false;
  // Sends sealed in the old group never echo on the new socket.
  state.chat.pending = []; state.chat.foreignCommits = 0;
  publish();
  dropMedia();
  state.clientId = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  guestKnock(generation, guest.name).catch(() => {
    if (generation === state.generation) guestBackToGate();
  });
}

// Send to waiting room (plan 2026-11-25): a moderator moved this guest back to
// the waiting room. It knocks again with the server's return pass, and this
// spends none of the one automatic re-knock a real drop gets. The chat from
// before is not kept (owner decision); the waiting line says so.
function guestReturnedToWaiting() {
  const guest = state.guest;
  if (!guest) return;
  log('guest: moved to the waiting room; knocking again');
  guest.returned = true;
  resetChat();
  guestKnockAgain();
}

function guestDropped() {
  const guest = state.guest;
  if (!guest) return;
  if (guest.decisionPending) { guest.droppedWhilePending = true; return; }
  if (guest.admission.mayReknock(guest.reknocks)) {
    // One automatic re-knock with a new clientId, key package and knockId; the
    // old knockId state is abandoned, not reused (3.5).
    guest.reknocks += 1;
    log('guest: connection dropped; one re-knock');
    guestKnockAgain();
    return;
  }
  guestBackToGate();
}

function guestBackToGate(reason, message, label) {
  clearTimeout(state.guest?.timer);
  // A knock from the gate is a new knock, never a return from the room.
  if (state.guest) { state.guest.returned = false; state.guest.returnPass = null; }
  try { if (state.mls && state.groupId) state.mls.delete_group(state.groupId); } catch { /* no group to discard */ }
  leave();
  // CALL-01 owner ruling: admission outcomes go back to the gate, but a lost
  // line and a full room are endings the room shows as a card.
  if (!reason) { end('lostLine'); return; }
  if (reason === 'full') { end('full'); return; }
  state.guest?.onState?.({ phase: 'gate', reason, message, label });
}

// --- Slice D host flow (spec 1.7, 1.8, 2.1, 2.6, 3.5) ----------------------
// The creator token and S arrive from the React shell through `attachHost`;
// nothing here imports admission logic directly. The host presents the token
// once, on its first /ws, creates the group (whose `latch_host` names its own
// leaf), and answers knocks through the admission module handed down with it.

function hexKey(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function attachHost(invite) {
  state.guest = null;
  state.host = {
    secret: invite.secret, admission: invite.admission, creatorToken: invite.creatorToken,
    keys: null, sessionToken: '', awaitingJoin: false, admitted: null,
    prompts: new Map(), departed: new Set(), admitting: new Set(), names: new Map(),
    invite: null, liveSecret: false, rotatePending: false,
    // Host reclaim: `everJoined` tells a refusal at the door from a drop, and
    // `pass` marks a host link opened while people are in the group without
    // the host: the server lets it end the meeting and nothing else.
    everJoined: false, pass: false,
  };
}

async function joinAsHost(roomId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) throw new Error('room: 1–64 letters, digits, _ or -');
  if (!window.isSecureContext || !('RTCRtpScriptTransform' in window)) {
    throw new Error('a secure context and RTCRtpScriptTransform support are required');
  }
  if (state.ws || state.mls) return;
  state.directives = freshDirectives(); state.readySent = false;
  $('join').disabled = true; $('leave').disabled = false;
  const generation = ++state.generation;
  resetChat();
  state.roomId = roomId; state.groupId = enc.encode(roomId);
  state.clientId = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  state.host.keys = await state.host.admission.deriveAdmissionKeys(state.host.secret, roomId);
  sessionStillActive(generation);
  state.host.admitted = state.host.admission.createHostAdmission({
    keys: state.host.keys, roomId,
    // Every failure here is one guest's (R2-M2): a 403 can follow a mid-flight
    // host-authority move, so none of them may end the host session.
    fetchKeyPackage: async targetId => {
      const failed = reason => {
        sessionStillActive(generation);
        return new state.host.admission.KeyPackageFetchError(reason);
      };
      let res;
      try {
        res = await fetch(`/api/rooms/${state.roomId}/keypackages/${targetId}`, {
          headers: { Authorization: `Bearer ${state.token}` },
        });
      } catch (error) {
        throw failed(error?.name === 'AbortError' ? 'abort' : 'network');
      }
      sessionStillActive(generation);
      if (res.status === 404) return null;
      if (!res.ok) throw failed(`status ${res.status}`);
      let keyPackage;
      try {
        keyPackage = b64decode((await res.json()).keyPackage);
      } catch {
        throw failed('malformed body');
      }
      sessionStillActive(generation);
      return keyPackage;
    },
    // Check 3 runs through the read-only preflight, never a built commit.
    verifyKeyPackageIdentity: (keyPackage, targetId) =>
      state.mls.verify_key_package_identity(keyPackage, enc.encode(targetId)),
    groupClientIds: () => state.mls.members(state.groupId).map(m => dec.decode(m.identity)),
    groupEpoch: () => state.mls.epoch(state.groupId),
    // Only a `member-left` reports a departure; an admitted member that has
    // not readied yet is absent from the roster without being gone.
    serverReportsDeparted: targetId => state.host.departed.has(targetId),
    removeMember: targetId => removeMember(targetId),
    addMember: async (targetId, keyPackage) => {
      sessionStillActive(generation);
      let added;
      try {
        added = state.mls.add_member(state.groupId, keyPackage, enc.encode(targetId));
      } catch (error) {
        const rejected = state.host.admission.classifyGuestKeyPackageError(error);
        // The preflight refusal (a guest whose build lacks media v2) is the guest's decision
        // copy; the host's own record says why, so the refusal is never silent on either side.
        if (rejected && classifyMediaFailure(error) === 'incompatible') log('a guest was refused: its Latch build does not support media v2');
        throw rejected ?? error;
      }
      const { commit, welcome } = added;
      send({ type: 'mls-commit', data: b64encode(commit) });
      sessionStillActive(generation);
      await refreshMediaKey();
      return welcome;
    },
    sendWelcome: (targetId, welcome, admit) => {
      sessionStillActive(generation);
      // Nested payload objects only: the Welcome by itself is no longer an
      // admit, and the server never parses either half (1.6).
      send({ type: 'mls-welcome', to: targetId, data: b64encode(welcome),
        admit: { knockId: b64encode(admit.knockId), admitAuth: b64encode(admit.admitAuth) } });
    },
    sendDecision: (targetId, knockId, decision, tag) => {
      send({ type: 'outcome', outcome: { knockId: b64encode(knockId), decision, tag: b64encode(tag) } });
    },
    isKnockListed: knockId => state.host.prompts.has(hexKey(knockId)),
    record: event => log(`host: ${event}`),
  });
  const mls = await createMlsClient(state.clientId);
  if (generation !== state.generation) { mls.free(); return; }
  state.mls = mls;
  // The authority owns the worker; the first install (after the group exists) creates it.
  state.authority = createMediaAuthority({
    mls, groupId: () => state.groupId, reattach: reattachTransforms,
    onFatal: error => { if (generation === state.generation) failSession(error); },
  });
  exposeWorkerStats(state.authority);
  // The token goes out on this first /ws; a reconnect inside the host grace
  // presents the session token from `joined` instead, never this again. The
  // token is the host pass: it stays good while the room lives, and the
  // host link carries it for a reclaim from a new tab.
  const creatorToken = state.host.creatorToken;
  state.host.creatorToken = '';
  hostOpenSocket(generation, creatorToken ? { creatorToken } : {});
}

function hostOpenSocket(generation, opts = {}) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.readySent = false;
  state.ws = ws;
  // The room and client IDs, with the creator token on the first connect or
  // the session token on a reconnect inside the host grace (never both),
  // travel in the first message, never in the URL (SEC-TOK-1). It goes out
  // on this socket alone, once it opens, under the generation guard the other
  // handlers use; never through send().
  const auth = { type: 'auth', room: state.roomId, clientId: state.clientId };
  if (opts.creatorToken) auth.creatorToken = opts.creatorToken;
  if (opts.sessionToken) auth.sessionToken = opts.sessionToken;
  ws.onopen = () => {
    if (generation !== state.generation) return;
    ws.send(JSON.stringify(auth));
  };
  let messages = Promise.resolve();
  ws.onmessage = event => {
    messages = messages.then(async () => {
      if (generation !== state.generation) return;
      await handleHostMessage(JSON.parse(event.data));
    }).catch(error => { if (generation === state.generation) failSession(error); });
  };
  ws.onclose = event => {
    if (generation !== state.generation) return;
    // Slice 4: the host's own End meeting closes this socket too; no reconnect.
    if (event?.code === 1008 && event.reason === 'meeting-ended') { endedByModerator('meetingEnded'); return; }
    // Host reclaim: the host link opened while the host is connected
    // elsewhere, or after the room ended. Neither is a drop to reconnect.
    if (event?.code === 1008 && state.host && !state.host.everJoined && (event.reason === 'host-here' || event.reason === 'no-host')) {
      leave();
      end(event.reason === 'host-here' ? 'hostHere' : 'roomGone');
      return;
    }
    hostDropped();
  };
  // An error is always followed by close in the same task, so onclose alone
  // decides. Handling both reached hostDropped twice for one drop, and the
  // second call ended the session as a refused reconnect (F-3).
  ws.onerror = () => {};
}

async function handleHostMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      state.host.everJoined = true;
      if (msg.hostPass) {
        // Host reclaim with people in the group: the group knows the host by
        // the old tab's key, so this tab stays outside it. No key package,
        // no group, no media: camera and mic go off, and the room offers End
        // meeting for all or leaving it running.
        state.host.pass = true;
        state.token = msg.token;
        state.host.awaitingJoin = false;
        state.localStream?.getTracks().forEach(track => track.stop());
        publish();
        log(`joined ${state.roomId} with the host pass`);
        break;
      }
      state.admin = msg.admin; state.token = msg.token; state.lastSeq = msg.seq || 0;
      if (msg.directives) applyDirectiveState(msg.directives);
      state.members = new Set(msg.members || []);
      state.host.sessionToken = msg.token;
      state.host.awaitingJoin = false;
      const generation = state.generation;
      const response = await fetch(`/api/rooms/${state.roomId}/keypackages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ clientId: state.clientId, keyPackage: b64encode(state.mls.key_package()) }),
      });
      sessionStillActive(generation);
      if (!response.ok) throw new Error(`key package upload: ${response.status}`);
      if (!state.inGroup) {
        // First join: create the group, whose `latch_host` names this leaf
        // (1.10). A reconnect keeps the intact MLS state and only reclaims
        // the seat; the server re-sends the knocks still open.
        state.mls.create_group(state.groupId); state.inGroup = true;
        await refreshMediaKey();
        send({ type: 'ready' });
        announceSelf();
        await startMedia();
        state.host.admitted?.requestOp?.('create', () => {
          send({ type: 'invite-create' });
        });
      } else {
        for (const prompt of state.host.prompts.values()) prompt.root.remove();
        state.host.prompts.clear();
        publish();
        await refreshMediaKey();
        send({ type: 'ready' });
        announceSelf();
        // The server knows which Welcomes produced a leaf but have not yet
        // reached ready. Replace local inference with that authoritative set;
        // roster members resolve any missed member-joined event.
        state.host.admitting = new Set(msg.admitting || []);
        for (const id of state.members) state.host.admitting.delete(id);
        await removeDepartedOnReclaim(state.host.admitting);
        await restartMedia();
        if (!state.host.liveSecret || state.host.admitted?.op === 'unknown') {
          hostRotateInvite();
        }
      }
      log(`joined ${state.roomId} as ${state.clientId} (host)`);
      break;
    }
    case 'invite-created': {
      if (msg.invite) {
        state.host.invite = { inviteId: msg.invite.inviteId, inviteSecret: msg.invite.inviteSecret };
        state.host.liveSecret = true;
      }
      state.host.rotatePending = false;
      state.host.admitted?.ackOp?.();
      publish();
      break;
    }
    // A removal rotated the invite on the server (the removed guest still held
    // the link). The waiting room stays, and no invite op of ours is in it.
    case 'invite-rotated': {
      if (msg.invite?.inviteId && msg.invite.inviteSecret) {
        state.host.invite = { inviteId: msg.invite.inviteId, inviteSecret: msg.invite.inviteSecret };
        state.host.liveSecret = true;
      }
      flashNotice('Guest removed — invite link refreshed');
      publish();
      break;
    }
    case 'invite-revoked': {
      if (state.host.rotatePending) {
        send({ type: 'invite-create' });
      } else {
        state.host.invite = null;
        state.host.liveSecret = false;
        state.host.admitted?.ackOp?.();
        publish();
      }
      break;
    }
    case 'knock': await hostKnock(msg); break;
    case 'knock-withdrawn': hostWithdrawn(msg); break;
    case 'member-joined':
      state.members.add(msg.clientId);
      state.host.departed.delete(msg.clientId);
      state.host.admitting.delete(msg.clientId);
      if (msg.admin) state.admin = msg.admin;
      publish();
      // The names go out once the newcomer is a member: at its Let in it was not yet one.
      announceSelf();
      // No auto-add: the only way in is a host Let in (1.7).
      break;
    case 'member-left': {
      state.members.delete(msg.clientId);
      dropPair(msg.clientId);
      if (state.directives) state.directives.grants.ids = state.directives.grants.ids.filter(id => id !== msg.clientId);
      dropDepartedRole(msg.clientId);
      publish();
      state.host.departed.add(msg.clientId);
      state.host.admitting.delete(msg.clientId);
      if (msg.admin) state.admin = msg.admin;
      dropTiles(`${msg.clientId}/`);
      dropTiles(`${msg.clientId}.share/`);
      // Departures are host-committed Removes (3.6).
      if (state.inGroup) await removeMember(msg.clientId);
      if (state.noMediaSlot) {
        state.noMediaSlot = false;
        send({ type: 'media-join' });
      }
      break;
    }
    case 'offer': await handleOffer(msg.sdp); break;
    case 'media-ready':
      log('JVB accepted media transport');
      state.shareSlots = msg.shareSlots ?? 0; publish();
      break;
    case 'share-state': onShareState(msg); break;
    case 'host-directive': onHostDirective(msg); break;
    case 'mls-commit': await onMlsCommit(msg); break;
    case 'chat': onChat(msg); break;
    case 'chat-refused': onChatRefused(msg); break;
    case 'direct': onDirect(msg); break;
    case 'direct-refused': onDirectRefused(msg); break;
    case 'bridge-token': openBridge(msg.token); break;
    case 'page-map': onPageMap(msg); break;
    case 'meeting_ended': endedByModerator('meetingEnded'); break;
    case 'error':
      // P-S D1 (G-D1-4): the host's own no-media-slot refusal gets its own
      // branch: a status line, and a retry on each member-left. Deliberately
      // not a welcome refusal — no member is removed and membership never
      // rolls back.
      if (shareRefused(msg)) break;
      if (poolRefused(msg)) break;
      if (directiveRefused(msg)) break;
      if (msg.code === 'no-media-slot') {
        log('host: no media slot; waiting for one to free');
        state.noMediaSlot = true;
        break;
      }
      // Only a coded operational refusal is survivable; an uncoded error is an
      // integrity or authority failure and ends the session.
      if (HOST_SURVIVABLE_ERRORS.has(msg.code)) { await hostWelcomeRefused(msg); break; }
      // After the survivable set, so media-failed can never be made survivable.
      if (msg.code === 'media-failed') { mediaFailed(); break; }
      throw new Error(msg.error);
    default: log(`host: ignoring ${msg.type} before admission`); break;
  }
}

const HOST_SURVIVABLE_ERRORS = new Set(['room-full', 'welcome-target-gone']);

// The Add commit for this guest is already out but no Welcome will follow, so
// the leaf is dead weight: remove it. On room-full the server closes the guest.
async function hostWelcomeRefused(msg) {
  log(`host: welcome to ${msg.clientId} refused (${msg.code})`);
  state.host.admitting.delete(msg.clientId);
  if (state.inGroup && msg.clientId) await removeMember(msg.clientId);
}

async function hostKnock(msg) {
  let knock;
  try {
    knock = {
      clientId: msg.clientId,
      knockId: b64decode(msg.knock.knockId),
      kpHash: b64decode(msg.knock.kpHash),
      proof: b64decode(msg.knock.proof),
      nameCt: b64decode(msg.knock.nameCt),
    };
  } catch {
    // A knock is untrusted input relayed by the server: an undecodable one is
    // dropped, never a reason to end the host session.
    log(`host: dropped an undecodable knock from ${msg.clientId}`);
    return;
  }
  const view = await state.host.admitted.present(knock);
  // Nothing to show for a knock this host instance already answered (3.9).
  if (!view) return;
  const root = document.createElement('div');
  root.className = 'host-knock';
  const label = document.createElement('span');
  label.textContent = `${view.name} is waiting`;
  const letIn = document.createElement('button');
  letIn.type = 'button'; letIn.className = 'btn'; letIn.textContent = 'Let in';
  const notNow = document.createElement('button');
  notNow.type = 'button'; notNow.className = 'btn btn-quiet'; notNow.textContent = 'Not now';
  const deny = document.createElement('button');
  deny.type = 'button'; deny.className = 'btn btn-quiet'; deny.textContent = 'Not today';
  const retry = document.createElement('span');
  const key = hexKey(knock.knockId);
  // The waiting room in "Who's here" answers through this same prompt.
  const prompt = { root, name: view.name, busy: false, retry: '', clientId: knock.clientId, returning: msg.knock.returning === true };
  const done = () => { root.remove(); state.host.prompts.delete(key); publish(); };
  const answer = work => {
    letIn.disabled = notNow.disabled = deny.disabled = true;
    prompt.busy = true; publish();
    return work(knock).then(result => {
      // A failed KeyPackage fetch is this guest's alone (R2-M2): the knock is
      // not final, so the prompt stays and Let in can be pressed again.
      if (result === 'retry') {
        retry.textContent = prompt.retry = state.host.admission.LET_IN_RETRY;
        letIn.disabled = notNow.disabled = deny.disabled = false;
        prompt.busy = false; publish();
        return;
      }
      done();
    }, error => { done(); failSession(error); });
  };
  const actions = {
    letIn: () => answer(async k => {
      state.host.admitting.add(k.clientId);
      let admitted = false;
      try {
        const result = await state.host.admitted.letIn(k);
        admitted = result === 'admitted';
        if (admitted) state.host.names.set(k.clientId, view.name);
        return result;
      } finally {
        if (!admitted) state.host.admitting.delete(k.clientId);
      }
    }),
    notNow: () => answer(k => state.host.admitted.notNow(k)),
    deny: () => answer(k => state.host.admitted.deny(k)),
  };
  // Returns the answer's promise, so Admit all can let guests in one at a time (Slice 5).
  prompt.act = action => (!prompt.busy && Object.hasOwn(actions, action) ? actions[action]() : undefined);
  letIn.addEventListener('click', actions.letIn);
  notNow.addEventListener('click', actions.notNow);
  deny.addEventListener('click', actions.deny);
  root.append(label, letIn, notNow, deny, retry);
  state.host.prompts.set(key, prompt);
  $('notices').append(root);
  publish();
}

function answerKnock(key, action) {
  if (state.host) { state.host.prompts.get(key)?.act(action); return; }
  // Slice 5: a co-host relays Let in or Not today to the host; Not now is the host's alone.
  const p = state.cohostWaiting.get(key);
  if (!p || p.busy || (action !== 'letIn' && action !== 'deny') || !isModerator(state.clientId)) return;
  markRelayBusy(p);
  sendModeration({ action: action === 'letIn' ? 'admit_guest' : 'deny_guest', target: p.clientId });
  publish();
}

function hostWithdrawn(msg) {
  const host = state.host;
  if (!host) return;
  const rawKnockId = msg.knock?.knockId || msg.knockId;
  if (!rawKnockId) return;
  const knockIdBytes = b64decode(rawKnockId);
  const key = hexKey(knockIdBytes);
  host.prompts.get(key)?.root.remove();
  host.prompts.delete(key);
  host.admitted?.withdraw?.(knockIdBytes);
  publish();
}

function hostDropped() {
  const host = state.host;
  if (!host) return;
  if (host.pass) { leave(); end('lostLine'); return; } // a pass holder has no seat to reconnect to
  host.rotatePending = false;
  host.admitted?.onSocketLoss?.();
  // A close that lands while a reconnect is still joining means the server
  // refused it (the grace lapsed or the seat is gone): the join never landed,
  // so trying again would loop. A reload is not a reconnect at all — it loses
  // host, and the room freezes (3.5, 3.6).
  if (host.awaitingJoin) { failSession(new Error('host reconnect refused')); return; }
  // Reconnect inside the host grace with the same clientId and the session
  // token issued at `joined`, and keep host. The seen-set survives because
  // the instance does (1.8).
  if (state.mls && state.groupId && state.inGroup && host.sessionToken) {
    host.awaitingJoin = true;
    hostOpenSocket(state.generation, { sessionToken: host.sessionToken });
    return;
  }
  failSession(new Error('signaling connection closed'));
}

function hostRotateInvite() {
  if (!state.host) return;
  state.host.rotatePending = true;
  if (state.host.admitted?.requestRotate) {
    state.host.admitted.requestRotate(() => {
      send({ type: 'invite-revoke', all: true });
    });
  } else {
    send({ type: 'invite-revoke', all: true });
  }
}

function hostRevokeAllInvites() {
  if (!state.host) return;
  state.host.rotatePending = false;
  if (state.host.admitted?.requestRevokeAll) {
    state.host.admitted.requestRevokeAll(() => {
      send({ type: 'invite-revoke', all: true });
    });
  } else {
    send({ type: 'invite-revoke', all: true });
  }
}

// The server expires the old endpoint on disconnect, so the dead peer
// connection and its tiles go before media is negotiated fresh.
function dropMedia() {
  endShare();
  state.pc?.close(); state.pc = null;
  for (const tile of state.remoteTiles.values()) tile.remove();
  state.remoteTiles.clear();
  dropShareAudio();
  $('grid').replaceChildren();
  publish();
}

async function restartMedia() {
  dropMedia();
  await startMedia();
}

// Wired by the React adapter after it renders the controls. Nothing here touches the DOM at import time.
// Step out is the room dock's button, which calls stepOut() through the adapter.
function bindControls() {
  if (state.guest) {
    // The password gate already passed in the React shell, so the guest flow
    // starts without a second Join click.
    // A camera refusal can't reach here: the pre-join holds it before the mount (C1).
    joinAsGuest($('room').value.trim()).catch(error => {
      log(`session stopped: ${error.message}`);
      guestBackToGate();
    });
  } else if (state.host) {
    // The creator token and S are already in hand, so the host flow starts
    // without a second Join click.
    joinAsHost($('room').value.trim()).catch(error => {
      log(`session stopped: ${error.message}`);
      failSession(error);
    });
  }
}
globalThis.__latchLegacy = {
  join, leave, bindControls, attachGuest, attachHost, attachMedia, attachView, setMic, setCamera, replaceLocalTrack, stepOut, answerKnock, shareScreen, stopSharing,
  setShareSound,
  rotateInvite: hostRotateInvite, revokeAllInvites: hostRevokeAllInvites,
  spotlight, clearSpotlight, setMultiPinAll, grantMultiPin,
  attachChat, sendChat, sendDirect,
  muteParticipant, muteAll, removeParticipant, sendToWaiting, setCohost, lockRoom, endMeeting, admitAll,
  setGuestShareDisabled, setGuestChatDisabled,
  setVisibleTiles,
  askVerify,
};
