import { expect, it } from 'vitest';
import { formatRoomSecret, generateRoomSecret } from '../admission';
import { validatePasswordGate } from '../admission/guest';
import { ROOM_NAME_MAX, cleanRoomName, hostLinkFor, splitFragment, splitRoomName, withRoomName } from './roomName';

const INVITE = `v1.${'a'.repeat(22)}.${'b'.repeat(43)}.${formatRoomSecret(generateRoomSecret())}`;

it('cleans a name to one trimmed line of at most the limit', () => {
  expect(cleanRoomName('  Late \n night\tletters  ')).toBe('Late night letters');
  expect(cleanRoomName('a\u0000b​c')).toBe('a b c');
  expect(Array.from(cleanRoomName('é'.repeat(200)))).toHaveLength(ROOM_NAME_MAX);
});

it('adds the name after the password part of the fragment, escaped, and reads it back', () => {
  const url = withRoomName(`https://x.test/room#${INVITE}`, 'Tea & toast #2');
  expect(url).toBe(`https://x.test/room#${INVITE}&name=Tea%20%26%20toast%20%232`);
  expect(url.split('&')).toHaveLength(2);
  const { gate, name } = splitRoomName(url.split('#')[1]);
  expect(gate).toBe(INVITE);
  expect(name).toBe('Tea & toast #2');
});

it('leaves a link alone with no name, or with no fragment to carry it', () => {
  expect(withRoomName('https://x.test/room#abc', '   ')).toBe('https://x.test/room#abc');
  expect(withRoomName('https://x.test/room', 'Tea')).toBe('https://x.test/room');
  expect(withRoomName('', 'Tea')).toBe('');
});

it('hands the gate exactly the password part, so a named link opens like an unnamed one', () => {
  expect(splitRoomName(null)).toEqual({ gate: null, name: '' });
  expect(splitRoomName(INVITE)).toEqual({ gate: INVITE, name: '' });
  expect(splitRoomName('&name=Tea')).toEqual({ gate: null, name: 'Tea' });
  expect(splitRoomName(`${INVITE}&other=1`)).toEqual({ gate: INVITE, name: '' });
  // A name that fails to decode is dropped; the password part still goes through.
  expect(splitRoomName(`${INVITE}&name=%E0%A4%A`)).toEqual({ gate: INVITE, name: '' });
  const named = splitRoomName(`${INVITE}&name=Tea`).gate;
  expect(validatePasswordGate(named).type).toBe('proceed');
  expect(validatePasswordGate(named)).toEqual(validatePasswordGate(INVITE));
});

it('builds the host link with the pass and the name, and reads both back from its fragment', () => {
  const pass = 'Zm9vYmFyYmF6cXV4cXV1eA';
  const link = hostLinkFor('https://x.test', 'abc-room', INVITE, pass, 'Tea & toast');
  expect(link).toBe(`https://x.test/abc-room#${INVITE}&host=${pass}&name=Tea%20%26%20toast`);
  expect(splitFragment(link.split('#')[1])).toEqual({ gate: INVITE, name: 'Tea & toast', host: pass });
  expect(splitRoomName(link.split('#')[1])).toEqual({ gate: INVITE, name: 'Tea & toast' });
});

it('drops a malformed host pass and never the password part', () => {
  expect(splitFragment(`${INVITE}&host=not a pass!`)).toEqual({ gate: INVITE, name: '', host: null });
  expect(splitFragment(`${INVITE}&host=`)).toEqual({ gate: INVITE, name: '', host: null });
  expect(splitFragment(`${INVITE}&name=Tea`)).toEqual({ gate: INVITE, name: 'Tea', host: null });
  expect(splitFragment(INVITE)).toEqual({ gate: INVITE, name: '', host: null });
});
