import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, it } from 'vitest';
import { HowItWorks } from '../HowItWorks';
import { Transparency } from '../Transparency';
import { Uses } from '../Uses';

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/how-it-works" element={<HowItWorks />} />
        <Route path="/transparency" element={<Transparency />} />
        <Route path="/uses" element={<Uses />} />
      </Routes>
    </MemoryRouter>,
  );
}

it('Transparency covers opening, ending, logs, the device, never-kept and the limits, and has no what-the-server-sees list', () => {
  at('/transparency');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('We keep one thing: your trust.');
  for (const name of ['Sealed before it leaves you.', 'Gone means gone.', 'Nothing written down.', 'Five settings, and that’s all.', 'Never kept. Except your trust.', 'What we can’t promise.']) {
    expect(screen.getByRole('heading', { level: 2, name })).toBeTruthy();
  }
  expect(screen.queryByRole('heading', { name: 'The envelope, never the letter.' })).toBeNull();
  expect(screen.queryByText(/What they can see/)).toBeNull();
  expect(screen.getByText(/Cloche is in beta/)).toBeTruthy();
});

it('How it works names the real stack, makes the case, and links to Transparency', () => {
  at('/how-it-works');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Private by design, not by promise.');
  const stack = document.querySelector('.info-stack') as HTMLElement;
  expect(within(stack).getByText(/RFC 9420/)).toBeTruthy();
  expect(within(stack).getByText(/ML-KEM-768/)).toBeTruthy();
  expect(within(stack).getByText(/AES-GCM/)).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: 'The case for Cloche.' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'exactly what we keep' }).getAttribute('href')).toBe('/transparency');
});

// The only links out: the public source and the security contact, on Transparency.
const OUTSIDE = ['https://github.com/phlthydelphya/getcloche', 'mailto:phlthyphresh@getcloche.app'];

it('the reading pages link to each other in the header and the footer, and outside the site only to the code and the security contact', () => {
  for (const path of ['/how-it-works', '/transparency', '/uses']) {
    const { unmount } = at(path);
    for (const label of ['Site', 'Footer']) {
      const nav = screen.getByRole('navigation', { name: label });
      expect(within(nav).getByRole('link', { name: 'How it works' }).getAttribute('href')).toBe('/how-it-works');
      expect(within(nav).getByRole('link', { name: 'Transparency' }).getAttribute('href')).toBe('/transparency');
      expect(within(nav).getByRole('link', { name: 'Uses & roadmap' }).getAttribute('href')).toBe('/uses');
    }
    for (const a of document.querySelectorAll('a')) {
      const href = a.getAttribute('href') ?? '';
      if (path === '/transparency' && OUTSIDE.includes(href)) continue;
      expect(href).toMatch(/^\/[a-z-]*$/);
    }
    unmount();
  }
});

it('How it works moves like a machine and Transparency flows, each with its guide line and interlude', () => {
  for (const [path, character] of [['/how-it-works', 'machine'], ['/transparency', 'flow']] as const) {
    const { container, unmount } = at(path);
    const root = container.querySelector('.ln-page') as HTMLElement;
    expect(root.classList.contains(`info--${character}`)).toBe(true);
    expect(root.querySelector('[data-guide-start]')).toBeTruthy();
    expect(root.querySelector('[data-guide-svg] [data-guide-path]')).toBeTruthy();
    expect(root.querySelectorAll('[data-stop="end"]')).toHaveLength(1);
    expect(root.querySelector('footer [data-stop="end"]')).toBeTruthy();
    expect(root.querySelector('[data-stop="thread"] [data-vt-stage]')).toBeTruthy();
    expect(root.querySelectorAll('[data-stop="box"]').length).toBeGreaterThan(4);
    unmount();
  }
});

// Uses & roadmap (owner request, 2026-12-04): the landing's four uses at length, the three tests,
// the road's three stops and what never comes. Plans carry no dates, and a plan that waits on a
// test says so.
it('Uses shows the four uses, the three tests, the road and what never comes, with no dates', () => {
  const { container } = at('/uses');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('A room for the people you’d let in.');
  const uses = [...container.querySelectorAll('.info-use .info-role')].map(e => e.textContent);
  expect(uses).toEqual(['Friends & family', 'Community groups', 'Creative teams', 'Personal conversations']);
  // Until an outside audit, Cloche is not offered for high-risk work.
  expect(document.body.textContent).toContain('It has not had an outside security audit yet, so where a leak could put someone in danger, use a tool that has.');
  expect(container.querySelectorAll('.info-stack-row')).toHaveLength(3);
  const stops = [...container.querySelectorAll('.info-road .info-role')].map(e => e.textContent);
  expect(stops).toEqual(['Now', 'Next', 'Later']);
  expect(within(container.querySelector('.info-road') as HTMLElement).getByText(/Encrypted chat, a raised hand and reactions/)).toBeTruthy();
  const tested = container.querySelectorAll('.info-tested');
  expect(tested).toHaveLength(1);
  expect(tested[0].closest('li')?.textContent).toMatch(/^Live captions/);
  expect(screen.getByRole('heading', { level: 2, name: 'Never coming, for anyone.' })).toBeTruthy();
  expect(container.querySelectorAll('.info-never s')).toHaveLength(4);
  expect(container.textContent).not.toMatch(/\b(20\d\d|Q[1-4]|January|February|March|April|May|June|July|August|September|October|November|December)\b/);
  expect(container.querySelector('.ln-page')?.classList.contains('info--machine')).toBe(true);
  expect(container.querySelectorAll('[data-stop="box"]').length).toBeGreaterThan(4);
  expect(screen.getByRole('link', { name: 'what we keep, and what we can’t promise' }).getAttribute('href')).toBe('/transparency');
});

// Claims a reviewer would check (2026-12-04 truth pass): every one is backed by the code, the load
// tests or the record of reviews, and the overclaims stay out.
it('says plainly what is not yet proven: the served-code limit, no outside audit, classical signatures, and how 60 was tested', () => {
  at('/transparency');
  expect(screen.getByText(/Your browser runs the code our server sends it/)).toBeTruthy();
  expect(screen.getByText(/No outside security firm has audited Cloche yet/)).toBeTruthy();
  // The code is public and the security contact matches security.txt (scripts/security-scan.test.cjs).
  expect(screen.getByRole('link', { name: 'read the code' }).getAttribute('href')).toBe('https://github.com/phlthydelphya/getcloche');
  expect(screen.getByRole('link', { name: 'phlthyphresh@getcloche.app' }).getAttribute('href')).toBe('mailto:phlthyphresh@getcloche.app');
  const transparency = document.body.textContent ?? '';
  document.body.innerHTML = '';
  at('/how-it-works');
  const stack = document.querySelector('.info-stack') as HTMLElement;
  expect(within(stack).getByText(/Signatures are classical Ed25519/)).toBeTruthy();
  expect(within(stack).getByText(/Tested at 60 three runs in a row/)).toBeTruthy();
  expect(within(stack).getByText(/A real 60-person call hasn’t happened yet/)).toBeTruthy();
  expect(within(stack).getByText(/No outside security firm has audited Cloche yet/)).toBeTruthy();
  const howItWorks = document.body.textContent ?? '';
  for (const text of [transparency, howItWorks]) {
    expect(text).not.toMatch(/truly secure|independently audited|security audit(ed)? by|built so it can’t|out in the open/i);
  }
});
