import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoom, openPassNotice, PassRequiredError } from '../routes/createRoom';
import { TierProvider } from '../tier/TierProvider';
import { Landing } from './Landing';
import linesSheet from './landing.css?raw';

vi.mock('../routes/createRoom', async importOriginal => ({
  ...(await importOriginal<typeof import('../routes/createRoom')>()),
  createRoom: vi.fn(async () => ({ roomId: 'r1', secretText: 'S1S1' })),
  openPassNotice: vi.fn(),
}));
beforeEach(() => vi.mocked(createRoom).mockClear());

const navigate = vi.fn();
vi.mock('react-router-dom', async importOriginal => {
  const mod = await importOriginal<typeof import('react-router-dom')>();
  return { ...mod, useNavigate: () => navigate };
});

function view(hostTier: 'consumer' | 'enterprise') {
  return render(
    <MemoryRouter>
      <TierProvider hostTier={hostTier}><Landing /></TierProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

it('renders the Lines board: the campaign line, the three promises, the sections and two Pull up a chair buttons', () => {
  document.documentElement.dataset.theme = 'light';
  view('consumer');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Keep your friends cloche.');
  expect(screen.getAllByText('Everyone else stays out.')[0]).toBeTruthy();
  expect(screen.getByText('A private video room for the people you invite. Encrypted, so what’s said in the room stays with the people in it.')).toBeTruthy();
  const promises = [...document.querySelectorAll('.ln-promise-title')].map(el => el.textContent);
  expect(promises).toEqual(['The host lets each person in.', 'Encrypted, and nobody outside the room can listen.', 'When everyone steps out, the room is gone.']);
  expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual([
    'Just the people at the table.',
    'Our servers carry your call. Not your keys.',
    'Everyone else stays out.',
    'Set a place, pull up a chair.',
    'A chair for everyone you’d invite.',
    'Your table’s ready.',
  ]);
  expect(screen.getAllByRole('button', { name: 'Pull up a chair' })).toHaveLength(2);
  expect(document.body.textContent).not.toMatch(/end-to-end/i);
});

it('keeps the campaign\'s claims: one pun, sixty seats, free while in beta', () => {
  view('consumer');
  const text = document.body.textContent ?? '';
  // The pun lives in the headline only.
  expect(text.match(/cloche\./gi)).toHaveLength(1);
  expect(text).toContain('Up to 60 people in a room');
  expect(text).not.toMatch(/\b(?!60\b)\d+ (seats|people in a room)\b/);
  expect(text).toContain('Free while in beta.');
  for (const banned of ['Cloche call', 'Too cloche', 'Clocher', 'Cloche the door', 'gone when you leave']) expect(text).not.toContain(banned);
});

it('asks for a pass only on the public beta: the work edition has no beta line', () => {
  const consumer = view('consumer');
  const passes = screen.getAllByRole('link', { name: 'Request a beta pass' });
  expect(passes).toHaveLength(2);
  for (const link of passes) expect(link.getAttribute('href')).toBe('/beta/notice');
  consumer.unmount();
  view('enterprise');
  expect(screen.queryByRole('link', { name: 'Request a beta pass' })).toBeNull();
  // Without a beta, Pull up a chair is the filled pill again.
  for (const button of screen.getAllByRole('button', { name: 'Pull up a chair' })) expect(button.classList.contains('ln-cta--second')).toBe(false);
  expect(document.body.textContent).not.toContain('Free while in beta');
});

it('on the beta, asking for a pass comes first, Pull up a chair second, and guests read they need neither', () => {
  view('consumer');
  for (const where of ['.ln-hero', '.ln-band']) {
    const act = document.querySelector(`${where} .ln-act`)!;
    const [pass, chair] = [...act.querySelectorAll('.ln-cta')];
    expect(pass.textContent).toBe('Request a beta pass');
    expect(pass.classList.contains('ln-cta--second')).toBe(false);
    expect(chair.textContent).toContain('Pull up a chair');
    expect(chair.classList.contains('ln-cta--second')).toBe(true);
  }
  expect(document.querySelector('.ln-hero .ln-beta')?.textContent).toBe('Free while in beta. Starting a room needs a pass. Invited to a room? Open the link your host sent: guests never need a pass.');
  // The header's pill goes to the room itself; How it works in the nav goes to the explainer.
  expect(screen.getByRole('link', { name: 'See the room' }).getAttribute('href')).toBe('/look-inside');
  expect(screen.getByRole('link', { name: 'Look inside a room' }).getAttribute('href')).toBe('/look-inside');
});

it('shows the room early: the room picture comes straight after the promises', () => {
  view('consumer');
  const order = [...document.querySelectorAll('.ln-promises, #calm, .ln-under, .ln-thread, #how')].map(el => el.id || el.className.split(' ').at(-1));
  expect(order).toEqual(['ln-promises', 'calm', 'ln-under', 'ln-thread', 'how']);
});

it('knock, and only a tap: Riley waits at the door until the host lets them in, then the table has four seats', () => {
  view('consumer');
  const room = document.querySelector('.ln-room') as HTMLElement;
  expect(room.dataset.knock).toBe('quiet');
  expect(within(room).queryByText('Riley')).toBeNull();
  expect(room.querySelectorAll('.ln-seat')).toHaveLength(3);
  fireEvent.click(within(room).getByRole('button', { name: 'Knock' }));
  expect(room.dataset.knock).toBe('knocking');
  const waiting = within(room).getByRole('list', { name: 'Waiting to come in' });
  expect(waiting.textContent).toContain('RileyKnocking');
  expect(within(room).getByRole('status').textContent).toBe('Riley is knocking. Only the host can let them in.');
  const letIn = within(room).getByRole('button', { name: 'Let Riley in' });
  expect(document.activeElement).toBe(letIn);
  expect(room.querySelectorAll('.ln-seat')).toHaveLength(3);
  fireEvent.click(letIn);
  expect(within(room).queryByRole('list', { name: 'Waiting to come in' })).toBeNull();
  expect(within(room).getByRole('list', { name: 'In the room' }).textContent).toContain('RileyIn room');
  expect(room.querySelectorAll('.ln-seat')).toHaveLength(4);
  expect(within(room).getByText('4 people · 28 min')).toBeTruthy();
  fireEvent.click(within(room).getByRole('button', { name: 'Start again' }));
  expect(room.dataset.knock).toBe('quiet');
});

it('opens a door for the technically curious, high on the page, with the standards named only in the small print', () => {
  view('consumer');
  const under = screen.getByRole('heading', { level: 2, name: 'Our servers carry your call. Not your keys.' }).closest('section')!;
  expect(under.compareDocumentPosition(document.querySelector('.ln-thread')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...under.querySelectorAll('.ln-under-title')].map(el => el.textContent)).toEqual(['Keys made in your browser', 'Built for the quantum years', 'Nothing to hand over']);
  const small = [...under.querySelectorAll('.ln-under-sub')].map(el => el.textContent).join(' ');
  for (const name of ['RFC 9420', 'OpenMLS', 'WebAssembly', 'ML-KEM-768', 'X25519']) expect(small).toContain(name);
  // The code is not public, so the page never says it is out in the open; signatures are classical.
  expect(under.textContent).not.toMatch(/out in the open|check it rather than/i);
  expect(small).toContain('Signatures are still classical.');
  expect(within(under).getByRole('link', { name: /Inspect the architecture/ }).getAttribute('href')).toBe('/how-it-works');
});

it('the old taglines and the old button are gone, and no banned word is back', () => {
  view('consumer');
  const text = document.body.textContent ?? '';
  for (const gone of ['party line', 'A quieter place', 'Create a room', 'Open a room', 'meeting', 'Ephemeral by design']) expect(text).not.toContain(gone);
});

it('the dark page and the light page share the headline, and the switch turns the page light and remembers it', () => {
  document.documentElement.dataset.theme = 'dark';
  view('consumer');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Keep your friends cloche.');
  fireEvent.click(screen.getByRole('button', { name: 'Switch to the light page' }));
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(localStorage.getItem('latch.pref.theme')).toBe('light');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Keep your friends cloche.');
  expect(screen.getByRole('button', { name: 'Switch to the dark page' })).toBeTruthy();
});

it('links only to what is on the page or to the site\'s own pages, and never to a page that does not exist', () => {
  view('consumer');
  const hrefs = [...document.querySelectorAll('.ln-page a')].map(a => a.getAttribute('href'));
  for (const href of hrefs) expect(href === '/' || href === '/how-it-works' || href === '/transparency' || href === '/uses' || href === '/look-inside' || href === '/beta/notice' || /^#(how|uses|calm|start)$/.test(href ?? '')).toBe(true);
  expect(hrefs).toContain('/how-it-works');
  expect(hrefs).toContain('/transparency');
  expect(hrefs).toContain('/uses');
  expect(hrefs.filter(href => href === '/look-inside')).toHaveLength(2);
  for (const id of ['how', 'uses', 'calm', 'start']) expect(document.getElementById(id)).not.toBeNull();
});

it('is drawn, not photographed: no images load, every mark is hidden from readers, and the two drawings that carry meaning are named', () => {
  view('consumer');
  expect(document.querySelector('.ln-page img, .ln-page picture')).toBeNull();
  for (const mark of document.querySelectorAll('.ln-page .ln-mark')) expect(mark.getAttribute('aria-hidden')).toBe('true');
  const named = [...document.querySelectorAll('.ln-page svg[role="img"]')].map(svg => svg.getAttribute('aria-label'));
  expect(named).toEqual(['A door, one line running to three seats, and the Cloche cover settling over them', 'The Cloche cover over three seats']);
  // The room picture is a labelled group: its seats and dock are drawings, its list and knock are real.
  expect(document.querySelector('.ln-room')?.getAttribute('role')).toBe('group');
  expect(document.querySelector('.ln-room-stage')?.getAttribute('aria-hidden')).toBe('true');
});

it('the guide line is decoration and stands still without layout: its line, head and pill are hidden from readers', () => {
  view('consumer');
  expect(document.querySelector('[data-guide-svg]')?.getAttribute('aria-hidden')).toBe('true');
  expect(document.querySelector('[data-guide-pill]')?.getAttribute('aria-hidden')).toBe('true');
  // No SVG geometry in this DOM, so the engine leaves the page as drawn.
  expect(document.querySelector('.ln-page')?.classList.contains('is-live')).toBe(false);
  expect(document.querySelector('[data-guide-path]')?.getAttribute('d')).toBe('M 0 0');
  // The line visits every card in reading order and ends at the footer's wordmark.
  const stops = [...document.querySelectorAll('[data-stop]')].map(el => (el as HTMLElement).dataset.stop);
  expect(stops[0]).toBe('box');
  expect(stops.at(-1)).toBe('end');
  expect(stops.filter(stop => stop === 'thread')).toHaveLength(1);
});

it('shares no class with the reading pages\' paper sheet, so neither styles the other when both are loaded', () => {
  view('consumer');
  const classes = [...document.querySelectorAll('.ln-page, .ln-page *')].flatMap(el => [...el.classList]);
  expect(classes.filter(name => /^landing(-|$)/.test(name))).toEqual([]);
  expect(linesSheet).not.toMatch(/\.landing\b/);
});

it('renders the work edition from the same component: its heading and the address promise', () => {
  view('enterprise');
  expect(screen.getByText('Cloche at work')).toBeTruthy();
  expect([...document.querySelectorAll('.ln-promise-title')].map(el => el.textContent)).toContain('Rooms run on your organisation’s own address.');
});

it('Pull up a chair is a plain button, the round pill, never the torn paper one', () => {
  view('consumer');
  for (const button of screen.getAllByRole('button', { name: 'Pull up a chair' })) {
    expect(button.getAttribute('type')).toBe('button');
    expect(button.classList.contains('ln-cta')).toBe(true);
    expect(button.classList.contains('cl-hole-pill')).toBe(false);
  }
});

it('creating a room navigates to the room with S in the fragment', async () => {
  view('consumer');
  fireEvent.click(screen.getAllByRole('button', { name: 'Pull up a chair' })[0]);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/r1#S1S1'));
});

it('says it is starting while busy, keeps the button focusable, and ignores a second press', async () => {
  let finish!: () => void;
  vi.mocked(createRoom).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ roomId: 'r', secretText: 's' } as never); }));
  view('consumer');
  const button = screen.getAllByRole('button', { name: 'Pull up a chair' })[0];
  fireEvent.click(button);
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(button.hasAttribute('disabled')).toBe(false);
  expect(screen.getAllByRole('button', { name: 'Settling in…' })[0]).toBe(button);
  fireEvent.click(button);
  expect(createRoom).toHaveBeenCalledTimes(1);
  finish();
});

it('shows a failure as an alert with an icon, beside the button that was pressed', async () => {
  vi.mocked(createRoom).mockRejectedValueOnce(new Error('nope')).mockRejectedValueOnce(new Error('nope'));
  view('consumer');
  const [hero, band] = screen.getAllByRole('button', { name: 'Pull up a chair' });
  fireEvent.click(hero);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent?.trim()).toBe('We couldn’t open a room. Try again.');
  expect(alert.classList.contains('latch-status-label--failure')).toBe(true);
  expect(alert.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(hero.nextElementSibling).toBe(alert);
  fireEvent.click(band);
  await waitFor(() => expect(screen.getByRole('alert').closest('.ln-band')).not.toBeNull());
  expect(screen.getAllByRole('alert')).toHaveLength(1);
});

it('without a beta pass, Pull up a chair opens the beta notice instead of an alert', async () => {
  vi.mocked(openPassNotice).mockClear();
  navigate.mockClear();
  vi.mocked(createRoom).mockRejectedValueOnce(new PassRequiredError());
  view('consumer');
  const [hero] = screen.getAllByRole('button', { name: 'Pull up a chair' });
  fireEvent.click(hero);
  await waitFor(() => expect(openPassNotice).toHaveBeenCalledTimes(1));
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  // The notice replaces the page; until then the button keeps saying it is settling in.
  expect(hero.getAttribute('aria-busy')).toBe('true');
});
