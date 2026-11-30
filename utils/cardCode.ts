// The student card's QR code: which code to show, and when to fetch more.
// Pure — no React Native imports — so the tests run under plain node.
//
// Rule (CLAUDE.md, security, P0): "QR: HMAC-SHA256 signed, 60s expiry, signing
// key never leaves server". The server (backend utils/studentCard.ts) signs one
// code per minute of clock time, each valid only during its own minute. While
// online, the app downloads the next day of codes at once (GET
// /student/qr-token?batch=1) and shows the current minute's code — so the card
// works offline, every code it shows still expires after a minute, and no key
// is ever on the phone. When the stored codes run out, the card says it needs a
// connection (Islam, 2026-11-12); it never falls back to the bare matricule,
// which anyone can copy and no scanner can check.

/** What the server sends with ?batch=1. */
export interface CardBatchResponse {
  serverTime: string;
  prefix: string;
  firstMinute: number;
  macs: string[];
}

export interface QrTokenResponse {
  token: string;
  expiresAt: string;
  url?: string;
  batch?: CardBatchResponse;
}

/** A stored batch, with the phone's clock correction. */
export interface CardBatch {
  prefix: string;
  firstMinute: number;
  macs: string[];
  /** server clock − phone clock when the batch arrived, in ms. */
  clockOffsetMs: number;
}

export interface CardCode {
  /** What the QR encodes: the check-page link. */
  value: string;
  /** When this code stops being shown (phone clock), in ms. */
  expiresAtMs: number;
}

/** Fetch a new batch when less than this much of the current one is left. */
export const REFILL_BELOW_MINUTES = 12 * 60;

/** A batch to store, from the server's answer and the phone's clock on arrival. */
export function batchFrom(res: QrTokenResponse, receivedAtMs: number): CardBatch | null {
  const b = res.batch;
  if (
    !b ||
    typeof b.prefix !== 'string' ||
    !Number.isSafeInteger(b.firstMinute) ||
    !Array.isArray(b.macs) ||
    b.macs.length === 0 ||
    !b.macs.every((m) => typeof m === 'string' && /^[A-Za-z0-9_-]{22}$/.test(m))
  ) {
    return null;
  }
  const server = Date.parse(b.serverTime);
  return {
    prefix: b.prefix,
    firstMinute: b.firstMinute,
    macs: b.macs,
    clockOffsetMs: Number.isFinite(server) ? server - receivedAtMs : 0,
  };
}

/** The minute it is now on the server's clock. */
const serverMinute = (batch: CardBatch, nowMs: number) => Math.floor((nowMs + batch.clockOffsetMs) / 60_000);

/** The code for the current minute, or null when the batch does not cover it. */
export function codeAt(batch: CardBatch | null, nowMs: number): CardCode | null {
  if (!batch) return null;
  const minute = serverMinute(batch, nowMs);
  const n = minute - batch.firstMinute;
  if (n < 0 || n >= batch.macs.length) return null;
  return {
    value: `${batch.prefix}${minute.toString(36)}.${batch.macs[n]}`,
    expiresAtMs: (minute + 1) * 60_000 - batch.clockOffsetMs,
  };
}

/** Minutes of codes left from now (0 when none). */
export function minutesLeft(batch: CardBatch | null, nowMs: number): number {
  if (!batch) return 0;
  const n = serverMinute(batch, nowMs) - batch.firstMinute;
  return Math.max(0, batch.macs.length - Math.max(0, n));
}

export const needsRefill = (batch: CardBatch | null, nowMs: number): boolean =>
  minutesLeft(batch, nowMs) < REFILL_BELOW_MINUTES;

/** Seconds until the shown code changes, never below 0. */
export function secondsLeft(code: CardCode, nowMs: number): number {
  return Math.max(0, Math.ceil((code.expiresAtMs - nowMs) / 1000));
}
