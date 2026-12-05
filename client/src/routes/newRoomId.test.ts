import { expect, it } from 'vitest';
import { newRoomId } from './newRoomId';
import { ROOM_LOCATOR } from './registry';

it('generates valid, distinct, URL-safe room ids', () => {
  const a = newRoomId();
  const b = newRoomId();
  expect(a).toMatch(ROOM_LOCATOR);
  expect(a).toHaveLength(22);
  expect(a).not.toBe(b);
});
