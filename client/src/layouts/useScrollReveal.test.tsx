import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useScrollReveal } from './useScrollReveal';

class FakeObserver {
  static last: FakeObserver | null = null;
  observed = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) {
    FakeObserver.last = this;
  }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.observed.clear(); }
  enter(...els: Element[]) {
    const entries = els.map(target => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry);
    act(() => this.callback(entries, this as unknown as IntersectionObserver));
  }
}

function Site() {
  const ref = useRef<HTMLDivElement>(null);
  useScrollReveal(ref);
  return (
    <div className="site" ref={ref} data-testid="site">
      <section className="landing-intro">
        <p className="cloche-eyebrow">How it works</p>
        <h2 className="landing-h2">Set a place</h2>
      </section>
      <ol>
        <li className="landing-step">One</li>
        <li className="landing-step">Two</li>
      </ol>
      <p className="unlisted">Stands as it is.</p>
    </div>
  );
}

function setMotion(allowed: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: allowed && query.includes('no-preference'), media: query }));
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  setMotion(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
  FakeObserver.last = null;
});

const renderSite = () => render(<MemoryRouter><Site /></MemoryRouter>);

it('holds the listed pieces and reveals each once it enters, in reading order', () => {
  const { getByTestId, getByText } = renderSite();
  const site = getByTestId('site');
  const eyebrow = getByText('How it works');
  const heading = getByText('Set a place');
  const one = getByText('One');
  const watch = FakeObserver.last!;

  expect(site.dataset.reveal).toBe('on');
  expect([...watch.observed]).toEqual([eyebrow, heading, one, getByText('Two')]);
  expect(watch.observed.has(getByText('Stands as it is.'))).toBe(false);
  expect(eyebrow.hasAttribute('data-revealed')).toBe(false);

  watch.enter(eyebrow, heading, one);
  for (const [i, el] of [eyebrow, heading, one].entries()) {
    expect(el.hasAttribute('data-revealed')).toBe(true);
    expect(el.style.getPropertyValue('--reveal-i')).toBe(String(i));
    expect(watch.observed.has(el)).toBe(false);
  }
  expect(getByText('Two').hasAttribute('data-revealed')).toBe(false);

  // A later batch starts its own sequence.
  watch.enter(getByText('Two'));
  expect(getByText('Two').style.getPropertyValue('--reveal-i')).toBe('0');
});

it('ignores entries that are not intersecting', () => {
  const { getByText } = renderSite();
  const one = getByText('One');
  act(() => FakeObserver.last!.callback([{ target: one, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
  expect(one.hasAttribute('data-revealed')).toBe(false);
});

it('leaves everything standing under reduced motion', () => {
  setMotion(false);
  const { getByTestId } = renderSite();
  expect(getByTestId('site').dataset.reveal).toBeUndefined();
  expect(FakeObserver.last).toBeNull();
});

it('leaves everything standing under the Still switch', () => {
  document.documentElement.dataset.motion = 'still';
  const { getByTestId } = renderSite();
  expect(getByTestId('site').dataset.reveal).toBeUndefined();
  expect(FakeObserver.last).toBeNull();
});

it('leaves everything standing without IntersectionObserver', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  const { getByTestId } = renderSite();
  expect(getByTestId('site').dataset.reveal).toBeUndefined();
});

it('lets go of the site when it unmounts', () => {
  const { getByTestId, unmount } = renderSite();
  const site = getByTestId('site');
  const watch = FakeObserver.last!;
  unmount();
  expect(site.dataset.reveal).toBeUndefined();
  expect(watch.observed.size).toBe(0);
});
