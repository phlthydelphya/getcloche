// @vitest-environment node
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { expect, it } from 'vitest';
import { LatchClient } from '../../pkg-node/latch_mls.js';
import * as admission from './index';
import type { HostAdmissionDeps } from './host';

const bytes = (s: string) => new TextEncoder().encode(s);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

// Real app.js wiring and real admission authentication/OpenMLS. Only the DOM,
// media installer and Delivery Service are replaced. The DS models ws.go's
// current-sequence Welcome and withholding of room traffic before admission.
async function roomFixture() {
  const roomId = 'welcome-sequence-room';
  const room = bytes(roomId);
  const secret = admission.generateRoomSecret();
  const actors = new Map<string, any>();
  const elements = new Map<string, any>();
  const node = () => ({ textContent: '', disabled: false, replaceChildren() {}, remove() {} });
  const document = {
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    },
    querySelectorAll: () => [],
  };
  let deliver: (m: any) => void = () => {};
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor(_url: string) {}
    send(data: string) { deliver(JSON.parse(data)); }
    close() {}
  }
  const paused = deferred();
  const release = deferred();
  const secondWindow = deferred();
  let pauseNextInstall = false;
  let host: any;
  const context = vm.createContext({
    document, TextEncoder, TextDecoder, Uint8Array, URLSearchParams,
    setTimeout, clearTimeout, crypto: webcrypto, WebSocket: Socket,
    window: { isSecureContext: true, RTCRtpScriptTransform() {} },
    location: { protocol: 'https:', host: 'example.test' },
    b64encode: b64, b64decode: unb64,
    createMlsClient: async (id: string) => { host = new LatchClient(bytes(id)); return host; },
    fetch: async (url: string, options: { method?: string }) => {
      const actor = actors.get(url.split('/').at(-1)!);
      return { ok: true, status: options.method === 'POST' ? 204 : 200,
        json: async () => ({ keyPackage: b64(actor.kp) }) };
    },
  });
  const run = (code: string) => vm.runInContext(code, context);
  const source = readFileSync(new URL('../../app.js', import.meta.url), 'utf8').replace(/^import .*\r?\n/, '');
  vm.runInContext(source, context);
  context.createMediaAuthority = () => ({ close() {} });
  context.startMedia = async () => {};
  context.refreshMediaKey = async () => {
    if (pauseNextInstall) {
      pauseNextInstall = false;
      paused.resolve();
      await release.promise;
    }
  };
  context.attachHost({ secret, creatorToken: '', admission: {
    ...admission,
    createHostAdmission: (deps: HostAdmissionDeps) => admission.createHostAdmission({
      ...deps,
      record: event => { if (event === 'window-enter:2') secondWindow.resolve(); },
    }),
  } });
  await context.joinAsHost(roomId);
  const hostId = run('state.clientId');
  await context.handleHostMessage({ type: 'joined', admin: hostId, token: '', members: [hostId], seq: 0 });
  run('state.host.admitted.ackOp()');
  let seq = 0;
  let hostMessages = Promise.resolve();
  const events: string[] = [];
  try {
    for (const id of ['member', 'departed', 'guest-a', 'guest-b']) {
      const mls = new LatchClient(bytes(id));
      actors.set(id, { id, mls, kp: mls.key_package(), serverAdmitted: false,
        inGroup: false, lastSeq: 0, messages: Promise.resolve() });
    }
    for (const id of ['member', 'departed']) {
      const actor = actors.get(id)!;
      const added = host.add_member(room, actor.kp, bytes(id));
      seq++;
      for (const other of actors.values()) {
        if (other.inGroup) {
          other.mls.process_message(room, added.commit);
          other.mls.accept_staged_commit(room);
          other.lastSeq = seq;
        }
      }
      actor.mls.join_from_welcome(added.welcome);
      actor.serverAdmitted = actor.inGroup = true;
      actor.lastSeq = seq;
    }
    context.setupSeq = seq;
    run('state.lastSeq = setupSeq');
    const keys = run('state.host.keys');
    for (const id of ['guest-a', 'guest-b']) {
      const actor = actors.get(id)!;
      actor.knock = { clientId: id, ...await admission.createKnock(keys, roomId, id, actor.kp, 'Participant') };
      actor.receive = admission.createGuestReceive({
        keys, roomId, clientId: id, kpHash: actor.knock.kpHash, knockId: actor.knock.knockId,
        joinFromWelcome: data => {
          const groupId = actor.mls.join_from_welcome(data);
          return { groupId, latchHost: actor.mls.group_extensions(groupId).latchHost.signatureKey,
            memberSignatureKeys: actor.mls.members(groupId).map((m: any) => m.signatureKey) };
        },
        discardAndReturnToGate: () => { throw new Error('unexpected admission refusal'); },
        onAdmitted: welcomeSeq => { actor.inGroup = true; actor.lastSeq = welcomeSeq; },
      });
      context.knock = actor.knock;
      run('state.host.prompts.set(hexKey(knock.knockId), {})');
    }
    const receiveCommit = (actor: any, message: any) => {
      if (!actor.inGroup || message.seq <= actor.lastSeq) return;
      expect(message.seq, 'ordered commit after Welcome').toBe(actor.lastSeq + 1);
      actor.mls.process_message(room, unb64(message.data));
      actor.mls.accept_staged_commit(room);
      actor.lastSeq = message.seq;
    };
    deliver = message => {
      if (message.type === 'mls-commit') {
        const envelope = { ...message, from: hostId, seq: ++seq };
        events.push('commit');
        hostMessages = hostMessages.then(() => context.onMlsCommit(envelope));
        for (const actor of actors.values()) {
          if (actor.serverAdmitted) actor.messages = actor.messages.then(() => receiveCommit(actor, envelope));
        }
      } else if (message.type === 'mls-welcome') {
        const actor = actors.get(message.to)!;
        const envelope = { data: unb64(message.data), seq,
          admit: { knockId: unb64(message.admit.knockId), admitAuth: unb64(message.admit.admitAuth) } };
        events.push('welcome:' + actor.id);
        actor.serverAdmitted = true;
        actor.messages = actor.messages.then(async () => {
          expect(await actor.receive.receive(envelope)).toBe('admitted');
        });
      }
    };
    return {
      actors, host, room, paused, release, secondWindow, events, context, run,
      pauseInstall() { pauseNextInstall = true; },
      letIn(id: string) { return run('state.host.admitted').letIn(actors.get(id)!.knock); },
      depart() {
        actors.get('departed')!.serverAdmitted = false;
        return context.handleHostMessage({ type: 'member-left', clientId: 'departed' });
      },
      async drain() {
        await hostMessages;
        for (const actor of actors.values()) await actor.messages;
      },
      assertCurrent(id: string) {
        const actor = actors.get(id)!;
        expect(actor.inGroup, id + ' admitted').toBe(true);
        // Epoch is checked before any further MLS operation, so the regression
        // fails on this assertion, rather than a library epoch mismatch.
        expect(actor.mls.epoch(room), id + ' shares the room epoch').toBe(host.epoch(room));
        expect(actor.lastSeq, id + ' shares the room commit sequence').toBe(seq);
        expect(Buffer.from(actor.mls.export_media_key(room)).equals(Buffer.from(host.export_media_key(room))),
          id + ' shares the room media key').toBe(true);
      },
      close() { host.free(); for (const actor of actors.values()) actor.mls.free(); },
    };
  } catch (error) {
    host?.free();
    for (const actor of actors.values()) actor.mls.free();
    throw error;
  }
}

it('real MLS: a departure during Add-to-Welcome leaves the admitted guest at the room epoch and sequence', async () => {
  const f = await roomFixture();
  try {
    f.pauseInstall();
    const first = f.letIn('guest-a');
    await f.paused.promise;
    const removal = f.depart();
    f.release.resolve();
    expect(await first).toBe('admitted');
    await removal;
    await f.drain();
    f.assertCurrent('guest-a');
    f.assertCurrent('member');
    expect(f.events).toEqual(['commit', 'welcome:guest-a', 'commit']);
  } finally { f.release.resolve(); f.close(); }
});

it('real MLS: overlapping Let in actions leave both guests at the room epoch and sequence', async () => {
  const f = await roomFixture();
  try {
    f.pauseInstall();
    const first = f.letIn('guest-a');
    await f.paused.promise;
    const second = f.letIn('guest-b');
    await f.secondWindow.promise;
    f.release.resolve();
    expect(await first).toBe('admitted');
    expect(await second).toBe('admitted');
    await f.drain();
    f.assertCurrent('guest-a');
    f.assertCurrent('guest-b');
    f.assertCurrent('member');
    expect(f.events).toEqual(['commit', 'welcome:guest-a', 'commit', 'welcome:guest-b']);
  } finally { f.release.resolve(); f.close(); }
});

it('real MLS: ending the session prevents a late Welcome and queued MLS changes', async () => {
  const f = await roomFixture();
  try {
    f.pauseInstall();
    const first = f.letIn('guest-a');
    await f.paused.promise;
    const second = f.letIn('guest-b');
    await f.secondWindow.promise;
    const removal = f.depart();
    const results = Promise.allSettled([first, second, removal]);
    f.run('state.generation++');
    f.release.resolve();
    const settled = await results;
    await f.drain();
    expect(settled.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(f.host.epoch(f.room), 'only the first Add changed the group').toBe(3n);
    expect(f.events, 'no Welcome or queued commit after session end').toEqual(['commit']);
  } finally { f.release.resolve(); f.close(); }
});
