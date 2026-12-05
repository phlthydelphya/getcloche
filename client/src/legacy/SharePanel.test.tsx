import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import type qrcode from 'qrcode-generator';
import { SharePanel } from './SharePanel';
import { setActiveInvite, setInviteStatus } from './adapter';

// Every text handed to the QR library, so a test can read what the QR encodes.
const encoded = vi.hoisted(() => [] as string[]);
vi.mock('qrcode-generator', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof qrcode }>();
  const wrapped = (...args: Parameters<typeof qrcode>) => {
    const qr = actual.default(...args);
    const addData = qr.addData.bind(qr);
    qr.addData = ((data: string, ...rest: unknown[]) => {
      encoded.push(data);
      return (addData as (...a: unknown[]) => void)(data, ...rest);
    }) as typeof qr.addData;
    return qr;
  };
  return { default: wrapped as unknown as typeof qrcode };
});

const TEST_SECRET = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ12-3';
const TEST_INVITE = {
  inviteId: 'test-inv-id-1234567890',
  inviteSecret: 'test-inv-sec-123456789012345678901234567890',
};

describe('SharePanel', () => {
  beforeEach(() => {
    setActiveInvite(null);
    setInviteStatus('idle', null);
  });

  it('shows the active invite link formatted with V1 fragment, room link, and password separately', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    const invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
    expect(invite.value).toBe(
      `${window.location.origin}/demo#v1.${TEST_INVITE.inviteId}.${TEST_INVITE.inviteSecret}.${TEST_SECRET}`,
    );

    const room = screen.getByLabelText(/^room link$/i) as HTMLInputElement;
    expect(room.value).toBe(`${window.location.origin}/demo`);

    const password = screen.getByLabelText(/^password$/i) as HTMLInputElement;
    expect(password.value).toBe(TEST_SECRET);
    expect(password.value).not.toContain('#');
  });

  it('shows no Rotate Link or Revoke All Links unless told the viewer is the host (NIT-1, fail-closed)', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    expect(screen.queryByRole('button', { name: /^rotate link$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^revoke all links$/i })).toBeNull();
  });

  it('renders host controls: Rotate Link and Revoke All Links buttons', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} hostControls />);

    const rotateBtn = screen.getByRole('button', { name: /^rotate link$/i }) as HTMLButtonElement;
    expect(rotateBtn).toBeDefined();
    expect(rotateBtn.disabled).toBe(false);

    const revokeBtn = screen.getByRole('button', { name: /^revoke all links$/i }) as HTMLButtonElement;
    expect(revokeBtn).toBeDefined();
    expect(revokeBtn.disabled).toBe(false);
  });

  it('clicking Rotate Link invokes onRotate and shows rotating state', () => {
    const onRotate = vi.fn();
    const { rerender } = render(
      <SharePanel
        roomId="demo"
        secretText={TEST_SECRET}
        activeInvite={TEST_INVITE}
        onRotate={onRotate}
        hostControls
      />,
    );

    const rotateBtn = screen.getByRole('button', { name: /^rotate link$/i });
    fireEvent.click(rotateBtn);
    expect(onRotate).toHaveBeenCalledTimes(1);

    rerender(
      <SharePanel
        roomId="demo"
        secretText={TEST_SECRET}
        activeInvite={TEST_INVITE}
        status="rotating"
        onRotate={onRotate}
        hostControls
      />,
    );

    const disabledRotateBtn = screen.getByRole('button', { name: /^rotate link$/i }) as HTMLButtonElement;
    expect(disabledRotateBtn.disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/rotating invite link/i);
  });

  it('clicking Revoke All Links invokes onRevokeAll and shows revoked state with notice', () => {
    const onRevokeAll = vi.fn();
    const { rerender } = render(
      <SharePanel
        roomId="demo"
        secretText={TEST_SECRET}
        activeInvite={TEST_INVITE}
        onRevokeAll={onRevokeAll}
        hostControls
      />,
    );

    const revokeBtn = screen.getByRole('button', { name: /^revoke all links$/i });
    fireEvent.click(revokeBtn);
    expect(onRevokeAll).toHaveBeenCalledTimes(1);

    rerender(
      <SharePanel
        roomId="demo"
        secretText={TEST_SECRET}
        activeInvite={null}
        status="revoked"
        onRevokeAll={onRevokeAll}
        hostControls
      />,
    );

    const invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
    expect(invite.value).toBe('');

    expect(screen.getByRole('status').textContent).toMatch(/all invite links have been revoked/i);
    const disabledRevokeBtn = screen.getByRole('button', { name: /^revoke all links$/i }) as HTMLButtonElement;
    expect(disabledRevokeBtn.disabled).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/rotate link/i);
  });

  it('never points a viewer without host controls at Rotate Link when links are revoked (T1 follow-up)', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={null} status="revoked" />);
    expect(screen.queryByText(/rotate link/i)).toBeNull();
  });

  it('gives a guest, who is never sent an invite, the room link and password, not a link that never comes', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} />);
    expect(screen.queryByLabelText(/^invite link$/i)).toBeNull();
    expect(screen.queryByPlaceholderText(/generating invite link/i)).toBeNull();
    expect((screen.getByLabelText(/^room link$/i) as HTMLInputElement).value).toBe(`${window.location.origin}/demo`);
    expect((screen.getByLabelText(/^password$/i) as HTMLInputElement).value).toBe(TEST_SECRET);
  });

  it('shows the host "Generating invite link..." until the invite arrives', () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} hostControls />);
    expect(screen.getByPlaceholderText(/generating invite link/i)).toBeTruthy();
  });

  it('integrates dynamically with adapter invite subscription', async () => {
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} hostControls />);

    // Initially null
    let invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
    expect(invite.value).toBe('');

    // Active invite lands via adapter
    act(() => {
      setActiveInvite(TEST_INVITE);
    });

    await waitFor(() => {
      invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
      expect(invite.value).toBe(
        `${window.location.origin}/demo#v1.${TEST_INVITE.inviteId}.${TEST_INVITE.inviteSecret}.${TEST_SECRET}`,
      );
    });

    const freshInvite = {
      inviteId: 'fresh-inv-id-123456789',
      inviteSecret: 'fresh-inv-sec-12345678901234567890123456789',
    };


    act(() => {
      setActiveInvite(freshInvite);
    });

    await waitFor(() => {
      invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
      expect(invite.value).toBe(
        `${window.location.origin}/demo#v1.${freshInvite.inviteId}.${freshInvite.inviteSecret}.${TEST_SECRET}`,
      );
    });

    // Revoke all clears active invite
    act(() => {
      setActiveInvite(null);
    });

    await waitFor(() => {
      invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
      expect(invite.value).toBe('');
      expect(screen.getByRole('status').textContent).toMatch(/all invite links have been revoked/i);
    });
  });

  it('displays error notice when operation fails', () => {
    render(
      <SharePanel
        roomId="demo"
        secretText={TEST_SECRET}
        activeInvite={TEST_INVITE}
        status="error"
        errorMessage="Network error while rotating invite"
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/network error while rotating invite/i);
  });

  it('does not format invite link if inviteId or inviteSecret fails format validation (PT3)', () => {
    const invalidInvite = {
      inviteId: 'bad-id', // only 6 chars, not 22
      inviteSecret: 'bad-secret',
    };
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={invalidInvite} />);
    const invite = screen.getByLabelText(/^invite link$/i) as HTMLInputElement;
    expect(invite.value).toBe('');
  });
});

const QR_LABEL = 'QR code for the invite link';
const COPY_QR = 'Copy QR code';
const SHARE_VIA = 'Share via';
const ROOM_URL = `${window.location.origin}/demo`;
const INVITE_HREF = new URL(
  `${ROOM_URL}#v1.${TEST_INVITE.inviteId}.${TEST_INVITE.inviteSecret}.${TEST_SECRET}`,
).href;
const INK = '#101010';
const SURFACE = '#fafafa';

class FakeClipboardItem {
  constructor(readonly items: Record<string, Blob | PromiseLike<Blob>>) {}
}

function stubShare() {
  const share = vi.fn((_data: ShareData) => Promise.resolve());
  Object.defineProperty(navigator, 'share', { configurable: true, writable: true, value: share });
  return share;
}

function stubClipboard() {
  const write = vi.fn((_items: unknown[]) => Promise.resolve());
  const writeText = vi.fn((_text: string) => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { configurable: true, writable: true, value: { write, writeText } });
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  return write;
}

// jsdom has no canvas: the 2d context is a recorder, and toBlob holds its callback until the test releases it.
function stubCanvas() {
  const styles: string[] = [];
  const ctx = { fillStyle: '', fillRect: vi.fn(() => styles.push(ctx.fillStyle)) };
  const pending: Array<{ release: (blob: Blob | null) => void; type?: string }> = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ctx) as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((release, type) => {
    pending.push({ release, type });
  });
  return { styles, pending };
}

async function darkModules(text: string): Promise<number> {
  const { default: real } = await vi.importActual<{ default: typeof qrcode }>('qrcode-generator');
  const qr = real(0, 'M');
  qr.addData(text);
  qr.make();
  let dark = 0;
  const count = qr.getModuleCount();
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) if (qr.isDark(row, col)) dark += 1;
  }
  return dark;
}

describe('SharePanel as the invite popup (Q10, C3)', () => {
  beforeEach(() => {
    setActiveInvite(null);
    setInviteStatus('idle', null);
    encoded.length = 0;
    document.documentElement.style.setProperty('--cl-chocolate', INK);
    document.documentElement.style.setProperty('--cl-whipped-cream', SURFACE);
  });

  afterEach(() => {
    delete (navigator as { share?: unknown }).share;
    delete (navigator as { clipboard?: unknown }).clipboard;
    document.documentElement.style.removeProperty('--cl-chocolate');
    document.documentElement.style.removeProperty('--cl-whipped-cream');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('in the call, the QR encodes the invite href and Share via sends exactly { url: inviteHref }', () => {
    const share = stubShare();
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    expect(screen.getByRole('img', { name: QR_LABEL })).toBeTruthy();
    expect(encoded.length).toBeGreaterThan(0);
    expect(encoded.every((text) => text === INVITE_HREF)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: SHARE_VIA }));
    expect(share).toHaveBeenCalledTimes(1);
    const payload = share.mock.calls[0][0];
    expect(Object.keys(payload)).toEqual(['url']);
    expect(payload.url).toBe(INVITE_HREF);
  });

  it.each(['call', 'prejoin'] as const)(
    'keeps the password out of the path and query of every QR and share url, with no text or title (%s)',
    (form) => {
      const share = stubShare();
      render(<SharePanel form={form} roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

      fireEvent.click(screen.getByRole('button', { name: SHARE_VIA }));
      const payload = share.mock.calls[0][0];
      expect(payload).not.toHaveProperty('text');
      expect(payload).not.toHaveProperty('title');
      for (const x of [...encoded, payload.url!]) {
        const url = new URL(x);
        expect(url.pathname + url.search).not.toContain(TEST_SECRET);
      }
    },
  );

  it.each(['call', 'prejoin'] as const)('has no Share via where the browser has no navigator.share (%s)', (form) => {
    expect('share' in navigator).toBe(false);
    render(<SharePanel form={form} roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);
    expect(screen.queryByRole('button', { name: SHARE_VIA })).toBeNull();
  });

  it('shows the QR but no copy-image button where the browser has no ClipboardItem', () => {
    expect('ClipboardItem' in window).toBe(false);
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);
    expect(screen.getByRole('img', { name: QR_LABEL })).toBeTruthy();
    expect(screen.queryByRole('button', { name: COPY_QR })).toBeNull();
  });

  // Off-plan #17 (latch pm 02:07): write() runs inside the click, with the PNG still being drawn.
  it('copies the QR as one image/png ClipboardItem, calling write() before the PNG exists', async () => {
    const write = stubClipboard();
    const { styles, pending } = stubCanvas();
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    fireEvent.click(screen.getByRole('button', { name: COPY_QR }));

    expect(pending).toHaveLength(1);
    expect(pending[0].type).toBe('image/png');
    expect(write).toHaveBeenCalledTimes(1);
    const items = write.mock.calls[0][0];
    expect(items).toHaveLength(1);
    expect(items[0]).toBeInstanceOf(FakeClipboardItem);
    const item = items[0] as FakeClipboardItem;
    expect(Object.keys(item.items)).toEqual(['image/png']);

    let settled = false;
    const value = Promise.resolve(item.items['image/png']).then((blob) => {
      settled = true;
      return blob;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    pending[0].release(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }));
    const blob = await value;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');

    // The same isDark grid as the svg: one background fill in the surface token, then one ink fill per dark module.
    expect(styles).toHaveLength(1 + (await darkModules(INVITE_HREF)));
    expect(styles[0]).toBe(SURFACE);
    expect(styles.slice(1).every((style) => style === INK)).toBe(true);
  });

  // T1 (latch pm 03:5x): the QR copy button says what it copies, so it no longer reads "Copy" twice in a row.
  it('shows "Copy QR code" as the QR copy button\'s visible text, distinct from the invite link\'s Copy (T1)', () => {
    stubClipboard();
    render(<SharePanel roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    const qrCopy = screen.getByRole('button', { name: COPY_QR });
    expect(qrCopy.textContent).toBe(COPY_QR);
    expect(qrCopy.hasAttribute('aria-label')).toBe(false);
    expect(screen.getByRole('button', { name: 'Copy invite link' }).textContent).not.toBe(qrCopy.textContent);
  });

  it('on the pre-join, shows no QR, no invite link and no rotate or revoke; Share via sends exactly { url: roomLink }', () => {
    const share = stubShare();
    render(<SharePanel form="prejoin" roomId="demo" secretText={TEST_SECRET} activeInvite={TEST_INVITE} />);

    expect(screen.queryByRole('img', { name: QR_LABEL })).toBeNull();
    expect(document.querySelector('svg')).toBeNull();
    expect(encoded).toHaveLength(0);
    expect(screen.queryByLabelText(/^invite link$/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^rotate link$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^revoke all links$/i })).toBeNull();
    expect((screen.getByLabelText(/^room link$/i) as HTMLInputElement).value).toBe(ROOM_URL);
    expect((screen.getByLabelText(/^password$/i) as HTMLInputElement).value).toBe(TEST_SECRET);
    expect(screen.getByRole('button', { name: /^copy room link$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^copy password$/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: SHARE_VIA }));
    expect(share).toHaveBeenCalledTimes(1);
    const payload = share.mock.calls[0][0];
    expect(payload).toEqual({ url: ROOM_URL });
    for (const field of Object.values(payload)) expect(String(field)).not.toContain(TEST_SECRET);
  });
});

