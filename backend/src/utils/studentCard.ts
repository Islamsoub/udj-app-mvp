import crypto from 'node:crypto';
import prisma from './prisma';
import { env } from './env';

/**
 * The student card's QR code, and how it is checked.
 *
 * Rule (CLAUDE.md, security, P0): "QR: HMAC-SHA256 signed, 60s expiry, signing
 * key never leaves server". Every code here is exactly that, online or not:
 *
 *  - A code belongs to one student and one minute of clock time:
 *        c2.<studentId>.<minute>.<mac>
 *    minute = floor(unix seconds / 60) in base 36, mac = the first 16 bytes of
 *    HMAC-SHA256(QR_SECRET, "unipocket-card:v2:<studentId>:<minute>") in
 *    base64url. It checks as valid only during its own minute.
 *  - The app is online when it fetches codes, not when it shows them. It
 *    downloads the next CODES_PER_BATCH minutes at once and shows the code of
 *    the current minute, so a card works offline for up to a day while every
 *    code it shows still expires 60 s after its minute starts. QR_SECRET never
 *    leaves the server; the phone only holds codes already signed.
 *  - Who the student is comes from the database at check time, so suspending a
 *    student stops their codes from checking as valid immediately, batch or not.
 *
 * The QR content is a link, CARD_VERIFY_URL + "#t=" + code, so any phone
 * camera opens the public check page; the admin and app scanners read the same
 * code out of it. After "#", it is never sent to a server by the browser.
 */

export const CARD_VERIFY_URL = 'https://app.unipocket.io/verify';

/** Minutes of codes per download: one day. */
export const CODES_PER_BATCH = 24 * 60;

/**
 * Leeway around a code's minute, for the two things that are not the
 * student's doing: a phone clock a little off, and the seconds between the
 * scan and the check reaching the server (page load on 3G). A code is accepted
 * from GRACE_S before its minute starts to GRACE_S after it ends.
 */
export const GRACE_S = 20;

const VERSION = 'c2';
const MAC_BYTES = 16;

const minuteOf = (ms: number) => Math.floor(ms / 60_000);

function mac(studentId: string, minute: number): string {
  return crypto
    .createHmac('sha256', env.QR_SECRET)
    .update(`unipocket-card:v2:${studentId}:${minute}`)
    .digest()
    .subarray(0, MAC_BYTES)
    .toString('base64url');
}

export function cardCode(studentId: string, minute: number): string {
  return `${VERSION}.${studentId}.${minute.toString(36)}.${mac(studentId, minute)}`;
}

/**
 * A batch of codes, compact: every code shares the prefix
 * "<CARD_VERIFY_URL>#t=c2.<studentId>." and differs only by minute and mac.
 * The app rebuilds code n as  prefix + (firstMinute + n).toString(36) + "." + macs[n].
 * About 35 KB for a day instead of ~160 KB of full links.
 */
export interface CardBatch {
  /** Server clock when the batch was made, so the app can correct its own. */
  serverTime: string;
  prefix: string;
  firstMinute: number;
  macs: string[];
}

export function issueCardBatch(studentId: string, now = new Date()): CardBatch {
  const first = minuteOf(now.getTime());
  const macs: string[] = new Array(CODES_PER_BATCH);
  for (let i = 0; i < CODES_PER_BATCH; i++) macs[i] = mac(studentId, first + i);
  return {
    serverTime: now.toISOString(),
    prefix: `${CARD_VERIFY_URL}#t=${VERSION}.${studentId}.`,
    firstMinute: first,
    macs,
  };
}

const CODE_RE = /^c2\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})$/;

/**
 * The code out of what a scanner read: the whole link (only from the check
 * page's own address) or the bare code. Anything else yields null.
 */
export function extractCardCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (raw.length === 0 || raw.length > 512) return null;
  const prefix = `${CARD_VERIFY_URL}#t=`;
  const candidate = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return CODE_RE.test(candidate) ? candidate : null;
}

export type CardCheck =
  | { ok: true; studentId: string; issuedAt: string; expiresAt: string }
  | { ok: false; reason: 'expired' | 'invalid'; expiredAt?: string };

export function checkCardCode(code: string, now = new Date()): CardCheck {
  const m = CODE_RE.exec(code);
  if (!m) return { ok: false, reason: 'invalid' };
  const [, studentId, minute36, given] = m;
  const minute = parseInt(minute36, 36);
  if (!Number.isSafeInteger(minute)) return { ok: false, reason: 'invalid' };

  const expected = Buffer.from(mac(studentId, minute), 'base64url');
  const got = Buffer.from(given, 'base64url');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
    return { ok: false, reason: 'invalid' };
  }

  const start = minute * 60_000;
  const end = start + 60_000;
  const t = now.getTime();
  if (t >= end + GRACE_S * 1000) {
    return { ok: false, reason: 'expired', expiredAt: new Date(end).toISOString() };
  }
  // A code for a minute that has not come yet (beyond the clock leeway) is
  // genuine but not usable now; treat it like a forged one rather than invite
  // showing tomorrow's codes today.
  if (t < start - GRACE_S * 1000) return { ok: false, reason: 'invalid' };

  return { ok: true, studentId, issuedAt: new Date(start).toISOString(), expiresAt: new Date(end).toISOString() };
}

export interface CardHolder {
  id: string;
  firstName: string;
  lastName: string;
  studentIdDisplay: string;
  photoUrl: string | null;
  status: string;
  currentSemester: number;
  programme: { nameFr: string; nameAr: string; level: string };
  faculty: { id: string; nameFr: string; nameAr: string };
}

export async function loadCardHolder(studentId: string): Promise<CardHolder | null> {
  const s = await prisma.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      studentIdDisplay: true,
      photoUrl: true,
      status: true,
      currentSemester: true,
      programme: {
        select: {
          nameFr: true,
          nameAr: true,
          level: true,
          faculty: { select: { id: true, nameFr: true, nameAr: true } },
        },
      },
    },
  });
  if (!s) return null;
  const { faculty, ...programme } = s.programme;
  return { ...s, status: String(s.status), programme: { ...programme, level: String(programme.level) }, faculty };
}

export type CardStudent = Omit<CardHolder, 'id' | 'faculty'> & { faculty: Omit<CardHolder['faculty'], 'id'> };

/**
 * The answer every scanner gets. `student` only for a genuine, current code;
 * whether the public check also gets it for an inactive student is the
 * caller's choice (see verifyCard's `revealInactive`).
 */
export interface CardVerdict {
  valid: boolean;
  reason?: 'expired' | 'invalid' | 'inactive';
  issuedAt?: string;
  expiresAt?: string;
  checkedAt: string;
  student?: CardStudent;
}

/**
 * Checks a scanned code. `revealInactive`: whether a genuine code of a
 * student who is no longer active (suspended, graduated) comes back with who
 * it is. The public check says only "not valid" (Islam, 2026-11-30: a
 * disciplinary status is not shown to whoever scans); the admin portal names
 * the student and the status.
 */
export async function verifyCard(
  input: unknown,
  { revealInactive }: { revealInactive: boolean },
  now = new Date()
): Promise<{ verdict: CardVerdict; holder: CardHolder | null }> {
  const checkedAt = now.toISOString();
  const code = extractCardCode(input);
  if (!code) return { verdict: { valid: false, reason: 'invalid', checkedAt }, holder: null };

  const check = checkCardCode(code, now);
  if (!check.ok) {
    return {
      verdict: { valid: false, reason: check.reason, checkedAt, ...(check.expiredAt ? { expiresAt: check.expiredAt } : {}) },
      holder: null,
    };
  }

  const holder = await loadCardHolder(check.studentId);
  if (!holder) return { verdict: { valid: false, reason: 'invalid', checkedAt }, holder: null };

  const { id: _id, faculty, ...rest } = holder;
  const student: CardStudent = { ...rest, faculty: { nameFr: faculty.nameFr, nameAr: faculty.nameAr } };
  const times = { issuedAt: check.issuedAt, expiresAt: check.expiresAt, checkedAt };

  if (holder.status !== 'ACTIVE') {
    return {
      verdict: { valid: false, reason: 'inactive', ...times, ...(revealInactive ? { student } : {}) },
      holder: revealInactive ? holder : null,
    };
  }
  return { verdict: { valid: true, ...times, student }, holder };
}
