import { describe, expect, it } from 'vitest';
import { generateRoomSecret, formatRoomSecret, decodeRoomSecret } from './secret';
import { formatInviteFragment, parseInviteFragment, InviteFormatError } from './invite';

describe('V1 Invite Fragment Parser & Formatter', () => {
  const validId = 'abcdefghijklmnopqrstuv'; // 22 base64url chars (16 bytes)
  const validSecret = '1234567890abcdefghijklmnopqrstuvwxyzABCDEFG'; // 43 base64url chars (32 bytes)
  const rawSecret = generateRoomSecret();
  const validS = formatRoomSecret(rawSecret);

  it('formats and parses a valid V1 invite fragment round-trip', () => {
    const formatted = formatInviteFragment({
      inviteId: validId,
      inviteSecret: validSecret,
      secret: rawSecret,
    });

    expect(formatted).toBe(`#v1.${validId}.${validSecret}.${validS}`);

    const parsed = parseInviteFragment(formatted);
    expect(parsed.inviteId).toBe(validId);
    expect(parsed.inviteSecret).toBe(validSecret);
    expect(parsed.secret).toEqual(rawSecret);
    expect(parsed.secretText).toBe(validS);
  });

  it('supports formatting without leading hash', () => {
    const formatted = formatInviteFragment({
      inviteId: validId,
      inviteSecret: validSecret,
      secret: validS,
    }, false);

    expect(formatted).toBe(`v1.${validId}.${validSecret}.${validS}`);
    expect(formatted.startsWith('#')).toBe(false);

    const parsed = parseInviteFragment(formatted);
    expect(parsed.inviteId).toBe(validId);
    expect(parsed.inviteSecret).toBe(validSecret);
    expect(parsed.secret).toEqual(rawSecret);
  });

  it('fails closed on bare-S links (no V0 fallback, Invariant 7)', () => {
    // Bare S with hash
    expect(() => parseInviteFragment('#' + validS)).toThrow(InviteFormatError);
    try {
      parseInviteFragment('#' + validS);
    } catch (err: any) {
      expect(err).toBeInstanceOf(InviteFormatError);
      expect(err.reason).toBe('parts');
    }

    // Bare S without hash
    expect(() => parseInviteFragment(validS)).toThrow(InviteFormatError);
  });

  it('fails closed on missing or extra segments', () => {
    expect(() => parseInviteFragment('')).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(null)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(undefined)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(`v1.${validId}.${validSecret}`)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(`v1.${validId}.${validSecret}.${validS}.extra`)).toThrow(InviteFormatError);
  });

  it('fails closed on unsupported version', () => {
    expect(() => parseInviteFragment(`#v2.${validId}.${validSecret}.${validS}`)).toThrow(InviteFormatError);
    try {
      parseInviteFragment(`#v0.${validId}.${validSecret}.${validS}`);
    } catch (err: any) {
      expect(err.reason).toBe('version');
    }
  });

  it('validates inviteId length and base64url charset', () => {
    // Too short (21 chars)
    expect(() => parseInviteFragment(`#v1.${validId.slice(0, 21)}.${validSecret}.${validS}`)).toThrow(InviteFormatError);
    // Too long (23 chars)
    expect(() => parseInviteFragment(`#v1.${validId}a.${validSecret}.${validS}`)).toThrow(InviteFormatError);
    // Contains '+' or '/' or '=' (standard base64, not base64url)
    expect(() => parseInviteFragment(`#v1.${validId.slice(0, 21)}+.${validSecret}.${validS}`)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(`#v1.${validId.slice(0, 21)}/.${validSecret}.${validS}`)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(`#v1.${validId.slice(0, 21)}=.${validSecret}.${validS}`)).toThrow(InviteFormatError);
  });

  it('validates inviteSecret length and base64url charset', () => {
    // Too short (42 chars)
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret.slice(0, 42)}.${validS}`)).toThrow(InviteFormatError);
    // Too long (44 chars)
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret}a.${validS}`)).toThrow(InviteFormatError);
    // Contains '+' or '/' or '='
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret.slice(0, 42)}+.${validS}`)).toThrow(InviteFormatError);
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret.slice(0, 42)}/.${validS}`)).toThrow(InviteFormatError);
  });

  it('validates the room secret S segment using Crockford base32 rules', () => {
    // Bad symbol
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret}.NOT-A-SECRET`)).toThrow(InviteFormatError);
    try {
      parseInviteFragment(`#v1.${validId}.${validSecret}.NOT-A-SECRET`);
    } catch (err: any) {
      expect(err.reason).toBe('secret');
    }

    // Bad check symbol
    const tamperedS = validS.slice(0, -1) + (validS.slice(-1) === 'A' ? 'B' : 'A');
    expect(() => parseInviteFragment(`#v1.${validId}.${validSecret}.${tamperedS}`)).toThrow(InviteFormatError);
  });

  it('formatInviteFragment validates arguments fail-closed', () => {
    expect(() => formatInviteFragment({ inviteId: 'short', inviteSecret: validSecret, secret: rawSecret })).toThrow(InviteFormatError);
    expect(() => formatInviteFragment({ inviteId: validId, inviteSecret: 'short', secret: rawSecret })).toThrow(InviteFormatError);
    expect(() => formatInviteFragment({ inviteId: validId, inviteSecret: validSecret, secret: 'invalid-s' })).toThrow();
  });
});
