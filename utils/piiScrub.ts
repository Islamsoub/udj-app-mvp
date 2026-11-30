// Pure helpers for services/sentry.ts — no React Native imports, so the tests
// run under plain node.
//
// CLAUDE.md (security, P0): no student ID, name or grade in error reports.
// sentry.ts already removes matricules, bearer tokens and JWTs by pattern. Names
// and grades cannot be matched by pattern — any capitalised word could be a
// name, any number a grade — so they are handled by what IS known instead:
//   - names: the signed-in student's own first and last name, matched exactly;
//   - grades: values stored under keys that only ever hold marks.

export const REDACTED = '[redacted]';

// Too short a part ("Al", "Ou") would match inside ordinary words and stack
// frames; such a part stays covered by the full name.
const MIN_PART = 3;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Letters and digits a name must not touch on either side, for engines without
// Unicode property escapes: ASCII, Latin-1 and Latin Extended (accents), and
// Arabic with its supplement and presentation forms.
const WORD_CHARS = 'A-Za-z0-9\\u00C0-\\u024F\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF';

/**
 * One regex for the full name and each part of it, longest first so "Ahmed
 * Omar Said" is replaced whole before "Omar" alone. Unicode-aware boundaries:
 * \b only knows ASCII letters, and these names may carry accents or Arabic.
 * Returns null when there is nothing to match.
 *
 * Preferred form: lookbehind + \p{L}. If the JS engine rejects that (older
 * Hermes builds lack lookbehind or property escapes), a fallback uses explicit
 * character ranges and captures the preceding character instead of looking
 * behind it; redactNames puts that character back. Building the matcher must
 * never throw: it runs inside Sentry setup and an auth-store listener.
 */
export function buildNameMatcher(firstName?: string | null, lastName?: string | null): RegExp | null {
  const full = [firstName, lastName].filter(Boolean).join(' ').trim();
  if (!full) return null;
  const parts = full.split(/\s+/).filter((p) => p.length >= MIN_PART);
  const alt = Array.from(new Set([full, ...parts]))
    .sort((a, b) => b.length - a.length)
    .map(escape)
    .join('|');
  try {
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'giu');
  } catch {
    try {
      return new RegExp(`(^|[^${WORD_CHARS}])(?:${alt})(?![${WORD_CHARS}])`, 'gi');
    } catch {
      return null;
    }
  }
}

export function redactNames(value: string, matcher: RegExp | null): string {
  if (!matcher) return value;
  matcher.lastIndex = 0;
  // The fallback form captures the character before the name (group 1); the
  // preferred form has no capture group, so the second argument is the offset.
  return value.replace(matcher, (_m: string, before: unknown) =>
    (typeof before === 'string' ? before : '') + REDACTED,
  );
}

// Keys that only ever carry marks or averages in this app's data: the SQLite
// grades columns (cc_score, exam_score, final_score), the API's camelCase
// (ccScore, examScore, finalScore, average, gpa), the GPA history, and the
// semester mention ("Assez bien"…), which is derived from the average.
const GRADE_KEY_RE = /^(?:cc_?score|exam_?score|final_?score|score|scores|grade|grades|gpa|average|averages|moyenne|semester_?average|mention)$/i;

export function isGradeKey(key: string): boolean {
  return GRADE_KEY_RE.test(key);
}
