import { isAxiosError } from 'axios';
import * as SecureStore from 'expo-secure-store';
import { useNetworkStore } from '@/stores/networkStore';
import { clearSessionStudent, loadSessionStudent } from './sessionStudent';
import * as Notifications from 'expo-notifications';
import { useAuthStore, REFRESH_KEY, StudentProfile } from '@/stores/authStore';
import api, { SECURE_OPTS, refreshTokens, sessionRefused } from './api';
import { clearAllCache } from './db';
import { clearCourseNotesOnLogout } from './courseNotesSync';
import { clearSavedArticlesOnLogout } from './savedArticles';
import { BIOMETRIC_ENABLED_KEY, BIOMETRIC_ASKED_KEY } from '@/services/biometric';
import { clearCardCodes } from '@/services/studentCard';

// Identity shown on the login screen ("Bon retour, Ahmed") before re-auth.
const LAST_STUDENT_NAME_KEY = 'lastStudentName';
const LAST_STUDENT_ID_KEY = 'lastStudentId';

export type LoginResponse = {
  accessToken: string;
  refreshToken: string;
  student: StudentProfile;
};

export async function login(studentId: string, password: string): Promise<LoginResponse> {
  const { data } = await api.post<LoginResponse>('/auth/login', { studentId, password });

  useAuthStore.getState().setTokens(data.accessToken);
  await SecureStore.setItemAsync(REFRESH_KEY, data.refreshToken, SECURE_OPTS);
  useAuthStore.getState().setStudent(data.student);

  await SecureStore.setItemAsync(
    LAST_STUDENT_NAME_KEY,
    `${data.student.firstName} ${data.student.lastName}`,
  );
  await SecureStore.setItemAsync(LAST_STUDENT_ID_KEY, data.student.studentIdDisplay);

  return data;
}

export async function logout(): Promise<void> {
  // Revocation runs unconditionally. It used to sit behind `if (!bioEnabled)`,
  // which made logout a client-only gesture for biometric users: the refresh
  // token stayed valid server-side for its full 30-day TTL.
  const refreshToken = await SecureStore.getItemAsync(REFRESH_KEY);
  if (refreshToken) {
    try {
      await api.post('/auth/logout', { refreshToken });
    } catch (err) {
      // If the access token had expired, the 401 interceptor refreshed it —
      // revoking this refresh token and storing a new one — then replayed the
      // request with the now-dead token in the body, which 404s. Re-read and
      // retry with whatever is actually current.
      const current = await SecureStore.getItemAsync(REFRESH_KEY);
      if (current && current !== refreshToken) {
        try {
          await api.post('/auth/logout', { refreshToken: current });
        } catch (retryErr) {
          warnRevokeFailed(retryErr);
        }
      } else {
        warnRevokeFailed(err);
      }
    }
  }

  // Unregister this device's push token while the session is still valid — the
  // call needs the access token, and it must happen before the cache is cleared.
  // Without it a signed-out phone keeps receiving that student's grade and
  // attendance pushes for the life of the token.
  try {
    const pushToken = (await Notifications.getExpoPushTokenAsync()).data;
    await api.delete('/student/push-token', { data: { token: pushToken } });
  } catch {
    // Non-critical: no token issued, no network, or already removed.
  }

  await SecureStore.deleteItemAsync(REFRESH_KEY);
  // The stored card codes (a day of signed minute codes) go with the session.
  await clearCardCodes();
  // Clear the biometric opt-in too — otherwise the login screen offers
  // fingerprint sign-in for an account that has been logged out.
  await SecureStore.deleteItemAsync(BIOMETRIC_ENABLED_KEY);
  await SecureStore.deleteItemAsync(BIOMETRIC_ASKED_KEY);

  await clearAllCache();
  // Course notes are not cache, so clearAllCache leaves them. Wipe the copies of
  // this student's server notes; keep the notes that exist only on this phone
  // (not uploaded yet, or refused by the server) so none is ever lost.
  try {
    await clearCourseNotesOnLogout();
  } catch {
    // A local database error must not block logout. Not logged: it could quote a note.
  }
  // Saved news articles live in their own table, which clearAllCache does not
  // touch. Wipe this student's copies of the server's saves; keep the saves made
  // on this phone that are not on the server yet, until a later upload succeeds.
  try {
    await clearSavedArticlesOnLogout();
  } catch {
    // A local database error must not block logout.
  }

  // The device's copy of the profile (offline cold starts) and any pending
  // offline resume go with the session.
  stopResumeWatch?.();
  await clearSessionStudent();

  // Drop the remembered identity so the next login screen is anonymous.
  await SecureStore.deleteItemAsync(LAST_STUDENT_NAME_KEY);
  await SecureStore.deleteItemAsync(LAST_STUDENT_ID_KEY);

  useAuthStore.getState().logout();
}

// Logs the failure without the axios error object, whose `config.data` carries
// the refresh token — that must never reach a log sink (CLAUDE.md: no PII/secrets
// in logs).
function warnRevokeFailed(err: unknown): void {
  const status = isAxiosError(err) ? err.response?.status : undefined;
  console.warn(`[auth] logout revoke failed${status ? ` (${status})` : ''}`);
}

/**
 * How a cold start ended:
 *   resumed    — the server answered: fresh tokens and profile.
 *   offline    — no usable answer (no network, timeout, server error), but a
 *                refresh token is held: signed in on the device's copy of the
 *                profile and cached data; finished later (resumeWhenOnline).
 *   signed_out — no refresh token, or the server refused it (401/403).
 */
export type RestoreResult = 'resumed' | 'offline' | 'signed_out';

/** One attempt: refresh if there is no access token yet, then the profile. */
async function resumeSession(): Promise<RestoreResult> {
  try {
    // The shared single-flight refresh (services/api.ts): a screen's 401 at
    // the same moment joins this call instead of sending the same token again.
    if (!useAuthStore.getState().accessToken) await refreshTokens();

    const { data: student } = await api.get<StudentProfile>('/student/me');
    useAuthStore.getState().setStudent(student);
    return 'resumed';
  } catch (err) {
    return sessionRefused(err) ? 'signed_out' : 'offline';
  }
}

async function endRefusedSession(): Promise<void> {
  await SecureStore.deleteItemAsync(REFRESH_KEY);
  await clearSessionStudent();
}

/**
 * Restores the session at cold start (splash) or after a biometric unlock.
 *
 * It used to return false on any failure, so a phone opened without a
 * connection landed on the login screen — where signing in needs the
 * connection too — instead of the cached schedule, grades and card the app is
 * built to show offline.
 */
export async function restoreSession(): Promise<RestoreResult> {
  const refreshToken = await SecureStore.getItemAsync(REFRESH_KEY);
  if (!refreshToken) return 'signed_out';

  const result = await resumeSession();
  if (result === 'signed_out') {
    await endRefusedSession();
    useAuthStore.getState().logout();
  } else if (result === 'offline') {
    useAuthStore.getState().resumeOffline(await loadSessionStudent());
    resumeWhenOnline();
  }
  return result;
}

let stopResumeWatch: (() => void) | null = null;

/**
 * After an offline start: tries again when the network comes back, and every
 * minute meanwhile (the network can be up while the server is waking). Stops
 * at the first answer. If the server then refuses the session, the student is
 * signed out with the session-expired sheet, as the 401 interceptor does.
 */
function resumeWhenOnline(): void {
  if (stopResumeWatch) return;
  let busy = false;

  const attempt = async () => {
    if (busy || !useNetworkStore.getState().isOnline) return;
    if (!useAuthStore.getState().isAuthenticated) {
      stop();
      return;
    }
    busy = true;
    try {
      const result = await resumeSession();
      if (result === 'offline') return;
      stop();
      if (result === 'signed_out') {
        await endRefusedSession();
        useAuthStore.getState().logout();
        useAuthStore.getState().setShowSessionExpired(true);
      }
    } finally {
      busy = false;
    }
  };

  const unsubscribe = useNetworkStore.subscribe((state, prev) => {
    if (state.isOnline && !prev.isOnline) void attempt();
  });
  const timer = setInterval(() => void attempt(), 60_000);
  const stop = () => {
    unsubscribe();
    clearInterval(timer);
    stopResumeWatch = null;
  };
  stopResumeWatch = stop;
}

/**
 * PATCH /student/password — the student changes their own password.
 *
 * On success the backend revokes EVERY refresh token of the student, this
 * phone's included, and returns a fresh pair in the login format. The pair
 * replaces the old one at once, exactly where login puts it: the access token
 * in the auth store (memory), the refresh token in SecureStore under
 * REFRESH_KEY with SECURE_OPTS. Without that the next refresh would present a
 * revoked token and the student would be signed out.
 *
 * Goes through the shared `api` instance, so an expired access token is
 * refreshed and the call replayed once by its interceptor. A wrong current
 * password is a 400, never a 401, so it is not retried.
 *
 * Throws the axios error unchanged; the caller reads only its status and the
 * body's `error`. Neither this function nor its caller logs anything: the
 * error's `config.data` holds both passwords.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const { data } = await api.patch<LoginResponse>('/student/password', {
    currentPassword,
    newPassword,
  });

  if (typeof data?.accessToken !== 'string' || typeof data?.refreshToken !== 'string') {
    // The password has changed upstream and every session is revoked; there is
    // no pair to keep. The next request's refresh fails and the app-wide
    // session-expired flow takes over.
    throw new Error('Malformed password response');
  }

  await SecureStore.setItemAsync(REFRESH_KEY, data.refreshToken, SECURE_OPTS);
  useAuthStore.getState().setTokens(data.accessToken);
  if (data.student) useAuthStore.getState().setStudent(data.student);
}
