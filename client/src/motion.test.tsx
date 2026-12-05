import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { motionAllowed } from './motion';
import { PageCurtain } from './layouts/PageCurtain';
import { SiteLayout } from './layouts/SiteLayout';
import { Landing } from './pages/Landing';
import RoomGate from './routes/RoomGate';
// Transform the lazy route before the test clock starts. RoomGate still loads it through React.lazy.
import './legacy/LegacyCallRoute';
import { TierProvider } from './tier/TierProvider';

/** The system's motion setting: 'allow' answers prefers-reduced-motion: no-preference, 'reduce'
    answers reduce. */
function systemMotion(setting: 'allow' | 'reduce') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === `(prefers-reduced-motion: ${setting === 'allow' ? 'no-preference' : 'reduce'})`,
    media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
}

const animated = () => document.querySelector('.latch-curtain[aria-hidden="true"]');

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');

function mockAnimations() {
  const calls: { finish: () => void; cancel: () => void }[] = [];
  const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => {
    const completion = Promise.withResolvers<void>();
    void completion.promise.catch(() => {});
    const record = {
      finish: () => completion.resolve(),
      cancel: vi.fn(() => completion.reject(new DOMException('Cancelled', 'AbortError'))),
    };
    calls.push(record);
    return { finished: completion.promise, cancel: record.cancel };
  });
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
  return { animate, calls };
}

function Page({ name }: { name: string }) {
  return (
    <div className="landing">
      <h1>{name}</h1>
      <Link to="/">Cloche home</Link>
      <Link to="/how-it-works">How it works</Link>
      <Link to="/transparency">Transparency</Link>
      <Link to="/transparency" target="_blank">Transparency elsewhere</Link>
      <a href="#uses">Use cases</a>
      <section id="uses" tabIndex={-1} />
    </div>
  );
}

function site() {
  window.history.replaceState(null, '', '/');
  return render(
    <BrowserRouter>
      <TierProvider hostTier="consumer">
        <Routes>
          <Route element={<SiteLayout />}>
            <Route index element={<Page name="Home" />} />
            <Route path="how-it-works" element={<Page name="How" />} />
            <Route path="transparency" element={<Page name="Details" />} />
          </Route>
        </Routes>
        <PageCurtain />
      </TierProvider>
    </BrowserRouter>,
  );
}

/** Whether a click reached the window still free for the browser to follow. The listener then
    stops it, as jsdom cannot follow a link. */
function browserGetsClick() {
  const seen: boolean[] = [];
  const listener = (event: Event) => { seen.push(!event.defaultPrevented); event.preventDefault(); };
  window.addEventListener('click', listener);
  return { seen, stop: () => window.removeEventListener('click', listener) };
}

beforeEach(() => {
  delete document.documentElement.dataset.motion;
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  delete document.documentElement.dataset.motion;
});

describe('motionAllowed', () => {
  it('is true only when the system allows motion and Still motion is off', () => {
    systemMotion('allow');
    expect(motionAllowed()).toBe(true);
    document.documentElement.dataset.motion = 'still';
    expect(motionAllowed()).toBe(false);
  });

  it('is false under reduced motion', () => {
    systemMotion('reduce');
    expect(motionAllowed()).toBe(false);
  });

  it('is false where the browser cannot say (no matchMedia)', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(motionAllowed()).toBe(false);
  });
});

describe('public navigation blur', () => {
  it('blurs out before navigating and sharpens the new page without the room curtain', async () => {
    systemMotion('allow');
    const { animate, calls } = mockAnimations();
    site();
    fireEvent.click(screen.getByRole('link', { name: 'How it works' }));
    expect(window.location.pathname).toBe('/');
    expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy();
    expect(animate.mock.calls[0][0][1].filter).toBe('blur(8px)');
    await act(async () => calls[0].finish());
    expect(window.location.pathname).toBe('/how-it-works');
    expect(screen.getByRole('heading', { name: 'How' })).toBeTruthy();
    expect(animate.mock.calls[1][0].map(frame => frame.filter)).toEqual(['blur(8px)', 'blur(0px)']);
    expect(animated()).toBeNull();
  });

  it('blurs into Use cases and can return to the top on Cloche home', async () => {
    systemMotion('allow');
    const { calls } = mockAnimations();
    site();
    const uses = document.getElementById('uses')!;
    uses.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole('link', { name: 'Use cases' }));
    await act(async () => calls[0].finish());
    expect(window.location.hash).toBe('#uses');
    expect(uses.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(uses);
    fireEvent.click(screen.getByRole('link', { name: 'Cloche home' }));
    await act(async () => calls[2].finish());
    expect(window.location.hash).toBe('');
    expect(window.scrollTo).toHaveBeenCalled();
    expect(animated()).toBeNull();
  });

  it('a later click replaces a pending blur', async () => {
    systemMotion('allow');
    const { calls } = mockAnimations();
    site();
    fireEvent.click(screen.getByRole('link', { name: 'How it works' }));
    fireEvent.click(screen.getByRole('link', { name: /^Transparency$/ }));
    await act(async () => calls[0].finish());
    expect(window.location.pathname).toBe('/');
    await act(async () => calls[1].finish());
    expect(window.location.pathname).toBe('/transparency');
    expect(animated()).toBeNull();
  });

  it('sharpens the page reached through Back', async () => {
    systemMotion('allow');
    const { animate, calls } = mockAnimations();
    site();
    fireEvent.click(screen.getByRole('link', { name: 'How it works' }));
    await act(async () => calls[0].finish());
    window.history.back();
    await screen.findByRole('heading', { name: 'Home' });
    expect(animate.mock.calls[2][0].map(frame => frame.filter)).toEqual(['blur(8px)', 'blur(0px)']);
    expect(animated()).toBeNull();
  });

  it.each(['reduce', 'still'])('changes page immediately under %s', mode => {
    systemMotion(mode === 'reduce' ? 'reduce' : 'allow');
    const { animate } = mockAnimations();
    if (mode === 'still') document.documentElement.dataset.motion = 'still';
    site();
    fireEvent.click(screen.getByRole('link', { name: 'How it works' }));
    expect(screen.getByRole('heading', { name: 'How' })).toBeTruthy();
    expect(animate).not.toHaveBeenCalled();
    expect(animated()).toBeNull();
  });

  it('leaves modified, middle and new-tab clicks to the browser', () => {
    systemMotion('allow');
    const { animate } = mockAnimations();
    site();
    const browser = browserGetsClick();
    try {
      const link = screen.getByRole('link', { name: 'How it works' });
      for (const press of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        fireEvent.click(link, press);
      }
      fireEvent.click(screen.getByRole('link', { name: 'Transparency elsewhere' }));
      expect(browser.seen).toEqual([true, true, true, true, true, true]);
    } finally {
      browser.stop();
    }
    expect(animate).not.toHaveBeenCalled();
  });
});

describe('the room curtain', () => {
  it('keeps a static loading mark visible while Getting ready is pending', async () => {
    systemMotion('allow');
    const create = Promise.withResolvers<Response>();
    const meta = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(create.promise).mockReturnValueOnce(meta.promise));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia: async () => { throw new Error('no test camera'); },
      addEventListener() {}, removeEventListener() {},
    } });
    try {
      window.history.replaceState(null, '', '/');
      render(<BrowserRouter><TierProvider hostTier="consumer">
        <Routes>
          <Route index element={<Landing />} />
          <Route path="/:roomId" element={<RoomGate />} />
        </Routes>
        <PageCurtain />
      </TierProvider></BrowserRouter>);
      fireEvent.click(screen.getAllByRole('button', { name: 'Pull up a chair' })[0]);
      expect(animated()).toBeNull();
      await act(async () => create.resolve(Response.json({ creatorToken: 'test' }, { status: 201 })));
      expect(window.location.hash.length).toBeGreaterThan(1);
      expect(animated()?.querySelectorAll('.latch-curtain-mark--draw path[pathLength="1"]')).toHaveLength(3);
      expect(document.querySelector('.boot')?.textContent).toBe('Settling in…');
      await waitFor(() => expect(animated()).toBeNull(), { timeout: 1500 });
      expect(document.querySelector('.boot')?.textContent).toBe('Settling in…');
      await act(async () => meta.resolve(Response.json({ tier: 'consumer' })));
      await waitFor(() => expect(document.querySelector('.latch-prejoin')).toBeTruthy());
      expect(document.querySelector('.boot')).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });
});
