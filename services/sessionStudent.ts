// The signed-in student's profile — the auth store's `student` — kept on the
// device, so a cold start without a connection can enter the app as that
// student. Without it the store's student stays null until /student/me answers:
// the screens that read it (settings, account info, the card's stored minute
// codes, which are keyed by the student's id) had nothing to show offline.
//
// Stored in the encrypted SQLite database (SQLCipher), next to the cached
// profile it mirrors; never in SecureStore (2 KB values) or AsyncStorage.
// One row. Saved whenever a profile arrives from the server, deleted on logout
// and when the server refuses the session.
//
// Its own table, created on first use (no existing CREATE TABLE is edited).
// Every function catches: losing this copy only means an offline cold start
// shows less until the connection returns.

import type * as SQLite from 'expo-sqlite';
import { getDb } from './db';
import { useAuthStore, type StudentProfile } from '@/stores/authStore';

const TABLE = `CREATE TABLE IF NOT EXISTS session_student (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  profile_json TEXT NOT NULL,
  saved_at TEXT NOT NULL
)`;

let ready: Promise<void> | null = null;

async function db(): Promise<SQLite.SQLiteDatabase> {
  const d = await getDb();
  if (!ready) {
    ready = d.execAsync(TABLE).catch((err: unknown) => {
      ready = null;
      throw err;
    });
  }
  await ready;
  return d;
}

function isProfile(v: unknown): v is StudentProfile {
  const p = v as Partial<StudentProfile> | null;
  return (
    !!p &&
    typeof p.id === 'string' &&
    p.id.length > 0 &&
    typeof p.firstName === 'string' &&
    typeof p.lastName === 'string' &&
    typeof p.programme === 'object' &&
    p.programme !== null &&
    typeof p.faculty === 'object' &&
    p.faculty !== null
  );
}

export async function saveSessionStudent(student: StudentProfile): Promise<void> {
  try {
    const d = await db();
    await d.runAsync(
      'INSERT OR REPLACE INTO session_student (id, profile_json, saved_at) VALUES (1, ?, ?)',
      [JSON.stringify(student), new Date().toISOString()],
    );
  } catch {
    // Not fatal. Not logged: the profile holds the student's name.
  }
}

export async function loadSessionStudent(): Promise<StudentProfile | null> {
  try {
    const d = await db();
    const row = await d.getFirstAsync<{ profile_json: string }>(
      'SELECT profile_json FROM session_student WHERE id = 1',
    );
    if (!row) return null;
    const parsed: unknown = JSON.parse(row.profile_json);
    return isProfile(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function clearSessionStudent(): Promise<void> {
  try {
    const d = await db();
    await d.runAsync('DELETE FROM session_student');
  } catch {
    // Logout must not fail on this.
  }
}

let persisting = false;

/**
 * Saves every profile the auth store receives (login, cold-start restore, a
 * screen's /student/me refresh). Call once at startup, after the database
 * migrations. A null student (sign-out) is never saved; logout deletes the row.
 */
export function startPersistingSessionStudent(): void {
  if (persisting) return;
  persisting = true;
  useAuthStore.subscribe((state, prev) => {
    if (state.student && state.student !== prev.student) void saveSessionStudent(state.student);
  });
}
