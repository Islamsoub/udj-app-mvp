import { ApiError } from '@/lib/api-client';

/**
 * The public student-card check, against this app's own /api/verify route.
 *
 * Bare `fetch`, like auth-client.ts: no session is involved (the person
 * checking a card usually has no account), so nothing is retried or refreshed,
 * and the answer is never cached — offline-cache.ts does not see it.
 */

export type CardReason = 'expired' | 'invalid' | 'inactive';

export interface CardStudent {
  firstName: string;
  lastName: string;
  studentIdDisplay: string;
  photoUrl: string | null;
  status: string;
  currentSemester: number;
  programme: { nameFr: string; nameAr: string; level: string };
  faculty: { nameFr: string; nameAr: string };
}

export interface CardVerdict {
  valid: boolean;
  reason?: CardReason;
  issuedAt?: string;
  expiresAt?: string;
  checkedAt: string;
  student?: CardStudent;
}

/** The token as the QR link carries it, after "#t=". Null when absent. */
export function tokenFromHash(hash: string): string | null {
  const m = hash.match(/(?:^#|&)t=([A-Za-z0-9_\-.]+)/);
  return m ? m[1] : null;
}

export async function verifyCardCode(code: string): Promise<CardVerdict> {
  const res = await fetch('/api/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
    cache: 'no-store',
    credentials: 'omit',
  });
  const body = await res.json().catch(() => null);
  const verdict = res.ok ? parseVerdict(body) : null;
  if (!verdict) throw new ApiError(res.ok ? 502 : res.status, body);
  return verdict;
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isDate = (v: unknown): v is string => isStr(v) && Number.isFinite(Date.parse(v));

/**
 * The answer, checked field by field before the page renders it. A missing
 * date or programme must never crash the page a guard is holding up; a
 * malformed answer is reported like any other failed check.
 */
function parseVerdict(body: unknown): CardVerdict | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.valid !== 'boolean') return null;
  const reason = b.reason === 'expired' || b.reason === 'invalid' || b.reason === 'inactive' ? b.reason : undefined;
  if (!b.valid && !reason) return null;

  let student: CardStudent | undefined;
  const s = b.student as Record<string, unknown> | undefined;
  if (s) {
    const p = s.programme as Record<string, unknown> | null | undefined;
    const f = s.faculty as Record<string, unknown> | null | undefined;
    if (
      !isStr(s.firstName) ||
      !isStr(s.lastName) ||
      !isStr(s.studentIdDisplay) ||
      !isStr(s.status) ||
      typeof s.currentSemester !== 'number' ||
      !p ||
      !isStr(p.nameFr) ||
      !f ||
      !isStr(f.nameFr)
    ) {
      return null;
    }
    student = {
      firstName: s.firstName,
      lastName: s.lastName,
      studentIdDisplay: s.studentIdDisplay,
      photoUrl: isStr(s.photoUrl) && /^https:\/\//.test(s.photoUrl) ? s.photoUrl : null,
      status: s.status,
      currentSemester: s.currentSemester,
      programme: { nameFr: p.nameFr, nameAr: isStr(p.nameAr) ? p.nameAr : '', level: isStr(p.level) ? p.level : '' },
      faculty: { nameFr: f.nameFr, nameAr: isStr(f.nameAr) ? f.nameAr : '' },
    };
  }
  // A valid card always comes with who it is.
  if (b.valid && !student) return null;

  return {
    valid: b.valid,
    ...(reason ? { reason } : {}),
    ...(isDate(b.issuedAt) ? { issuedAt: b.issuedAt } : {}),
    ...(isDate(b.expiresAt) ? { expiresAt: b.expiresAt } : {}),
    checkedAt: isDate(b.checkedAt) ? b.checkedAt : new Date().toISOString(),
    ...(student ? { student } : {}),
  };
}
