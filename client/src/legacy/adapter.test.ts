import { expect, it, vi } from 'vitest';
import { mountLegacyCall, VIEW_BACKSTOP_MS, getActiveInvite, setActiveInvite, getInviteStatus, setInviteStatus, isSignalingWebSocketUrl, type CallView, type GuestInvite, type HostInvite, type LegacyApi } from './adapter';

function fakeApi() {
  return {
    join: vi.fn(async () => {}),
    leave: vi.fn(),
    bindControls: vi.fn(),
    attachView: vi.fn<(view: ((v: CallView) => void) | null) => void>(),
    setMic: vi.fn(),
    setCamera: vi.fn(),
    stepOut: vi.fn(),
    answerKnock: vi.fn(),
  } satisfies LegacyApi;
}
function fakeWin() {
  return { addEventListener: vi.fn(), removeEventListener: vi.fn() };
}
const VIEW: CallView = {
  role: 'host', security: 'verified', epoch: 4, ended: null, mic: true, camera: false,
  people: [{ id: 'a', name: 'Host', isYou: true }], waiting: [], canInvite: false,
};

it('renders the legacy markup with the route room id and binds it once loaded', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin() });
  for (const id of ['room', 'join', 'status', 'grid']) expect(el.querySelector('#' + id)).toBeTruthy();
  expect((el.querySelector('#room') as HTMLInputElement).value).toBe('demo');
  expect(api.bindControls).not.toHaveBeenCalled();
  await h.ready;
  expect(api.bindControls).toHaveBeenCalledTimes(1);
});

it('mounts the raw log hidden and outside the live region; guest copy keeps #status', () => {
  const el = document.createElement('div');
  mountLegacyCall(el, { roomId: 'demo', load: () => new Promise<LegacyApi>(() => {}), win: fakeWin() });
  const log = el.querySelector<HTMLElement>('#log')!;
  expect(log).toBeTruthy();
  expect(log.hidden).toBe(true);
  expect(log.getAttribute('role')).toBeNull();
  expect(log.getAttribute('aria-live')).toBeNull();
  expect(el.querySelector('#status')!.getAttribute('role')).toBe('status');
});

it('leaves the pill and Step out to the room: no #badge or #leave in the legacy markup', () => {
  const el = document.createElement('div');
  mountLegacyCall(el, { roomId: 'demo', load: async () => fakeApi(), win: fakeWin() });
  expect(el.querySelector('#badge')).toBeNull();
  expect(el.querySelector('#leave')).toBeNull();
});

it('attaches the view before binding, and relays what the call publishes', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const onView = vi.fn();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin(), onView });
  await h.ready;
  expect(api.attachView).toHaveBeenCalledTimes(1);
  expect(api.attachView.mock.invocationCallOrder[0]).toBeLessThan(api.bindControls.mock.invocationCallOrder[0]);
  api.attachView.mock.calls[0][0]!(VIEW);
  await vi.waitFor(() => expect(onView).toHaveBeenCalledWith(VIEW));
});

// Slice 8 Finding 6: views reach the shell at most once a frame, the latest one, and never
// from inside the publish (which can run in a React effect).
it('hands the shell only the latest of a burst of views, on the next frame', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    const api = fakeApi();
    const onView = vi.fn();
    const h = mountLegacyCall(document.createElement('div'), { roomId: 'demo', load: async () => api, win: fakeWin(), onView });
    await h.ready;
    const publish = api.attachView.mock.calls[0][0]!;
    for (let epoch = 5; epoch <= 64; epoch += 1) publish({ ...VIEW, epoch });
    expect(onView).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView).toHaveBeenLastCalledWith({ ...VIEW, epoch: 64 });
    // The backstop timer for that view was cleared with the frame: nothing more arrives.
    vi.advanceTimersByTime(VIEW_BACKSTOP_MS * 2);
    expect(onView).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('a hidden page, which gets no frames, still gets the view from the timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  try {
    const api = fakeApi();
    const onView = vi.fn();
    const h = mountLegacyCall(document.createElement('div'), { roomId: 'demo', load: async () => api, win: fakeWin(), onView });
    await h.ready;
    api.attachView.mock.calls[0][0]!(VIEW);
    vi.advanceTimersByTime(VIEW_BACKSTOP_MS - 1);
    expect(onView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onView).toHaveBeenCalledWith(VIEW);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('a view still waiting for its frame is dropped at unmount', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    const api = fakeApi();
    const onView = vi.fn();
    const h = mountLegacyCall(document.createElement('div'), { roomId: 'demo', load: async () => api, win: fakeWin(), onView });
    await h.ready;
    api.attachView.mock.calls[0][0]!(VIEW);
    h.unmount();
    vi.advanceTimersByTime(VIEW_BACKSTOP_MS * 2);
    expect(onView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('forwards the room controls to the call', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin() });
  await h.ready;
  h.setMic(false);
  h.setCamera(true);
  h.answerKnock('01', 'letIn');
  h.stepOut();
  expect(api.setMic).toHaveBeenCalledWith(false);
  expect(api.setCamera).toHaveBeenCalledWith(true);
  expect(api.answerKnock).toHaveBeenCalledWith('01', 'letIn');
  expect(api.stepOut).toHaveBeenCalledTimes(1);
});

it('unmount detaches the view before it leaves, so nothing is left listening', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin(), onView: vi.fn() });
  await h.ready;
  h.unmount();
  expect(api.attachView).toHaveBeenLastCalledWith(null);
  expect(api.attachView.mock.invocationCallOrder.at(-1)).toBeLessThan(api.leave.mock.invocationCallOrder[0]);
  h.setMic(true);
  h.stepOut();
  expect(api.setMic).not.toHaveBeenCalled();
  expect(api.stepOut).not.toHaveBeenCalled();
});

it('unmount leaves the session, removes listeners and clears the DOM', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const win = fakeWin();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win });
  await h.ready;
  h.unmount();
  expect(api.leave).toHaveBeenCalledTimes(1);
  expect(win.removeEventListener).toHaveBeenCalledWith('pagehide', win.addEventListener.mock.calls[0][1]);
  expect(el.childElementCount).toBe(0);
  h.unmount();
  expect(api.leave).toHaveBeenCalledTimes(1);
});

it('pagehide ends the session', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const win = fakeWin();
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win });
  await h.ready;
  const onPageHide = win.addEventListener.mock.calls.find(c => c[0] === 'pagehide')![1] as () => void;
  onPageHide();
  expect(api.leave).toHaveBeenCalledTimes(1);
});

it('an unmount before the module loads never binds controls (StrictMode double mount)', async () => {
  const el = document.createElement('div');
  const api = fakeApi();
  const first = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin() });
  first.unmount();
  const second = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin() });
  await Promise.all([first.ready, second.ready]);
  expect(api.bindControls).toHaveBeenCalledTimes(1);
});

it('hands S and the admission module to the legacy client when an invite is present', async () => {
  const el = document.createElement('div');
  const api = { ...fakeApi(), attachGuest: vi.fn() } satisfies LegacyApi;
  const invite: GuestInvite = { secret: new Uint8Array(16).fill(7), admission: {} as GuestInvite['admission'] };
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin(), invite });
  await h.ready;
  expect(api.attachGuest).toHaveBeenCalledTimes(1);
  expect(api.attachGuest.mock.calls[0][0]).toBe(invite);
  expect(api.bindControls).toHaveBeenCalledTimes(1);
});

it('hands the creator token to the legacy client when a host invite is present', async () => {
  const el = document.createElement('div');
  const api = { ...fakeApi(), attachHost: vi.fn(), attachGuest: vi.fn() } satisfies LegacyApi;
  const invite: HostInvite = { secret: new Uint8Array(16).fill(7), admission: {} as HostInvite['admission'], creatorToken: 'tok' };
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin(), invite });
  await h.ready;
  expect(api.attachHost).toHaveBeenCalledTimes(1);
  expect(api.attachHost.mock.calls[0][0]).toBe(invite);
  expect(api.attachGuest).not.toHaveBeenCalled();
  expect(api.bindControls).toHaveBeenCalledTimes(1);
});

it('hands the pre-join\'s stream and name to the legacy client once, before it binds (V3)', async () => {
  const el = document.createElement('div');
  const api = { ...fakeApi(), attachMedia: vi.fn() } satisfies LegacyApi;
  const media = { stream: {} as MediaStream, name: 'Ada' };
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin(), media });
  await h.ready;
  expect(api.attachMedia).toHaveBeenCalledTimes(1);
  expect(api.attachMedia.mock.calls[0][0]).toBe(media);
  expect(api.attachMedia.mock.invocationCallOrder[0]).toBeLessThan(api.bindControls.mock.invocationCallOrder[0]);
});

it('tells the legacy client nothing about admission when there is no invite', async () => {
  const el = document.createElement('div');
  const api = { ...fakeApi(), attachGuest: vi.fn() } satisfies LegacyApi;
  const h = mountLegacyCall(el, { roomId: 'demo', load: async () => api, win: fakeWin() });
  await h.ready;
  expect(api.attachGuest).not.toHaveBeenCalled();
});

it('WebSocket interceptor: ignores messages from non-signaling sockets (B2)', () => {
  setActiveInvite(null);
  const other = new window.WebSocket('ws://attacker.test/other');
  other.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'invite-created', invite: { inviteId: 'evil-id', inviteSecret: 'evil-sec' } }),
  }));
  expect(getActiveInvite()).toBeNull();
});

it('WebSocket interceptor: ignores messages from wrong host with signaling path (T2)', () => {
  setActiveInvite(null);
  expect(isSignalingWebSocketUrl('ws://attacker.test/ws')).toBe(false);
  const other = new window.WebSocket('ws://attacker.test/ws');
  other.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'invite-created', invite: { inviteId: 'evil-id', inviteSecret: 'evil-sec' } }),
  }));
  expect(getActiveInvite()).toBeNull();
});

it('WebSocket interceptor: ignores messages from same host with wrong path (T2)', () => {
  setActiveInvite(null);
  expect(isSignalingWebSocketUrl(`ws://${window.location.host}/other`)).toBe(false);
  expect(isSignalingWebSocketUrl('/other')).toBe(false);
  const other = new window.WebSocket(`ws://${window.location.host}/other`);
  other.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'invite-created', invite: { inviteId: 'evil-id', inviteSecret: 'evil-sec' } }),
  }));
  expect(getActiveInvite()).toBeNull();
});

it('WebSocket interceptor: accepts messages from signaling socket (B2)', () => {
  setActiveInvite(null);
  const signalWs = new window.WebSocket(`ws://${window.location.host}/ws?room=demo&clientId=host`);
  signalWs.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'invite-created', invite: { inviteId: 'good-id', inviteSecret: 'good-sec' } }),
  }));
  expect(getActiveInvite()).toEqual({ inviteId: 'good-id', inviteSecret: 'good-sec' });
});

it('WebSocket interceptor: a removal\'s invite-rotated replaces the link, and leaves the host\'s own Rotate to finish', () => {
  setActiveInvite({ inviteId: 'old-id', inviteSecret: 'old-sec' });
  const signalWs = new window.WebSocket(`ws://${window.location.host}/ws?room=demo&clientId=host`);
  const rotated = (inviteId: string, inviteSecret: string) => signalWs.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ type: 'invite-rotated', invite: { inviteId, inviteSecret } }),
  }));
  rotated('new-id', 'new-sec');
  expect(getActiveInvite()).toEqual({ inviteId: 'new-id', inviteSecret: 'new-sec' });
  expect(getInviteStatus()).toBe('active');

  setInviteStatus('rotating');
  rotated('next-id', 'next-sec');
  expect(getActiveInvite()).toEqual({ inviteId: 'next-id', inviteSecret: 'next-sec' });
  expect(getInviteStatus()).toBe('rotating');
});




it('W6.3: mountLegacyCall attaches the chat listener, forwards sendChat, and detaches and resets on unmount', async () => {
  const attachChat = vi.fn();
  const sendChat = vi.fn().mockReturnValue({ ok: true, ref: 3 });
  const onChat = vi.fn();
  const api = { ...fakeApi(), attachChat, sendChat };
  const handle = mountLegacyCall(document.createElement('div'), { roomId: 'r', onChat, load: async () => api, win: fakeWin() });
  expect(handle.sendChat!(new Uint8Array([1]))).toEqual({ ok: false, reason: 'not-ready' });
  await handle.ready;
  expect(attachChat).toHaveBeenCalledWith(onChat);
  expect(attachChat.mock.invocationCallOrder[0]).toBeLessThan(api.bindControls.mock.invocationCallOrder[0]);
  expect(handle.sendChat!(new Uint8Array([1]))).toEqual({ ok: true, ref: 3 });
  handle.unmount();
  expect(attachChat).toHaveBeenLastCalledWith(null);
  expect(onChat).toHaveBeenLastCalledWith({ type: 'reset' });
});
