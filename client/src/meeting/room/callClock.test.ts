import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatCallTime, groupRoomCode, useCallClock } from './callClock';

afterEach(() => vi.useRealTimers());

it('formats a call as m:ss, then h:mm:ss from the first hour', () => {
  expect(formatCallTime(0)).toBe('0:00');
  expect(formatCallTime(65_400)).toBe('1:05');
  expect(formatCallTime(24 * 60_000 + 12_000)).toBe('24:12');
  expect(formatCallTime(3_600_000 + 61_000)).toBe('1:01:01');
  expect(formatCallTime(-5)).toBe('0:00');
});

it('counts up once a second from when the room opened', () => {
  vi.useFakeTimers();
  let t = 1_000;
  const { result } = renderHook(() => useCallClock(() => t));
  expect(result.current).toBe('0:00');
  act(() => {
    t += 61_000;
    vi.advanceTimersByTime(1_000);
  });
  expect(result.current).toBe('1:01');
});

it('groups a room code in fours for reading, keeping every character', () => {
  expect(groupRoomCode('kq7f2mxw9t3e')).toBe('kq7f · 2mxw · 9t3e');
  expect(groupRoomCode('abcde')).toBe('abcd · e');
  expect(groupRoomCode('')).toBe('');
});
