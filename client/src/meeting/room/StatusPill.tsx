import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef } from 'react';

export type Security = 'securing' | 'verified' | 'failed';

/** Fixed copy (design/BRAND.md §14). The room's only statement about encryption, so there is
    nothing to pass and nothing to soften: the client that verified the call chooses the state,
    and nothing here can reach "verified" on its own. */
type Look = 'outline' | 'filled' | 'broken';

const COPY: Record<Security, { word: string; line: string; look: Look }> = {
  securing: {
    word: 'Settling in…',
    line: 'We’re putting this call’s keys in place. Nothing says encrypted until they are.',
    look: 'outline',
  },
  verified: {
    word: 'Encrypted',
    line: 'What’s said in the room stays with the people in it.',
    look: 'filled',
  },
  failed: {
    word: 'Private line lost',
    line: 'This call’s keys didn’t hold. Without them we send nothing in the clear.',
    look: 'broken',
  },
};

const known = (value: unknown): value is Security => value === 'securing' || value === 'verified' || value === 'failed';

export type RoomCode = { epoch: number; code: string };
export type VerifyAsk = { seq: number; fromHost: boolean };

export type StatusPillProps = {
  security: Security;
  /** Visible encryption v1: this epoch's room code, from the MLS epoch authenticator. */
  verify?: RoomCode | null;
  /** The host's latest ask to compare codes (`fromHost` false on the host's own). */
  verifyAsk?: VerifyAsk | null;
  /** The host's "Ask everyone to check"; absent for everyone else. */
  onAskVerify?: () => void;
} & Omit<ComponentPropsWithoutRef<'span'>, 'children'>;

/** Fixed copy for the room code. It proves everyone holds the same keys, so no one sees a
    different room; it says nothing about who anyone is, and never claims to. */
const CODE = {
  label: 'Room code',
  line: 'Everyone here sees the same code. Read it aloud together: if anyone’s is different, stop and say so. It changes whenever someone joins or leaves.',
  ask: 'Ask everyone to check',
  asked: 'You asked everyone to read their code aloud.',
  askedBy: 'The host asks everyone to read this code aloud and compare.',
} as const;

/** The Lines privacy mark (cloche-ds marks/privacy.svg, the sealed circle): one ring and one
    accent stroke across it. Settling in draws the ring alone, dashed; verified seals it with the
    stroke; a lost line breaks the ring open. Never a lock, shield, key or tick. */
function PrivacyMark({ look }: { look: Look }) {
  return (
    <svg className="cloche-privacy-mark" data-look={look} viewBox="0 0 24 24" width="22" height="22" fill="none"
      strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
      {look === 'broken'
        ? <path d="M 18.36 5.64 A 9 9 0 1 1 13.6 3.14" stroke="currentColor" />
        : <path d="M 21 12 A 9 9 0 1 1 3 12 A 9 9 0 1 1 21 12" stroke="currentColor" strokeDasharray={look === 'outline' ? '3 4' : undefined} />}
      {look === 'outline' ? null : <path className="cloche-privacy-mark-accent" d="M 3 12 H 21" />}
    </svg>
  );
}

/** The privacy mark: the Room board's pill in the middle of the header (Lines mockups, 2026-12-03,
    in place of the arch bands): the sealed circle and, on a wide screen, the state's line beside
    it. The state word is the element's whole text (read by screen readers and the browser checks);
    the line is drawn from `data-line` (room-lines.css), so it never joins that text. Tapping opens
    a small card with the line again and, once verified, the room code. */
export function StatusPill({ security, verify = null, verifyAsk = null, onAskVerify, ...rest }: StatusPillProps) {
  const state: Security = known(security) ? security : 'securing';
  const { word, line, look } = COPY[state];
  const [open, setOpen] = useState(false);
  const card = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  // Only a code for a call whose keys are in place: the drawer never shows one while settling in.
  const code = state === 'verified' && verify && typeof verify.code === 'string' ? verify : null;
  // An ask that arrives while you're here opens the drawer on your own code; one from before
  // this mark mounted (a layout change) does not reopen it.
  const seenAsk = useRef(verifyAsk?.seq ?? 0);
  const [asked, setAsked] = useState<VerifyAsk | null>(null);
  useEffect(() => {
    if (!verifyAsk || verifyAsk.seq === seenAsk.current) return;
    seenAsk.current = verifyAsk.seq;
    setAsked(verifyAsk);
    if (verifyAsk.fromHost) setOpen(true);
  }, [verifyAsk]);
  useEffect(() => {
    if (!open) setAsked(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <span className="cloche-privacy" ref={wrap}>
      <span {...rest} className="latch-status-pill" role="status" aria-live="polite" data-security={state}>
        <button
          type="button"
          className="cloche-privacy-button"
          data-line={line}
          aria-expanded={open}
          aria-controls={card}
          onClick={() => setOpen(value => !value)}
        >
          <PrivacyMark look={look} />
          <span className="cloche-privacy-word">{word}</span>
        </button>
      </span>
      <span className="cloche-privacy-card" id={card} hidden={!open} data-testid="security-drawer">
        <strong className="cloche-privacy-card-word">{word}</strong>
        <span className="cloche-privacy-card-line">{line}</span>
        {code ? (
          <span className="cloche-privacy-code-block">
            <span className="cloche-privacy-code-label">{CODE.label}</span>
            <span className="cloche-privacy-code" data-testid="room-code" data-code-epoch={code.epoch}>
              {code.code.split(' ').map((group, index) => <span key={index}>{group}</span>)}
            </span>
            {asked ? (
              <span className="cloche-privacy-asked" role="status">{asked.fromHost ? CODE.askedBy : CODE.asked}</span>
            ) : null}
            <span className="cloche-privacy-card-line">{CODE.line}</span>
            {onAskVerify ? (
              <button type="button" className="cloche-privacy-ask" onClick={onAskVerify}>{CODE.ask}</button>
            ) : null}
          </span>
        ) : null}
      </span>
    </span>
  );
}
