// Which QR code the student card shows (utils/cardCode.ts).
// Run: npm test  (node --test, Node 22.18+ / 23.6+).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchFrom, codeAt, minutesLeft, needsRefill, secondsLeft, type CardBatch } from '../utils/cardCode.ts';

const MAC = 'AAAAAAAAAAAAAAAAAAAAAA';
const T0 = Date.parse('2026-11-30T10:00:00Z');
const M0 = T0 / 60_000;
const PREFIX = 'https://app.unipocket.io/verify#t=c2.11111111-1111-4111-8111-111111111111.';

const response = (overrides = {}) => ({
  token: 'x',
  expiresAt: new Date(T0 + 60_000).toISOString(),
  batch: { serverTime: new Date(T0).toISOString(), prefix: PREFIX, firstMinute: M0, macs: Array.from({ length: 1440 }, (_, i) => MAC.slice(0, 18) + String(i).padStart(4, '0')), ...overrides },
});

const batch = batchFrom(response(), T0) as CardBatch;

test('a batch is taken from the answer; none when absent or malformed', () => {
  assert.equal(batch.firstMinute, M0);
  assert.equal(batch.clockOffsetMs, 0);
  assert.equal(batchFrom({ token: 'x', expiresAt: '' }, T0), null);
  assert.equal(batchFrom(response({ macs: [] }), T0), null);
  assert.equal(batchFrom(response({ macs: ['short'] }), T0), null);
  assert.equal(batchFrom(response({ firstMinute: 'nope' }), T0), null);
});

test('the code shown is the current minute’s, and changes with the minute', () => {
  const a = codeAt(batch, T0 + 5_000)!;
  assert.equal(a.value, `${PREFIX}${M0.toString(36)}.${batch.macs[0]}`);
  assert.equal(a.expiresAtMs, T0 + 60_000);
  const b = codeAt(batch, T0 + 61_000)!;
  assert.equal(b.value, `${PREFIX}${(M0 + 1).toString(36)}.${batch.macs[1]}`);
  assert.notEqual(a.value, b.value);
});

test('offline for hours: still a minute code, from the stored batch', () => {
  const c = codeAt(batch, T0 + 9 * 3600_000 + 30_000)!;
  assert.equal(c.value, `${PREFIX}${(M0 + 540).toString(36)}.${batch.macs[540]}`);
});

test('past the end of the batch, or before it: no code (the card asks for a connection)', () => {
  assert.equal(codeAt(batch, T0 + 1440 * 60_000), null);
  assert.equal(codeAt(batch, T0 - 60_000), null);
  assert.equal(codeAt(null, T0), null);
});

test('a phone clock that is off is corrected by the server time', () => {
  // Phone 3 min behind: it receives the batch when its clock reads T0 - 3 min.
  const skewed = batchFrom(response(), T0 - 180_000) as CardBatch;
  assert.equal(skewed.clockOffsetMs, 180_000);
  const c = codeAt(skewed, T0 - 180_000 + 1_000)!;
  assert.equal(c.value, `${PREFIX}${M0.toString(36)}.${batch.macs[0]}`);
  assert.equal(c.expiresAtMs, T0 + 60_000 - 180_000);
});

test('refill when less than 12 hours are left', () => {
  assert.equal(minutesLeft(batch, T0), 1440);
  assert.equal(needsRefill(batch, T0), false);
  assert.equal(needsRefill(batch, T0 + 13 * 3600_000), true);
  assert.equal(needsRefill(null, T0), true);
  assert.equal(minutesLeft(batch, T0 + 2000 * 60_000), 0);
});

test('seconds until the code changes', () => {
  const c = codeAt(batch, T0 + 20_000)!;
  assert.equal(secondsLeft(c, T0 + 20_000), 40);
  assert.equal(secondsLeft(c, T0 + 90_000), 0);
});
