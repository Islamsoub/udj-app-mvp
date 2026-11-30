import * as SQLite from 'expo-sqlite';
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { File } from 'expo-file-system';
import type {
  Schedule,
  Grade,
  NewsItem,
  StudentProfileCache,
  Attendance,
  AbsenceRecord,
  AttendanceSummary,
  AttendanceBand,
  GradesSummary,
  CachedNotification,
  NewsCategory,
} from './api';
import { COURSE_NOTES_MIGRATIONS, type SqlDb } from './courseNotesStore';
import {
  SAVED_ARTICLES_SCHEMA_VERSION,
  SAVED_ARTICLES_TABLE,
  SEED_LEGACY_SAVES,
} from './savedArticlesStore';

const DB_NAME = 'udj.db';
const ENC_TMP_NAME = 'udj_enc.db';

// SecureStore keys. The 256-bit SQLCipher key and the one-time migration flag.
const ENCRYPTION_KEY_KEY = 'db_encryption_key';
const MIGRATED_FLAG_KEY = 'db_encrypted_v1';

// Survives reboot (so background sync works) but never leaves this device and
// is not restored to a different device — see CLAUDE.md security decisions.
const SECURE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

let _db: SQLite.SQLiteDatabase | null = null;

/**
 * Returns the hex-encoded 256-bit SQLCipher key, generating and persisting one
 * in SecureStore on first run. Used as a raw key (`x'<hex>'`) so SQLCipher skips
 * PBKDF2 derivation on a value that is already cryptographically random.
 */
async function getEncryptionKey(): Promise<string> {
  const existing = await SecureStore.getItemAsync(ENCRYPTION_KEY_KEY);
  if (existing) return existing;

  const bytes = await Crypto.getRandomBytesAsync(32); // 256-bit
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  await SecureStore.setItemAsync(ENCRYPTION_KEY_KEY, hex, SECURE_OPTS);
  return hex;
}

/**
 * The directory expo-sqlite resolves database names against. Deriving both the
 * ATTACH path (plain filesystem path, consumed by the SQLCipher C layer) and the
 * expo-file-system URIs from this single source guarantees they reference the
 * exact files expo-sqlite opens.
 */
function dbDirectoryPath(): string {
  const dir = SQLite.defaultDatabaseDirectory;
  if (!dir) throw new Error('defaultDatabaseDirectory unavailable on this platform');
  return dir.replace(/\/*$/, '');
}

function dbFilePath(name: string): string {
  return `${dbDirectoryPath()}/${name}`;
}

function dbFile(name: string): File {
  const dir = dbDirectoryPath();
  const uri = dir.startsWith('file://') ? dir : `file://${dir}`;
  return new File(uri, name);
}

/**
 * One-time conversion of a legacy plaintext `udj.db` (shipped on beta devices
 * before SQLCipher) into an encrypted database, preserving all rows including
 * user-authored course_notes, bookmarks and read states.
 *
 * Runs before the encrypted database is opened. Uses SQLCipher's `sqlcipher_export`
 * to copy the plaintext `main` schema into a freshly-keyed attached database, then
 * swaps the encrypted copy into place.
 */
async function migratePlaintextIfNeeded(): Promise<void> {
  if ((await SecureStore.getItemAsync(MIGRATED_FLAG_KEY)) === 'true') return;

  // Fresh install: no legacy plaintext db to convert. openEncrypted() creates an
  // encrypted db directly. Mark migrated so we never treat it as plaintext later.
  if (!dbFile(DB_NAME).exists) {
    await SecureStore.setItemAsync(MIGRATED_FLAG_KEY, 'true', SECURE_OPTS);
    return;
  }

  const key = await getEncryptionKey();
  const encPath = dbFilePath(ENC_TMP_NAME);

  // Clear any half-written temp from a previously interrupted migration.
  const encTmp = dbFile(ENC_TMP_NAME);
  if (encTmp.exists) encTmp.delete();

  const plain = await SQLite.openDatabaseAsync(DB_NAME);
  try {
    // main (plaintext, no key) → encrypted attachment keyed with the raw hex key.
    await plain.execAsync(
      `ATTACH DATABASE '${encPath}' AS encrypted KEY "x'${key}'";` +
        `SELECT sqlcipher_export('encrypted');` +
        `DETACH DATABASE encrypted;`,
    );
  } finally {
    await plain.closeAsync();
  }

  // Drop the plaintext db and its WAL/SHM sidecars so no plaintext page or stale
  // journal sits next to the new encrypted file.
  for (const name of [DB_NAME, `${DB_NAME}-wal`, `${DB_NAME}-shm`]) {
    const f = dbFile(name);
    if (f.exists) f.delete();
  }

  // Promote the encrypted copy to the canonical name expo-sqlite opens.
  encTmp.move(dbFile(DB_NAME));

  await SecureStore.setItemAsync(MIGRATED_FLAG_KEY, 'true', SECURE_OPTS);
}

/**
 * Deletes the encrypted database and its WAL/SHM sidecars. Used by the key-loss
 * recovery path when the stored key can no longer decrypt the file.
 */
function wipeEncryptedDb(): void {
  for (const name of [DB_NAME, `${DB_NAME}-wal`, `${DB_NAME}-shm`]) {
    const f = dbFile(name);
    if (f.exists) f.delete();
  }
}

/**
 * Opens `udj.db`, applies the SQLCipher key as the very first statement, and
 * verifies it can decrypt. If the key no longer matches the file (e.g. SecureStore
 * was cleared by a restore), the cache is unrecoverable: wipe it, mint a fresh key,
 * and return a new empty encrypted db. Cached data re-syncs from the API on next
 * load; locally-authored course notes are the only non-recoverable loss.
 */
async function openEncrypted(): Promise<SQLite.SQLiteDatabase> {
  const key = await getEncryptionKey();
  let db = await SQLite.openDatabaseAsync(DB_NAME);
  try {
    // PRAGMA key MUST precede any other statement (including WAL) on the connection.
    await db.execAsync(`PRAGMA key = "x'${key}'";`);
    // Force a read of the database header to validate the key.
    await db.execAsync('SELECT count(*) FROM sqlite_master;');
  } catch {
    console.warn('[db] SQLCipher key invalid — cache unrecoverable, resetting database');
    await db.closeAsync().catch(() => {});
    wipeEncryptedDb();
    await SecureStore.deleteItemAsync(ENCRYPTION_KEY_KEY);
    await SecureStore.deleteItemAsync(MIGRATED_FLAG_KEY);

    const freshKey = await getEncryptionKey(); // regenerates and stores a new key
    db = await SQLite.openDatabaseAsync(DB_NAME);
    await db.execAsync(`PRAGMA key = "x'${freshKey}'";`);
    // The fresh file is already encrypted; record it as migrated so the legacy
    // plaintext path never tries to re-open it as plaintext.
    await SecureStore.setItemAsync(MIGRATED_FLAG_KEY, 'true', SECURE_OPTS);
  }

  await db.execAsync('PRAGMA journal_mode = WAL;');
  return db;
}

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!_db) {
    await migratePlaintextIfNeeded();
    _db = await openEncrypted();
  }
  return _db;
}

// Add a column if it doesn't already exist (SQLite has no ADD COLUMN IF NOT EXISTS)
async function addColumnSafe(
  db: SQLite.SQLiteDatabase,
  sql: string,
): Promise<void> {
  try {
    await db.execAsync(sql);
  } catch {
    // Column already exists — ignore
  }
}

export async function runMigrations(): Promise<void> {
  const db = await getDb();

  // --- Create base tables ---
  await db.withTransactionAsync(async () => {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL,
        subject_name TEXT NOT NULL,
        subject_code TEXT NOT NULL,
        lecturer_name TEXT NOT NULL,
        room TEXT NOT NULL,
        day_of_week INTEGER NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        semester TEXT NOT NULL,
        is_exam INTEGER NOT NULL DEFAULT 0,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS grades (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL,
        subject_code TEXT NOT NULL,
        semester TEXT NOT NULL,
        cc_score REAL,
        exam_score REAL,
        final_score REAL,
        coefficient REAL NOT NULL,
        passed INTEGER NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS news_cache (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        category TEXT NOT NULL,
        published_at TEXT NOT NULL,
        bookmarked INTEGER NOT NULL DEFAULT 0,
        read INTEGER NOT NULL DEFAULT 0,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS student_profile (
        student_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        programme TEXT NOT NULL,
        faculty TEXT NOT NULL,
        year INTEGER NOT NULL,
        photo_url TEXT,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attendance (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL,
        subject_code TEXT NOT NULL,
        sessions_total INTEGER NOT NULL,
        sessions_present INTEGER NOT NULL,
        threshold REAL NOT NULL DEFAULT 0.85,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title_fr TEXT NOT NULL,
        body_fr TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS course_notes (
        id TEXT PRIMARY KEY,
        subject_code TEXT NOT NULL,
        day_of_week INTEGER NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS news_categories (
        id TEXT PRIMARY KEY,
        name_fr TEXT NOT NULL,
        name_ar TEXT NOT NULL DEFAULT '',
        slug TEXT NOT NULL,
        display_order INTEGER NOT NULL DEFAULT 0,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attendance_absences (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL,
        subject_code TEXT NOT NULL,
        session_date TEXT NOT NULL,
        status TEXT NOT NULL,
        subject_name TEXT NOT NULL DEFAULT '',
        subject_name_ar TEXT NOT NULL DEFAULT '',
        justification_status TEXT,
        justification_url TEXT,
        justification_note TEXT,
        hours_attended REAL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attendance_summary (
        student_id TEXT PRIMARY KEY,
        percentage REAL NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        present INTEGER NOT NULL DEFAULT 0,
        absent INTEGER NOT NULL DEFAULT 0,
        justified INTEGER NOT NULL DEFAULT 0,
        partial INTEGER NOT NULL DEFAULT 0,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS grades_summary (
        semester_id TEXT PRIMARY KEY,
        gpa REAL,
        mention TEXT,
        credits_earned INTEGER NOT NULL DEFAULT 0,
        credits_total INTEGER NOT NULL DEFAULT 0,
        cached_at TEXT NOT NULL
      );
    `);
  });

  // --- Additive migrations: new columns on existing tables ---

  // course_notes: server_id, upload_failed, student_id (server-backed notes and
  // their one-time upload; see services/courseNotesStore.ts). Existing rows come
  // out as "pending": not on the server yet, to be uploaded once.
  for (const sql of COURSE_NOTES_MIGRATIONS) await addColumnSafe(db, sql);

  // schedules: coefficient, subject_name_ar
  await addColumnSafe(db, 'ALTER TABLE schedules ADD COLUMN coefficient REAL NOT NULL DEFAULT 0');
  await addColumnSafe(db, "ALTER TABLE schedules ADD COLUMN subject_name_ar TEXT NOT NULL DEFAULT ''");

  // grades: subject_name, subject_name_ar
  await addColumnSafe(db, "ALTER TABLE grades ADD COLUMN subject_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE grades ADD COLUMN subject_name_ar TEXT NOT NULL DEFAULT ''");

  // grades: dual-publish markers (Pass C). Nullable timestamps — a non-null
  // value means that phase is published; null means still pending.
  await addColumnSafe(db, 'ALTER TABLE grades ADD COLUMN published_cc_at TEXT');
  await addColumnSafe(db, 'ALTER TABLE grades ADD COLUMN published_nf_at TEXT');

  // attendance: subject_name, subject_name_ar, sessions_remaining, percentage
  await addColumnSafe(db, "ALTER TABLE attendance ADD COLUMN subject_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE attendance ADD COLUMN subject_name_ar TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, 'ALTER TABLE attendance ADD COLUMN sessions_remaining INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE attendance ADD COLUMN percentage REAL NOT NULL DEFAULT 0');

  // Server-computed attendance verdict (backend 7c929ec). Nullable, no default:
  // NULL band = a row cached before band existed, rendered neutral until the
  // next sync. A band with NULL absences_left = the server's own null
  // (semester ended). The two cannot be confused. No local fallback, ever.
  await addColumnSafe(db, 'ALTER TABLE attendance ADD COLUMN band TEXT');
  await addColumnSafe(db, 'ALTER TABLE attendance ADD COLUMN absences_left INTEGER');
  await addColumnSafe(db, 'ALTER TABLE attendance_summary ADD COLUMN band TEXT');
  await addColumnSafe(db, 'ALTER TABLE attendance_summary ADD COLUMN absences_left INTEGER');
  // The server's threshold as a whole percent (75), for copy only.
  await addColumnSafe(db, 'ALTER TABLE attendance_summary ADD COLUMN threshold INTEGER');

  // Whether `percentage` is a real figure. The server sends a null percentage
  // when no hours could be counted, and both `percentage` columns are NOT NULL
  // (SQLite cannot relax that in place), so the null is carried here:
  //   1 = a figure, 0 = no figure (read back as null, never 0%),
  //   NULL = a row cached before this column existed: its percentage is read
  //   as before, until the next sync rewrites it.
  await addColumnSafe(db, 'ALTER TABLE attendance ADD COLUMN has_rate INTEGER');
  await addColumnSafe(db, 'ALTER TABLE attendance_summary ADD COLUMN has_rate INTEGER');

  // attendance_absences: the server's canSubmitJustification (1 / 0), so the
  // sheet can say "deadline passed" offline too. NULL = cached before this
  // column: unknown, the server decides on submit.
  await addColumnSafe(db, 'ALTER TABLE attendance_absences ADD COLUMN can_submit INTEGER');

  // news_cache: read_time_minutes, is_urgent, image_url, title_ar
  await addColumnSafe(db, 'ALTER TABLE news_cache ADD COLUMN read_time_minutes INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE news_cache ADD COLUMN is_urgent INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE news_cache ADD COLUMN image_url TEXT');
  await addColumnSafe(db, "ALTER TABLE news_cache ADD COLUMN title_ar TEXT NOT NULL DEFAULT ''");

  // news_cache: article-detail fields (body is bilingual; author from detail).
  // Populated when an article is opened in the reader — the news list summaries
  // carry no body, so these stay '' until the full article is fetched once.
  await addColumnSafe(db, "ALTER TABLE news_cache ADD COLUMN body_ar TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE news_cache ADD COLUMN author TEXT NOT NULL DEFAULT ''");

  // student_profile: extended fields
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN first_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN last_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN programme_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN programme_name_ar TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN programme_code TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN faculty_name TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE student_profile ADD COLUMN faculty_name_ar TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN level TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN semester INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN status TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN gpa REAL');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN mention TEXT');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN attendance_percentage REAL');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN credits_earned INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN credits_total INTEGER NOT NULL DEFAULT 0');

  // student_profile: extended contact + programme fields
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN email TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN faculty_code TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN faculty_email TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN faculty_phone TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN faculty_address TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN faculty_hours TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN programme_level TEXT NOT NULL DEFAULT \'\'');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN programme_duration_semesters INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN programme_total_credits INTEGER NOT NULL DEFAULT 0');
  await addColumnSafe(db, 'ALTER TABLE student_profile ADD COLUMN current_semester INTEGER NOT NULL DEFAULT 0');

  // notifications: title_ar, body_ar
  await addColumnSafe(db, "ALTER TABLE notifications ADD COLUMN title_ar TEXT NOT NULL DEFAULT ''");
  await addColumnSafe(db, "ALTER TABLE notifications ADD COLUMN body_ar TEXT NOT NULL DEFAULT ''");

  // saved_articles: a NEW table (no existing CREATE TABLE is edited) for the
  // student's saved news articles, server-backed, with the one-time upload of
  // the saves made on the phone before (services/savedArticlesStore.ts).
  await db.execAsync(SAVED_ARTICLES_TABLE);

  // card_codes: a NEW table (no existing CREATE TABLE is edited) holding the
  // student card's next day of signed minute codes, so the card works offline
  // (services/studentCard.ts). One row per student; never part of "clear cache"
  // (it is re-fetched, not cache) but deleted on logout.
  await db.execAsync(CARD_CODES_TABLE);

  // Versioned steps that must run exactly once, tracked in schema_version.
  // v1: copy the legacy saves (news_cache.bookmarked = 1) into saved_articles
  // as pending. Once only: from here on bookmarked is derived from
  // saved_articles, and copying it again would turn server copies into
  // pending saves.
  const version = await schemaVersion(db);
  if (version < SAVED_ARTICLES_SCHEMA_VERSION) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(SEED_LEGACY_SAVES);
      await db.runAsync('INSERT INTO schema_version (version) VALUES (?)', [
        SAVED_ARTICLES_SCHEMA_VERSION,
      ]);
    });
  }
}

/** The highest version recorded in schema_version, 0 when none is. */
async function schemaVersion(db: SQLite.SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ v: number | null }>(
    'SELECT MAX(version) AS v FROM schema_version',
  );
  return row?.v ?? 0;
}

// --- Read helpers ---

export async function getScheduleForDay(dayOfWeek: number): Promise<Schedule[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM schedules WHERE day_of_week = ? ORDER BY start_time ASC',
    [dayOfWeek],
  );
  return rows.map(rowToSchedule);
}

export async function getFullSemesterSchedule(): Promise<Schedule[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM schedules ORDER BY day_of_week ASC, start_time ASC',
  );
  return rows.map(rowToSchedule);
}

export async function getGradesForSemester(semester: string): Promise<Grade[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM grades WHERE semester = ?',
    [semester],
  );
  return rows.map(rowToGrade);
}

export async function getAllCachedGrades(): Promise<Grade[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM grades ORDER BY semester ASC',
  );
  return rows.map(rowToGrade);
}

/**
 * Semester-level GPA/mention/credits for the grades hero card. When no semester
 * id is given (the "current semester" view), returns the most-recently-synced
 * summary — which is the current semester, since it is fetched on each open.
 */
export async function getGradesSummary(semesterId?: string): Promise<GradesSummary | null> {
  const db = await getDb();
  const row = semesterId
    ? await db.getFirstAsync<Record<string, SQLite.SQLiteBindValue>>(
        'SELECT * FROM grades_summary WHERE semester_id = ?',
        [semesterId],
      )
    : await db.getFirstAsync<Record<string, SQLite.SQLiteBindValue>>(
        'SELECT * FROM grades_summary ORDER BY cached_at DESC LIMIT 1',
      );
  return row ? rowToGradesSummary(row) : null;
}

export async function getCachedNews(limit: number, category?: string): Promise<NewsItem[]> {
  const db = await getDb();
  const rows = category
    ? await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
        'SELECT * FROM news_cache WHERE LOWER(category) = LOWER(?) ORDER BY published_at DESC LIMIT ?',
        [category, limit],
      )
    : await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
        'SELECT * FROM news_cache ORDER BY published_at DESC LIMIT ?',
        [limit],
      );
  return rows.map(rowToNews);
}

export async function getCachedNewsCategories(): Promise<NewsCategory[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM news_categories ORDER BY display_order ASC',
  );
  return rows.map(rowToNewsCategory);
}

export async function getCachedArticle(id: string): Promise<NewsItem | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM news_cache WHERE id = ?',
    [id],
  );
  return row ? rowToNews(row) : null;
}

export async function getSavedArticles(limit: number): Promise<NewsItem[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM news_cache WHERE bookmarked = 1 ORDER BY published_at DESC LIMIT ?',
    [limit],
  );
  return rows.map(rowToNews);
}

// Saving an article is no longer a local write: it goes through the server
// (services/savedArticles.ts), and news_cache.bookmarked is a display flag
// derived from the saved_articles table (refreshBookmarkFlags).

export async function getStudentProfile(): Promise<StudentProfileCache | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM student_profile LIMIT 1',
  );
  return row ? rowToProfile(row) : null;
}

export async function getAttendance(): Promise<Attendance[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM attendance',
  );
  return rows.map(rowToAttendance);
}

export async function getCachedAbsences(): Promise<AbsenceRecord[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM attendance_absences ORDER BY session_date DESC',
  );
  return rows.map(rowToAbsence);
}

export async function getCachedAttendanceSummary(): Promise<AttendanceSummary | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM attendance_summary LIMIT 1',
  );
  return row ? rowToAttendanceSummary(row) : null;
}

export async function getCachedNotifications(): Promise<CachedNotification[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Record<string, SQLite.SQLiteBindValue>>(
    'SELECT * FROM notifications ORDER BY created_at DESC',
  );
  return rows.map(rowToNotification);
}

// --- Course notes ---
// The server is the source of truth; course_notes holds the local copy plus
// notes not on the server yet. Not part of CACHE_TABLES, so clearAllCache never
// touches it; logout wipes only the server copies (services/auth.ts). All the
// SQL lives in services/courseNotesStore.ts, which is unit-tested in Node.

/** The encrypted connection, for services/courseNotesStore.ts. */
export async function getCourseNotesDb(): Promise<SqlDb> {
  return getDb();
}

/** The same connection, for services/savedArticlesStore.ts. */
export async function getSavedArticlesDb(): Promise<SqlDb> {
  return getDb();
}

// --- Write helpers ---

export async function upsertSchedules(items: Schedule[]): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM schedules');
    for (const item of items) {
      await db.runAsync(
        `INSERT INTO schedules
          (id, student_id, subject_name, subject_name_ar, subject_code, lecturer_name, room,
           day_of_week, start_time, end_time, semester, is_exam, coefficient, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id,
          item.studentId,
          item.subjectName,
          item.subjectNameAr ?? '',
          item.subjectCode,
          item.lecturerName,
          item.room,
          item.dayOfWeek,
          item.startTime,
          item.endTime,
          item.semester,
          item.isExam ? 1 : 0,
          item.coefficient,
          item.cachedAt,
        ],
      );
    }
  });
}

export async function upsertGrades(items: Grade[]): Promise<void> {
  if (items.length === 0) return;
  const { studentId, semester } = items[0];
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM grades WHERE student_id = ? AND semester = ?', [studentId, semester]);
    for (const item of items) {
      await db.runAsync(
        `INSERT INTO grades
          (id, student_id, subject_code, subject_name, subject_name_ar, semester, cc_score,
           exam_score, final_score, coefficient, passed, published_cc_at, published_nf_at, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id,
          item.studentId,
          item.subjectCode,
          item.subjectName,
          item.subjectNameAr ?? '',
          item.semester,
          // null scores bind as SQL NULL — never coerced to 0.
          item.ccScore,
          item.examScore,
          item.finalScore,
          item.coefficient,
          item.passed ? 1 : 0,
          // Presence encodes the publication flag; we only hold booleans, so
          // stamp the sync time when published and leave NULL when pending.
          item.ccPublished ? item.cachedAt : null,
          item.nfPublished ? item.cachedAt : null,
          item.cachedAt,
        ],
      );
    }
  });
}

export async function upsertGradesSummary(summary: GradesSummary): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO grades_summary
      (semester_id, gpa, mention, credits_earned, credits_total, cached_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(semester_id) DO UPDATE SET
       gpa           = excluded.gpa,
       mention       = excluded.mention,
       credits_earned = excluded.credits_earned,
       credits_total  = excluded.credits_total,
       cached_at     = excluded.cached_at`,
    [
      summary.semesterId,
      summary.gpa,
      summary.mention,
      summary.creditsEarned,
      summary.creditsTotal,
      summary.cachedAt,
    ],
  );
}

export async function upsertNews(items: NewsItem[]): Promise<void> {
  if (items.length === 0) return;
  const db = await getDb();
  const freshIds = items.map((n) => n.id);
  const placeholders = freshIds.map(() => '?').join(',');
  await db.withTransactionAsync(async () => {
    // `AND bookmarked = 0` — the home screen syncs only 5 articles while the
    // news screen caches 20, so an unqualified prune would delete articles the
    // user has saved. Bookmarked rows are never pruned by a list sync.
    await db.runAsync(
      `DELETE FROM news_cache WHERE id NOT IN (${placeholders}) AND bookmarked = 0`,
      freshIds,
    );
    for (const item of items) {
      await db.runAsync(
        `INSERT INTO news_cache
          (id, title, title_ar, body, category, published_at, read_time_minutes, is_urgent,
           image_url, bookmarked, read, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title             = excluded.title,
           title_ar          = excluded.title_ar,
           category          = excluded.category,
           published_at      = excluded.published_at,
           read_time_minutes = excluded.read_time_minutes,
           is_urgent         = excluded.is_urgent,
           image_url         = excluded.image_url,
           cached_at         = excluded.cached_at,
           -- bookmarked and read intentionally NOT updated → preserved
           -- body: only update if incoming value is non-empty
           body = CASE WHEN excluded.body != '' THEN excluded.body ELSE news_cache.body END`,
        [
          item.id,
          item.title,
          item.titleAr ?? '',
          item.body,
          item.category,
          item.publishedAt,
          item.readTimeMinutes,
          item.isUrgent ? 1 : 0,
          item.imageUrl,
          item.bookmarked ? 1 : 0,
          item.read ? 1 : 0,
          item.cachedAt,
        ],
      );
    }
  });
}

/**
 * Caches a single article's full detail (bilingual body + author) without
 * touching the rest of the news cache. Unlike upsertNews it does NOT prune
 * other rows, and it preserves the local bookmarked/read state. Non-empty
 * body/body_ar/author overwrite; empty incoming values leave the stored value
 * intact (so a later list sync can't wipe a fetched body).
 */
export async function upsertArticle(item: NewsItem): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO news_cache
      (id, title, title_ar, body, body_ar, author, category, published_at,
       read_time_minutes, is_urgent, image_url, bookmarked, read, cached_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title             = excluded.title,
       title_ar          = excluded.title_ar,
       category          = excluded.category,
       published_at      = excluded.published_at,
       read_time_minutes = excluded.read_time_minutes,
       is_urgent         = excluded.is_urgent,
       image_url         = excluded.image_url,
       cached_at         = excluded.cached_at,
       -- bookmarked and read intentionally NOT updated → preserved
       body    = CASE WHEN excluded.body    != '' THEN excluded.body    ELSE news_cache.body    END,
       body_ar = CASE WHEN excluded.body_ar != '' THEN excluded.body_ar ELSE news_cache.body_ar END,
       author  = CASE WHEN excluded.author  != '' THEN excluded.author  ELSE news_cache.author  END`,
    [
      item.id,
      item.title,
      item.titleAr ?? '',
      item.body,
      item.bodyAr ?? '',
      item.author ?? '',
      item.category,
      item.publishedAt,
      item.readTimeMinutes,
      item.isUrgent ? 1 : 0,
      item.imageUrl,
      item.bookmarked ? 1 : 0,
      item.read ? 1 : 0,
      item.cachedAt,
    ],
  );
}

// Replaces the whole cached category list (mirrors the API's full-snapshot
// semantics — GET /news/categories always returns the complete ordered set).
export async function upsertNewsCategories(items: NewsCategory[]): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM news_categories');
    for (const c of items) {
      await db.runAsync(
        `INSERT INTO news_categories (id, name_fr, name_ar, slug, display_order, cached_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [c.id, c.nameFr, c.nameAr ?? '', c.slug, c.displayOrder, now],
      );
    }
  });
}

export async function upsertProfile(profile: StudentProfileCache): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO student_profile
      (student_id, first_name, last_name, name, email, programme, programme_name,
       programme_name_ar, faculty, faculty_name, faculty_name_ar, faculty_code,
       faculty_email, faculty_phone, faculty_address, faculty_hours, programme_level,
       programme_duration_semesters, programme_total_credits, current_semester, level,
       year, semester, status, photo_url, gpa, mention, attendance_percentage,
       credits_earned, credits_total, cached_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      profile.studentId,
      profile.firstName,
      profile.lastName,
      profile.name,
      profile.email,
      profile.programme,
      profile.programmeName,
      profile.programmeNameAr ?? '',
      profile.faculty,
      profile.facultyName,
      profile.facultyNameAr ?? '',
      profile.facultyCode,
      profile.facultyEmail,
      profile.facultyPhone,
      profile.facultyAddress,
      profile.facultyHours,
      profile.programmeLevel,
      profile.programmeDurationSemesters,
      profile.programmeTotalCredits,
      profile.currentSemester,
      profile.level,
      profile.year,
      profile.semester,
      profile.status,
      profile.photoUrl,
      profile.gpa,
      profile.mention,
      profile.attendancePercentage,
      profile.creditsEarned,
      profile.creditsTotal,
      profile.cachedAt,
    ],
  );
}

export async function upsertAttendance(items: Attendance[]): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM attendance');
    for (const item of items) {
      await db.runAsync(
        `INSERT INTO attendance
          (id, student_id, subject_code, subject_name, subject_name_ar, sessions_total,
           sessions_present, sessions_remaining, percentage, has_rate, threshold, band,
           absences_left, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id,
          item.studentId,
          item.subjectCode,
          item.subjectName,
          item.subjectNameAr ?? '',
          item.sessionsTotal,
          item.sessionsPresent,
          item.sessionsRemaining,
          // NOT NULL column: 0 stands in, and has_rate = 0 says it is not a figure.
          item.percentage ?? 0,
          item.percentage === null ? 0 : 1,
          item.threshold,
          item.band,
          item.absencesLeft,
          item.cachedAt,
        ],
      );
    }
  });
}

// Replaces the whole cached absence list for the student (mirrors the API's
// full-snapshot semantics — the response always returns the complete set).
export async function upsertAbsences(
  studentId: string,
  items: AbsenceRecord[],
): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM attendance_absences WHERE student_id = ?', [studentId]);
    for (const a of items) {
      await db.runAsync(
        `INSERT OR REPLACE INTO attendance_absences
          (id, student_id, subject_code, session_date, status, subject_name, subject_name_ar,
           justification_status, justification_url, justification_note, hours_attended, can_submit,
           cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          a.id,
          studentId,
          a.subjectCode ?? '',
          a.date,
          a.status,
          a.subjectName,
          a.subjectNameAr,
          a.justificationStatus,
          a.justificationUrl,
          a.justificationNote ?? null,
          a.hoursAttended ?? null,
          a.canSubmitJustification == null ? null : a.canSubmitJustification ? 1 : 0,
          now,
        ],
      );
    }
  });
}

export async function upsertAttendanceSummary(summary: AttendanceSummary): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO attendance_summary
      (student_id, percentage, has_rate, total, present, absent, justified, partial, band,
       absences_left, threshold, cached_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(student_id) DO UPDATE SET
       percentage = excluded.percentage,
       has_rate   = excluded.has_rate,
       total      = excluded.total,
       present    = excluded.present,
       absent     = excluded.absent,
       justified  = excluded.justified,
       partial    = excluded.partial,
       band          = excluded.band,
       absences_left = excluded.absences_left,
       threshold     = excluded.threshold,
       cached_at  = excluded.cached_at`,
    [
      summary.studentId,
      summary.percentage ?? 0,
      summary.percentage === null ? 0 : 1,
      summary.total,
      summary.present,
      summary.absent,
      summary.justified,
      summary.partial,
      summary.band,
      summary.absencesLeft,
      summary.threshold,
      summary.cachedAt,
    ],
  );
}

export async function markNotificationReadLocal(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE notifications SET is_read = 1 WHERE id = ?', [id]);
}

export async function upsertNotifications(items: CachedNotification[]): Promise<void> {
  if (items.length === 0) return;
  const db = await getDb();
  const freshIds = items.map((n) => n.id);
  const placeholders = freshIds.map(() => '?').join(',');
  await db.withTransactionAsync(async () => {
    await db.runAsync(`DELETE FROM notifications WHERE id NOT IN (${placeholders})`, freshIds);
    for (const item of items) {
      await db.runAsync(
        `INSERT INTO notifications
          (id, type, title_fr, title_ar, body_fr, body_ar, is_read, created_at, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           type       = excluded.type,
           title_fr   = excluded.title_fr,
           title_ar   = excluded.title_ar,
           body_fr    = excluded.body_fr,
           body_ar    = excluded.body_ar,
           created_at = excluded.created_at,
           cached_at  = excluded.cached_at
           -- is_read intentionally NOT updated → preserves local read state`,
        [
          item.id,
          item.type,
          item.titleFr,
          item.titleAr ?? '',
          item.bodyFr,
          item.bodyAr ?? '',
          item.isRead ? 1 : 0,
          item.createdAt,
          item.cachedAt,
        ],
      );
    }
  });
}

// --- Cache management ---

export interface CacheStat {
  key: string;
  table: string;
  rows: number;
  estimatedBytes: number;
}

const CACHE_TABLES: Array<{ key: string; table: string; avgRowBytes: number }> = [
  { key: 'profile', table: 'student_profile', avgRowBytes: 400 },
  { key: 'schedule', table: 'schedules', avgRowBytes: 200 },
  { key: 'grades', table: 'grades', avgRowBytes: 200 },
  { key: 'news', table: 'news_cache', avgRowBytes: 500 },
  { key: 'notifications', table: 'notifications', avgRowBytes: 200 },
  { key: 'attendance', table: 'attendance', avgRowBytes: 200 },
];

export async function getCacheStats(): Promise<CacheStat[]> {
  const db = await getDb();
  const stats: CacheStat[] = [];
  for (const { key, table, avgRowBytes } of CACHE_TABLES) {
    const row = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count FROM ${table}`,
    );
    const rows = row?.count ?? 0;
    stats.push({ key, table, rows, estimatedBytes: rows * avgRowBytes });
  }
  // Bookmarks (subset of news_cache)
  const bookmarkRow = await db.getFirstAsync<{ count: number }>(
    'SELECT COUNT(*) as count FROM news_cache WHERE bookmarked = 1',
  );
  stats.push({
    key: 'bookmarks',
    table: 'news_cache',
    rows: bookmarkRow?.count ?? 0,
    estimatedBytes: (bookmarkRow?.count ?? 0) * 500,
  });
  return stats;
}

/**
 * Most recent sync time across the profile cache, as epoch milliseconds.
 * `cached_at` is stored as an ISO-8601 string, which sorts lexicographically,
 * so MAX() yields the latest timestamp. Returns null when nothing is cached.
 */
export async function getLastSyncTime(): Promise<number | null> {
  const db = await getDb();
  const result = await db.getFirstAsync<{ latest: string | null }>(
    'SELECT MAX(cached_at) as latest FROM student_profile',
  );
  return result?.latest ? new Date(result.latest).getTime() : null;
}

// Companion tables not surfaced in the Storage stats list but cleared alongside
// their parent cache so "clear cache" leaves nothing stale behind.
const ATTENDANCE_COMPANION_TABLES = ['attendance_absences', 'attendance_summary'];
const GRADES_COMPANION_TABLES = ['grades_summary'];

export async function clearAllCache(): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const { table } of CACHE_TABLES) {
      await db.execAsync(`DELETE FROM ${table}`);
    }
    for (const table of [...ATTENDANCE_COMPANION_TABLES, ...GRADES_COMPANION_TABLES]) {
      await db.execAsync(`DELETE FROM ${table}`);
    }
  });
}

export async function clearTableCache(table: string): Promise<void> {
  const allowedTables = CACHE_TABLES.map((t) => t.table);
  if (!allowedTables.includes(table)) return;
  const db = await getDb();
  const companions =
    table === 'attendance'
      ? ATTENDANCE_COMPANION_TABLES
      : table === 'grades'
      ? GRADES_COMPANION_TABLES
      : [];
  await db.withTransactionAsync(async () => {
    await db.execAsync(`DELETE FROM ${table}`);
    for (const companion of companions) {
      await db.execAsync(`DELETE FROM ${companion}`);
    }
  });
}

// --- Row mappers ---

function rowToSchedule(row: Record<string, SQLite.SQLiteBindValue>): Schedule {
  return {
    id: row.id as string,
    studentId: row.student_id as string,
    subjectName: row.subject_name as string,
    subjectNameAr: (row.subject_name_ar as string | null) ?? '',
    subjectCode: row.subject_code as string,
    lecturerName: row.lecturer_name as string,
    room: row.room as string,
    dayOfWeek: row.day_of_week as number,
    startTime: row.start_time as string,
    endTime: row.end_time as string,
    semester: row.semester as string,
    isExam: (row.is_exam as number) === 1,
    coefficient: (row.coefficient as number | null) ?? 0,
    cachedAt: row.cached_at as string,
  };
}

function rowToGrade(row: Record<string, SQLite.SQLiteBindValue>): Grade {
  return {
    id: row.id as string,
    studentId: row.student_id as string,
    subjectCode: row.subject_code as string,
    subjectName: (row.subject_name as string | null) ?? '',
    subjectNameAr: (row.subject_name_ar as string | null) ?? '',
    semester: row.semester as string,
    ccScore: row.cc_score as number | null,
    examScore: row.exam_score as number | null,
    finalScore: row.final_score as number | null,
    coefficient: row.coefficient as number,
    passed: (row.passed as number) === 1,
    ccPublished: (row.published_cc_at as string | null) != null,
    nfPublished: (row.published_nf_at as string | null) != null,
    cachedAt: row.cached_at as string,
  };
}

function rowToGradesSummary(row: Record<string, SQLite.SQLiteBindValue>): GradesSummary {
  return {
    semesterId: row.semester_id as string,
    gpa: row.gpa as number | null,
    mention: row.mention as string | null,
    creditsEarned: (row.credits_earned as number | null) ?? 0,
    creditsTotal: (row.credits_total as number | null) ?? 0,
    cachedAt: row.cached_at as string,
  };
}

function rowToAbsence(row: Record<string, SQLite.SQLiteBindValue>): AbsenceRecord {
  return {
    id: row.id as string,
    date: row.session_date as string,
    status: row.status as AbsenceRecord['status'],
    subjectCode: (row.subject_code as string | null) ?? '',
    subjectName: (row.subject_name as string | null) ?? '',
    subjectNameAr: (row.subject_name_ar as string | null) ?? '',
    justificationUrl: (row.justification_url as string | null) ?? null,
    justificationStatus: (row.justification_status as AbsenceRecord['justificationStatus']) ?? null,
    justificationNote: (row.justification_note as string | null) ?? null,
    hoursAttended: (row.hours_attended as number | null) ?? null,
    canSubmitJustification: row.can_submit == null ? null : row.can_submit === 1,
  };
}

// A stored band is trusted only if it is one of the three the server sends;
// anything else (NULL from a pre-band row) reads as null → neutral display.
function toBand(v: SQLite.SQLiteBindValue): AttendanceBand | null {
  return v === 'ok' || v === 'near' || v === 'below' ? v : null;
}

/** `percentage`, or null when has_rate says the row holds no figure (see the
 *  has_rate migration). A pre-migration row (has_rate NULL) reads as before. */
function readRate(row: Record<string, SQLite.SQLiteBindValue>): number | null {
  if (row.has_rate === 0) return null;
  return (row.percentage as number | null) ?? 0;
}

function rowToAttendanceSummary(row: Record<string, SQLite.SQLiteBindValue>): AttendanceSummary {
  return {
    studentId: row.student_id as string,
    percentage: readRate(row),
    total: (row.total as number | null) ?? 0,
    present: (row.present as number | null) ?? 0,
    absent: (row.absent as number | null) ?? 0,
    justified: (row.justified as number | null) ?? 0,
    partial: (row.partial as number | null) ?? 0,
    band: toBand(row.band),
    absencesLeft: (row.absences_left as number | null) ?? null,
    threshold: (row.threshold as number | null) ?? null,
    cachedAt: row.cached_at as string,
  };
}

function rowToNews(row: Record<string, SQLite.SQLiteBindValue>): NewsItem {
  return {
    id: row.id as string,
    title: row.title as string,
    titleAr: (row.title_ar as string | null) ?? '',
    body: row.body as string,
    bodyAr: (row.body_ar as string | null) ?? '',
    author: (row.author as string | null) ?? '',
    category: row.category as string,
    publishedAt: row.published_at as string,
    readTimeMinutes: (row.read_time_minutes as number | null) ?? 0,
    isUrgent: (row.is_urgent as number | null) === 1,
    imageUrl: (row.image_url as string | null) ?? null,
    bookmarked: (row.bookmarked as number) === 1,
    read: (row.read as number) === 1,
    cachedAt: row.cached_at as string,
  };
}

function rowToNewsCategory(row: Record<string, SQLite.SQLiteBindValue>): NewsCategory {
  return {
    id: row.id as string,
    nameFr: row.name_fr as string,
    nameAr: (row.name_ar as string | null) ?? '',
    slug: row.slug as string,
    displayOrder: (row.display_order as number | null) ?? 0,
  };
}

function rowToProfile(row: Record<string, SQLite.SQLiteBindValue>): StudentProfileCache {
  return {
    studentId: row.student_id as string,
    firstName: (row.first_name as string | null) ?? '',
    lastName: (row.last_name as string | null) ?? '',
    name: row.name as string,
    email: (row.email as string | null) ?? '',
    programme: row.programme as string,
    programmeName: (row.programme_name as string | null) ?? '',
    programmeNameAr: (row.programme_name_ar as string | null) ?? '',
    faculty: row.faculty as string,
    facultyName: (row.faculty_name as string | null) ?? '',
    facultyNameAr: (row.faculty_name_ar as string | null) ?? '',
    facultyCode: (row.faculty_code as string | null) ?? '',
    facultyEmail: (row.faculty_email as string | null) ?? '',
    facultyPhone: (row.faculty_phone as string | null) ?? '',
    facultyAddress: (row.faculty_address as string | null) ?? '',
    facultyHours: (row.faculty_hours as string | null) ?? '',
    programmeLevel: (row.programme_level as string | null) ?? '',
    programmeDurationSemesters: (row.programme_duration_semesters as number | null) ?? 0,
    programmeTotalCredits: (row.programme_total_credits as number | null) ?? 0,
    currentSemester: (row.current_semester as number | null) ?? 0,
    level: (row.level as string | null) ?? '',
    year: row.year as number,
    semester: (row.semester as number | null) ?? 0,
    status: (row.status as string | null) ?? '',
    photoUrl: row.photo_url as string | null,
    gpa: row.gpa as number | null,
    mention: row.mention as string | null,
    attendancePercentage: row.attendance_percentage as number | null,
    creditsEarned: (row.credits_earned as number | null) ?? 0,
    creditsTotal: (row.credits_total as number | null) ?? 0,
    cachedAt: row.cached_at as string,
  };
}

function rowToAttendance(row: Record<string, SQLite.SQLiteBindValue>): Attendance {
  return {
    id: row.id as string,
    studentId: row.student_id as string,
    subjectCode: row.subject_code as string,
    subjectName: (row.subject_name as string | null) ?? '',
    subjectNameAr: (row.subject_name_ar as string | null) ?? '',
    sessionsTotal: row.sessions_total as number,
    sessionsPresent: row.sessions_present as number,
    sessionsRemaining: (row.sessions_remaining as number | null) ?? 0,
    percentage: readRate(row),
    threshold: row.threshold as number,
    band: toBand(row.band),
    absencesLeft: (row.absences_left as number | null) ?? null,
    cachedAt: row.cached_at as string,
  };
}

function rowToNotification(row: Record<string, SQLite.SQLiteBindValue>): CachedNotification {
  return {
    id: row.id as string,
    type: row.type as string,
    titleFr: row.title_fr as string,
    titleAr: (row.title_ar as string | null) ?? '',
    bodyFr: row.body_fr as string,
    bodyAr: (row.body_ar as string | null) ?? '',
    isRead: (row.is_read as number) === 1,
    createdAt: row.created_at as string,
    cachedAt: row.cached_at as string,
  };
}

// --- Student card codes (services/studentCard.ts) ---

const CARD_CODES_TABLE = `CREATE TABLE IF NOT EXISTS card_codes (
  student_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  first_minute INTEGER NOT NULL,
  macs TEXT NOT NULL,
  clock_offset_ms INTEGER NOT NULL,
  fetched_at TEXT NOT NULL
);`;

export interface CardCodesRow {
  prefix: string;
  firstMinute: number;
  macs: string[];
  clockOffsetMs: number;
}

export async function saveCardCodes(studentId: string, row: CardCodesRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO card_codes (student_id, prefix, first_minute, macs, clock_offset_ms, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [studentId, row.prefix, row.firstMinute, row.macs.join(','), Math.round(row.clockOffsetMs), new Date().toISOString()],
  );
}

export async function getCardCodes(studentId: string): Promise<CardCodesRow | null> {
  const db = await getDb();
  const r = await db.getFirstAsync<{ prefix: string; first_minute: number; macs: string; clock_offset_ms: number }>(
    'SELECT prefix, first_minute, macs, clock_offset_ms FROM card_codes WHERE student_id = ?',
    [studentId],
  );
  if (!r) return null;
  return { prefix: r.prefix, firstMinute: r.first_minute, macs: r.macs.split(','), clockOffsetMs: r.clock_offset_ms };
}

export async function deleteAllCardCodes(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM card_codes');
}
