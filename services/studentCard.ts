import { getQrTokenBatch } from '@/services/api';
import { deleteAllCardCodes, getCardCodes, saveCardCodes } from '@/services/db';
import { useAuthStore } from '@/stores/authStore';
import { batchFrom, type CardBatch } from '@/utils/cardCode';

// The student card's stored minute codes (utils/cardCode.ts explains the
// scheme). They live in the encrypted database (SQLCipher), one row per
// student: a day of codes is ~35 KB, past SecureStore's 2 KB value limit.
// Rows are keyed by student, so a phone that changes hands never shows one
// student's codes on another's card, and logout deletes them all.

/** The stored batch of this student, or null. */
export async function loadCardBatch(studentId: string): Promise<CardBatch | null> {
  try {
    return await getCardCodes(studentId);
  } catch {
    return null;
  }
}

/**
 * Downloads the next day of codes for this student and stores them.
 * Nothing is stored if, by the time the answer arrives, this student is no
 * longer the one signed in (logged out, or someone else signed in meanwhile).
 */
export async function refillCardBatch(studentId: string): Promise<CardBatch | null> {
  const res = await getQrTokenBatch();
  const batch = batchFrom(res, Date.now());
  if (!batch) return null;
  if (useAuthStore.getState().student?.id !== studentId) return null;
  await saveCardCodes(studentId, batch);
  return batch;
}

export async function clearCardCodes(): Promise<void> {
  try {
    await deleteAllCardCodes();
  } catch {
    // Logout must not fail on this.
  }
}
