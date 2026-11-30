/**
 * The student card QR: GET /student/qr-token issues minute codes, POST
 * /verify/card (public) and POST /admin/card/verify check them.
 *
 * Run:  cd backend && npm test
 *
 * The real app (src/app.ts: real mounts, middleware order and rate limiter),
 * signed JWTs for the callers, in-memory Prisma stand-ins.
 */
const SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
const QR_SECRET = 'test-qr-secret-0123456789abcdef0123456789';
const ADMIN_SECRET = 'test-admin-secret-0123456789abcdef01234567';
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test',
  JWT_SECRET: SECRET,
  QR_SECRET,
  SUPABASE_URL: 'http://127.0.0.1:1',
  SUPABASE_SERVICE_ROLE_KEY: 'test',
  JWT_ADMIN_SECRET: ADMIN_SECRET,
  JWT_ADMIN_REFRESH_SECRET: 'test-admin-refresh-0123456789abcdef0123456',
  ADMIN_CORS_ORIGIN: 'http://localhost:3001',
});

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const FST = { id: 'fac-sci', nameFr: 'Faculté des Sciences', nameAr: 'كلية العلوم' };
const AHMED = {
  id: '11111111-1111-4111-8111-111111111111',
  firstName: 'Ahmed',
  lastName: 'Omar',
  studentIdDisplay: 'UDJ-2024-0432',
  photoUrl: null,
  status: 'ACTIVE',
  currentSemester: 4,
  programme: { nameFr: 'Informatique', nameAr: 'الإعلامية', level: 'LICENCE', faculty: FST },
};
const SABA = { ...AHMED, id: '22222222-2222-4222-8222-222222222222', firstName: 'Saba', status: 'SUSPENDED' };
const STUDENTS = new Map([AHMED, SABA].map((s) => [s.id, s]));
const ADMINS: Record<string, { role: string; facultyId: string | null }> = {
  super: { role: 'SUPER_ADMIN', facultyId: null },
  'fac-other': { role: 'FACULTY_ADMIN', facultyId: 'fac-law' },
  'fac-sci': { role: 'FACULTY_ADMIN', facultyId: 'fac-sci' },
  editor: { role: 'NEWS_EDITOR', facultyId: null },
};

let deletedQrRowsFor: string[] = [];

const fakeDb = {
  student: {
    findUnique: async ({ where, select }: any) => {
      const s = STUDENTS.get(where.id);
      if (!s) return null;
      if (select && !select.programme) return Object.fromEntries(Object.keys(select).map((k) => [k, (s as any)[k]]));
      return s;
    },
    count: async ({ where }: any) => {
      const s = STUDENTS.get(where.id);
      if (!s) return 0;
      const fac = where.programme?.facultyId;
      return fac && s.programme.faculty.id !== fac ? 0 : 1;
    },
  },
  qrToken: {
    deleteMany: async ({ where }: any) => {
      deletedQrRowsFor.push(where.studentId);
      return { count: 0 };
    },
  },
  admin: {
    findUnique: async ({ where }: any) => (ADMINS[where.id] ? { isActive: true, ...ADMINS[where.id] } : null),
  },
};

let server: Server;
let base = '';
let jwt: typeof import('jsonwebtoken');
let card: typeof import('../src/utils/studentCard');

before(async () => {
  const { default: prisma } = await import('../src/utils/prisma');
  for (const [model, delegate] of Object.entries(fakeDb)) {
    Object.defineProperty(prisma, model, { value: delegate, configurable: true });
  }
  jwt = (await import('jsonwebtoken')).default as any;
  card = await import('../src/utils/studentCard');
  const { default: app } = await import('../src/app');
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  deletedQrRowsFor = [];
});

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const studentToken = (id: string) => jwt.sign({ studentId: id, type: 'access' }, SECRET, { expiresIn: '15m' });
const adminToken = (id: string) =>
  jwt.sign({ adminId: id, ...ADMINS[id], type: 'admin_access' }, ADMIN_SECRET, { expiresIn: '15m' });
const verify = (code: unknown) => call('POST', '/verify/card', { code });
const minuteNow = () => Math.floor(Date.now() / 60_000);

// ── Issuing ──────────────────────────────────────────────────────────────────

test('qr-token: the current minute’s code, as a link, without the day batch by default', async () => {
  const r = await call('GET', '/student/qr-token', undefined, studentToken(AHMED.id));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.match(r.body.token, /^c2\.11111111-1111-4111-8111-111111111111\.[0-9a-z]+\.[A-Za-z0-9_-]{22}$/);
  assert.equal(r.body.url, `https://app.unipocket.io/verify#t=${r.body.token}`);
  assert.equal(new Date(r.body.expiresAt).getTime(), (minuteNow() + 1) * 60_000);
  assert.equal(r.body.batch, undefined);
});

test('qr-token: no name or matricule in the code', async () => {
  const r = await call('GET', '/student/qr-token', undefined, studentToken(AHMED.id));
  assert.ok(!r.body.token.includes('Ahmed') && !r.body.token.includes('UDJ'));
});

test('qr-token: opening the card deletes the student’s old qr_tokens rows', async () => {
  await call('GET', '/student/qr-token', undefined, studentToken(AHMED.id));
  assert.deepEqual(deletedQrRowsFor, [AHMED.id]);
});

test('qr-token?batch=1: a day of minute codes, the first one being the current code', async () => {
  const r = await call('GET', '/student/qr-token?batch=1', undefined, studentToken(AHMED.id));
  const b = r.body.batch;
  assert.equal(b.macs.length, 24 * 60);
  assert.equal(b.firstMinute, minuteNow());
  assert.equal(b.prefix, `https://app.unipocket.io/verify#t=c2.${AHMED.id}.`);
  const rebuilt = (n: number) => `${b.prefix}${(b.firstMinute + n).toString(36)}.${b.macs[n]}`;
  assert.equal(rebuilt(0), r.body.url);
  // Every code in the batch is genuine, each during its own minute only.
  for (const n of [1, 59, 600, 1439]) {
    const code = rebuilt(n).split('#t=')[1];
    const at = new Date((b.firstMinute + n) * 60_000 + 30_000);
    assert.equal(card.checkCardCode(code, at).ok, true, `minute +${n}`);
    assert.equal(card.checkCardCode(code, new Date(at.getTime() + 2 * 60_000)).ok, false, `minute +${n}, 2 min later`);
  }
});

// ── Expiry: 60 s per code, with a small leeway ────────────────────────────────

test('a code is valid during its minute, plus 20 s for clock drift and a slow scan', () => {
  const m = minuteNow();
  const code = card.cardCode(AHMED.id, m);
  const start = m * 60_000;
  assert.equal(card.checkCardCode(code, new Date(start + 59_000)).ok, true);
  assert.equal(card.checkCardCode(code, new Date(start + 60_000 + 19_000)).ok, true);
  const late = card.checkCardCode(code, new Date(start + 60_000 + 21_000));
  assert.deepEqual([late.ok, (late as any).reason], [false, 'expired']);
  assert.equal(card.checkCardCode(code, new Date(start - 19_000)).ok, true);
  assert.equal(card.checkCardCode(code, new Date(start - 21_000)).ok, false);
});

test('tomorrow’s code is not usable today', () => {
  const code = card.cardCode(AHMED.id, minuteNow() + 600);
  assert.deepEqual(card.checkCardCode(code), { ok: false, reason: 'invalid' });
});

// ── Public check ─────────────────────────────────────────────────────────────

test('public check: current code from the link → valid, with what the card shows, no internal ids', async () => {
  const r = await call('GET', '/student/qr-token', undefined, studentToken(AHMED.id));
  const v = await verify(r.body.url);
  assert.equal(v.status, 200);
  assert.equal(v.headers.get('cache-control'), 'private, no-store');
  assert.equal(v.body.valid, true);
  assert.equal(v.body.student.firstName, 'Ahmed');
  assert.equal(v.body.student.studentIdDisplay, 'UDJ-2024-0432');
  assert.equal(v.body.student.programme.nameFr, 'Informatique');
  assert.equal(v.body.student.faculty.nameFr, 'Faculté des Sciences');
  assert.equal(v.body.kind, undefined);
  assert.ok(!JSON.stringify(v.body).includes(AHMED.id));
  assert.ok(!JSON.stringify(v.body).includes('fac-sci'));
});

test('public check: the bare code works too', async () => {
  assert.equal((await verify(card.cardCode(AHMED.id, minuteNow()))).body.valid, true);
});

test('expired code → not valid, nobody named', async () => {
  const v = await verify(card.cardCode(AHMED.id, minuteNow() - 3));
  assert.equal(v.body.valid, false);
  assert.equal(v.body.reason, 'expired');
  assert.equal(v.body.student, undefined);
});

test('forged codes → invalid', async () => {
  const good = card.cardCode(AHMED.id, minuteNow());
  const [, , m36, mac] = good.split('.');
  // Another student's id with Ahmed's mac.
  assert.equal((await verify(`c2.${SABA.id}.${m36}.${mac}`)).body.reason, 'invalid');
  // One character of the mac changed.
  const flipped = mac[0] === 'A' ? 'B' + mac.slice(1) : 'A' + mac.slice(1);
  assert.equal((await verify(`c2.${AHMED.id}.${m36}.${flipped}`)).body.reason, 'invalid');
  // Another minute with this minute's mac.
  assert.equal((await verify(`c2.${AHMED.id}.${(minuteNow() + 1).toString(36)}.${mac}`)).body.reason, 'invalid');
});

test('only the check page’s own link is read; other sites and old JWT cards are not', async () => {
  const code = card.cardCode(AHMED.id, minuteNow());
  assert.equal((await verify(`https://evil.test/verify#t=${code}`)).body.reason, 'invalid');
  const oldJwt = jwt.sign({ sub: AHMED.id, typ: 'card' }, QR_SECRET, { expiresIn: '60s' });
  assert.equal((await verify(oldJwt)).body.reason, 'invalid');
  assert.equal((await verify(studentToken(AHMED.id))).body.reason, 'invalid');
});

test('suspended student, public check: "not valid" and nothing else', async () => {
  const v = await verify(card.cardCode(SABA.id, minuteNow()));
  assert.equal(v.body.valid, false);
  assert.equal(v.body.reason, 'inactive');
  assert.equal(v.body.student, undefined);
  assert.ok(!JSON.stringify(v.body).includes('Saba'));
  assert.ok(!JSON.stringify(v.body).includes('SUSPENDED'));
});

test('unknown student or junk → invalid', async () => {
  assert.equal((await verify(card.cardCode('99999999-9999-4999-8999-999999999999', minuteNow()))).body.reason, 'invalid');
  for (const junk of ['', 'hello', 'c2.x.y.z', 42, null, 'x'.repeat(5000)]) {
    assert.equal((await verify(junk)).body.reason, 'invalid', String(junk).slice(0, 20));
  }
});

// ── Admin check ──────────────────────────────────────────────────────────────

test('admin check: valid, with the student id for the link', async () => {
  const v = await call('POST', '/admin/card/verify', { code: card.cardCode(AHMED.id, minuteNow()) }, adminToken('super'));
  assert.equal(v.status, 200);
  assert.equal(v.body.valid, true);
  assert.equal(v.body.studentId, AHMED.id);
});

test('admin check: a suspended student is named, with the status', async () => {
  const v = await call('POST', '/admin/card/verify', { code: card.cardCode(SABA.id, minuteNow()) }, adminToken('super'));
  assert.equal(v.body.valid, false);
  assert.equal(v.body.reason, 'inactive');
  assert.equal(v.body.student.firstName, 'Saba');
  assert.equal(v.body.student.status, 'SUSPENDED');
});

test('admin check: the link only for roles that can open the record, and within a faculty admin’s scope', async () => {
  const code = card.cardCode(AHMED.id, minuteNow());
  const other = await call('POST', '/admin/card/verify', { code }, adminToken('fac-other'));
  assert.equal(other.body.valid, true);
  assert.equal(other.body.studentId, null);
  assert.equal((await call('POST', '/admin/card/verify', { code }, adminToken('fac-sci'))).body.studentId, AHMED.id);
  const editor = await call('POST', '/admin/card/verify', { code }, adminToken('editor'));
  assert.equal(editor.body.valid, true);
  assert.equal(editor.body.studentId, null);
});

test('admin check needs an admin', async () => {
  const code = card.cardCode(AHMED.id, minuteNow());
  assert.equal((await call('POST', '/admin/card/verify', { code })).status, 401);
  assert.equal((await call('POST', '/admin/card/verify', { code }, studentToken(AHMED.id))).status, 401);
});
