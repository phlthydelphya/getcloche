import { useState, useEffect, useCallback } from 'react';
import { formatInviteFragment } from '../admission/invite';
import type { ActiveInvite, InviteStatus } from './adapter';
import * as adapter from './adapter';
import { RoomQr, qrPng } from './RoomQr';
import { withRoomName } from './roomName';
import './share-panel.css';

export interface SharePanelProps {
  roomId: string;
  secretText: string;
  /** 'prejoin' (Q11): room link, password and Share via only; no QR, invite link, rotate or revoke. */
  form?: 'call' | 'prejoin';
  activeInvite?: ActiveInvite | null;
  status?: InviteStatus;
  errorMessage?: string | null;
  onRotate?: () => void | Promise<void>;
  onRevokeAll?: () => void | Promise<void>;
  /** Rotate Link and Revoke All Links are the host's alone (NIT-1); off unless set. */
  hostControls?: boolean;
  /** Room redesign R2: the room's name rides in the invite link's fragment, never anywhere else. */
  roomName?: string;
}

type CopyField = 'qr' | 'invite' | 'room' | 'password';

function resolveAdapter() {
  const safeGet = (key: string) => {
    try {
      return (adapter as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };

  const glob = (globalThis as unknown as { __latchInvite?: Record<string, unknown> }).__latchInvite;
  const legacy = (globalThis as unknown as {
    __latchLegacy?: { rotateInvite?: () => void; revokeAllInvites?: () => void };
  }).__latchLegacy;

  const getActiveInviteFn =
    (safeGet('getActiveInvite') as (() => ActiveInvite | null) | undefined) ??
    (glob?.getActiveInvite as (() => ActiveInvite | null) | undefined) ??
    (() => null);

  const getInviteStatusFn =
    (safeGet('getInviteStatus') as (() => InviteStatus) | undefined) ??
    (glob?.getInviteStatus as (() => InviteStatus) | undefined) ??
    (() => 'idle' as InviteStatus);

  const getInviteErrorFn =
    (safeGet('getInviteError') as (() => string | null) | undefined) ??
    (glob?.getInviteError as (() => string | null) | undefined) ??
    (() => null);

  const subscribeInviteFn =
    (safeGet('subscribeInvite') as typeof adapter.subscribeInvite | undefined) ??
    (glob?.subscribeInvite as typeof adapter.subscribeInvite | undefined);

  const rotateInviteFn =
    (safeGet('rotateInvite') as (() => void) | undefined) ??
    (glob?.rotateInvite as (() => void) | undefined) ??
    legacy?.rotateInvite ??
    (() => {});

  const revokeAllInvitesFn =
    (safeGet('revokeAllInvites') as (() => void) | undefined) ??
    (glob?.revokeAllInvites as (() => void) | undefined) ??
    legacy?.revokeAllInvites ??
    (() => {});

  return {
    getActiveInvite: getActiveInviteFn,
    getInviteStatus: getInviteStatusFn,
    getInviteError: getInviteErrorFn,
    subscribeInvite: subscribeInviteFn,
    rotateInvite: rotateInviteFn,
    revokeAllInvites: revokeAllInvitesFn,
  };
}

/**
 * The 2.2 share panel: the invite link, or the room link with the password
 * sent separately. In INV-01, the invite link includes a revocable room-wide
 * token formatted as a V1 fragment (#v1.{inviteId}.{inviteSecret}.{S}).
 * Host controls allow rotating the active token or revoking all links.
 */
export function SharePanel({
  roomId,
  secretText,
  form = 'call',
  activeInvite: propsActiveInvite,
  status: propsStatus,
  errorMessage: propsErrorMessage,
  onRotate,
  onRevokeAll,
  hostControls = false,
  roomName = '',
}: SharePanelProps) {
  const isControlled = propsActiveInvite !== undefined;

  const [adapterInvite, setAdapterInvite] = useState<ActiveInvite | null>(() =>
    resolveAdapter().getActiveInvite(),
  );
  const [adapterStatus, setAdapterStatus] = useState<InviteStatus>(() =>
    resolveAdapter().getInviteStatus(),
  );
  const [adapterError, setAdapterError] = useState<string | null>(() =>
    resolveAdapter().getInviteError(),
  );
  const [copiedField, setCopiedField] = useState<CopyField | null>(null);

  useEffect(() => {
    const ap = resolveAdapter();
    if (isControlled || typeof ap.subscribeInvite !== 'function') return;
    const unsubscribe = ap.subscribeInvite((invite, status, err) => {
      setAdapterInvite(invite);
      setAdapterStatus(status);
      setAdapterError(err);
    });
    return unsubscribe;
  }, [isControlled]);

  const currentInvite = isControlled ? propsActiveInvite : adapterInvite;
  const currentStatus = propsStatus !== undefined ? propsStatus : adapterStatus;
  const currentError = propsErrorMessage !== undefined ? propsErrorMessage : adapterError;

  const roomUrl = `${window.location.origin}/${roomId}`;

  let inviteUrl = '';
  if (currentInvite) {
    try {
      const fragment = formatInviteFragment({
        inviteId: currentInvite.inviteId,
        inviteSecret: currentInvite.inviteSecret,
        secret: secretText,
      });
      inviteUrl = `${roomUrl}${fragment}`;
    } catch {
      if (
        /^[A-Za-z0-9_-]{22}$/.test(currentInvite.inviteId || '') &&
        /^[A-Za-z0-9_-]{43}$/.test(currentInvite.inviteSecret || '') &&
        Boolean(secretText)
      ) {
        inviteUrl = `${roomUrl}#v1.${currentInvite.inviteId}.${currentInvite.inviteSecret}.${secretText}`;
      } else {
        inviteUrl = '';
      }
    }
    inviteUrl = withRoomName(inviteUrl, roomName);
  }

  const handleRotate = useCallback(async () => {
    if (onRotate) {
      await onRotate();
    } else {
      resolveAdapter().rotateInvite();
    }
  }, [onRotate]);

  const handleRevokeAll = useCallback(async () => {
    if (onRevokeAll) {
      await onRevokeAll();
    } else {
      resolveAdapter().revokeAllInvites();
    }
  }, [onRevokeAll]);

  const markCopied = useCallback((field: CopyField) => {
    setCopiedField(field);
    setTimeout(() => setCopiedField(prev => (prev === field ? null : prev)), 2000);
  }, []);

  const copyToClipboard = useCallback(async (text: string, field: CopyField) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        markCopied(field);
      }
    } catch {}
  }, [markCopied]);

  const isCall = form === 'call';
  // Only the host is ever sent an invite (a co-host gets one after a removal rotates it), so anyone
  // else in the call would wait on "Generating invite link..." forever: they share the room link.
  const showInvite = isCall && (hostControls || Boolean(currentInvite));
  // Q14: the QR and Share via carry the invite link's href. Its #fragment holds the password, as
  // the invite link always has; no path or query ever does. The pre-join shares the room link only.
  const inviteHref = isCall && inviteUrl ? new URL(inviteUrl).href : '';
  const shareUrl = showInvite ? inviteHref : roomUrl;
  const canShare = typeof navigator !== 'undefined' && 'share' in navigator;
  const canCopyImage = typeof window !== 'undefined' && 'ClipboardItem' in window;

  const handleShare = useCallback(() => {
    navigator.share({ url: shareUrl }).catch(() => {});
  }, [shareUrl]);

  // Off-plan #17: write() runs inside the click, with the PNG still being drawn, so Safari keeps the gesture.
  const copyQrImage = useCallback(() => {
    try {
      const png = qrPng(inviteHref);
      png.catch(() => {});
      navigator.clipboard
        .write([new ClipboardItem({ 'image/png': png })])
        .then(() => markCopied('qr'), () => {});
    } catch {}
  }, [inviteHref, markCopied]);

  const isBusy = currentStatus === 'rotating' || currentStatus === 'revoking';

  const shareVia =
    canShare && shareUrl ? (
      <div className="share-option">
        <button type="button" className="cl-btn cl-btn--secondary cl-btn--compact" onClick={handleShare}>
          Share via
        </button>
      </div>
    ) : null;

  return (
    <section className="share-panel" aria-label="Share this room">
      {showInvite ? (
        <div className="share-option">
          <h2>Invite link</h2>
          <p>Whoever opens it goes straight to preflight.</p>
          {inviteHref ? (
            <div className="share-qr">
              <RoomQr text={inviteHref} label="QR code for the invite link" />
              {canCopyImage ? (
                <button
                  type="button"
                  className="cl-btn cl-btn--secondary cl-btn--compact"
                  onClick={copyQrImage}
                >
                  {copiedField === 'qr' ? 'Copied' : 'Copy QR code'}
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="share-row">
            <input
              aria-label="Invite link"
              className="cl-input share-value"
              readOnly
              value={inviteUrl}
              placeholder={
                currentStatus === 'rotating'
                  ? 'Rotating invite link...'
                  : currentStatus === 'revoked'
                  ? 'No active invite link'
                  : 'Generating invite link...'
              }
            />
            {inviteUrl ? (
              <button
                type="button"
                className="cl-btn cl-btn--primary cl-btn--compact"
                onClick={() => copyToClipboard(inviteUrl, 'invite')}
                aria-label="Copy invite link"
              >
                {copiedField === 'invite' ? 'Copied' : 'Copy'}
              </button>
            ) : null}
          </div>

          {hostControls ? (
            <div className="share-actions">
              <button
                type="button"
                className="cl-btn cl-btn--secondary cl-btn--compact"
                onClick={handleRotate}
                disabled={isBusy}
                aria-label="Rotate Link"
              >
                {currentStatus === 'rotating' ? 'Rotating...' : 'Rotate Link'}
              </button>
              <button
                type="button"
                className="cl-btn cl-btn--secondary cl-btn--compact share-danger"
                onClick={handleRevokeAll}
                disabled={isBusy || currentStatus === 'revoked' || !currentInvite}
                aria-label="Revoke All Links"
              >
                {currentStatus === 'revoking' ? 'Revoking...' : 'Revoke All Links'}
              </button>
            </div>
          ) : null}

          {currentStatus === 'rotating' && (
            <p className="share-status" role="status">
              Rotating invite link...
            </p>
          )}
          {currentStatus === 'revoking' && (
            <p className="share-status" role="status">
              Revoking all links...
            </p>
          )}
          {currentStatus === 'revoked' && (
            <p className="share-status share-status--alert" role="status">
              All invite links have been revoked.{hostControls ? ' Click "Rotate Link" to issue a new invite link.' : ''}
            </p>
          )}
          {currentError && (
            <p className="share-status share-status--alert" role="alert">
              {currentError}
            </p>
          )}
        </div>
      ) : null}

      {showInvite ? shareVia : null}

      <div className="share-option">
        <h2>Room link and password</h2>
        <p>Send them separately. Whoever opens only the room link is asked for the password first.</p>
        <div className="share-row">
          <input aria-label="Room link" className="cl-input share-value" readOnly value={roomUrl} />
          <button
            type="button"
            className="cl-btn cl-btn--secondary cl-btn--compact"
            onClick={() => copyToClipboard(roomUrl, 'room')}
            aria-label="Copy room link"
          >
            {copiedField === 'room' ? 'Copied' : 'Copy'}
          </button>
        </div>
        <div className="share-row">
          <input aria-label="Password" className="cl-input share-value" readOnly value={secretText} />
          <button
            type="button"
            className="cl-btn cl-btn--secondary cl-btn--compact"
            onClick={() => copyToClipboard(secretText, 'password')}
            aria-label="Copy password"
          >
            {copiedField === 'password' ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>

      {showInvite ? null : shareVia}
    </section>
  );
}
