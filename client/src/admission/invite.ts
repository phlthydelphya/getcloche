import type { Bytes } from './encoding';
import { decodeRoomSecret, formatRoomSecret, SecretFormatError } from './secret';

export type InviteFormatReason = 'parts' | 'version' | 'inviteId' | 'inviteSecret' | 'secret';

export class InviteFormatError extends Error {
  readonly reason: InviteFormatReason;

  constructor(reason: InviteFormatReason, message: string) {
    super(message);
    this.name = 'InviteFormatError';
    this.reason = reason;
  }
}

export interface ParsedInviteFragment {
  inviteId: string;
  inviteSecret: string;
  secret: Bytes;
  secretText: string;
}

export interface FormatInviteOptions {
  inviteId: string;
  inviteSecret: string;
  secret: Bytes | string;
}

const INVITE_ID_REGEX = /^[A-Za-z0-9_-]{22}$/;
const INVITE_SECRET_REGEX = /^[A-Za-z0-9_-]{43}$/;

/**
 * Parses a V1 invite fragment (#v1.{inviteId}.{inviteSecret}.{S}).
 *
 * Strict fail-closed: requires exactly 4 dot-delimited parts with the 'v1'
 * prefix. Legacy bare-S links or malformed tokens are rejected with
 * InviteFormatError; there is NO V0 fallback (Invariant 7).
 */
export function parseInviteFragment(raw: string | null | undefined): ParsedInviteFragment {
  if (!raw || raw.length === 0) {
    throw new InviteFormatError('parts', 'missing invite fragment');
  }

  const clean = raw.startsWith('#') ? raw.slice(1) : raw;
  const parts = clean.split('.');

  if (parts.length !== 4) {
    throw new InviteFormatError('parts', `expected 4 dot-separated segments, got ${parts.length}`);
  }

  if (parts[0] !== 'v1') {
    throw new InviteFormatError('version', `unsupported invite version: ${parts[0]}`);
  }

  const inviteId = parts[1];
  if (!INVITE_ID_REGEX.test(inviteId)) {
    throw new InviteFormatError('inviteId', 'inviteId must be 16 bytes base64url (22 chars)');
  }

  const inviteSecret = parts[2];
  if (!INVITE_SECRET_REGEX.test(inviteSecret)) {
    throw new InviteFormatError('inviteSecret', 'inviteSecret must be 32 bytes base64url (43 chars)');
  }

  let secret: Bytes;
  try {
    secret = decodeRoomSecret(parts[3]);
  } catch (error) {
    if (error instanceof SecretFormatError) {
      throw new InviteFormatError('secret', error.message);
    }
    throw error;
  }

  return {
    inviteId,
    inviteSecret,
    secret,
    secretText: formatRoomSecret(secret),
  };
}

/**
 * Formats a V1 invite fragment (#v1.{inviteId}.{inviteSecret}.{S}).
 *
 * Validates inviteId (16B base64url), inviteSecret (32B base64url), and the
 * room secret S before producing the formatted string.
 */
export function formatInviteFragment(options: FormatInviteOptions, prefixHash: boolean = true): string {
  const { inviteId, inviteSecret, secret } = options;

  if (!INVITE_ID_REGEX.test(inviteId)) {
    throw new InviteFormatError('inviteId', 'inviteId must be 16 bytes base64url (22 chars)');
  }

  if (!INVITE_SECRET_REGEX.test(inviteSecret)) {
    throw new InviteFormatError('inviteSecret', 'inviteSecret must be 32 bytes base64url (43 chars)');
  }

  let secretText: string;
  if (typeof secret === 'string') {
    const decoded = decodeRoomSecret(secret);
    secretText = formatRoomSecret(decoded);
  } else {
    secretText = formatRoomSecret(secret);
  }

  const body = `v1.${inviteId}.${inviteSecret}.${secretText}`;
  return prefixHash ? `#${body}` : body;
}
