import { Writable } from 'node:stream';
import type { ObjectId } from 'mongodb';
import pino from 'pino';
import request from 'supertest';
import { demoSender } from '../src/otp';
import { seedJourney } from '../src/seed';
import { startTestApp, type TestContext } from './helpers';

describe('email code before joining a queue (STAGES.md stage 5b)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('otp', { redis: true });
  });
  afterAll(() => t.close());

  const password = 'correct horse battery';
  let n = 0;
  // A real account made through the API: its token says the email is not verified.
  async function register() {
    const email = `user${++n}@example.com`;
    const res = await request(t.server).post('/api/auth/register').send({ email, password });
    expect(res.status).toBe(201);
    return { email, token: res.body.token as string };
  }
  const post = (token: string, path: string, body?: object) =>
    request(t.server).post(path).set('Authorization', `Bearer ${token}`).send(body);
  const askCode = (token: string) => post(token, '/api/auth/otp');
  const verify = (token: string, code: string) => post(token, '/api/auth/otp/verify', { code });
  const joinWith = (token: string, j: ObjectId) => post(token, `/api/journeys/${j.toHexString()}/queue`);
  const rushJourney = () => seedJourney(t.db, { coaches: 1, seatsPerCoach: 5, rush: true });
  // Some other six-digit code.
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  test('joining a queue without a verified email is refused', async () => {
    const { token } = await register();
    const j = await rushJourney();
    const res = await joinWith(token, j);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('email_not_verified');
    expect(await t.redis.zcard(t.keys.queue(j.toHexString()))).toBe(0);
  });

  test('the emailed code verifies the account; the new token joins, and so does a later login', async () => {
    const { email, token } = await register();
    const asked = await askCode(token);
    expect(asked.status).toBe(202);
    expect(asked.body).toEqual({ expiresInSeconds: 600, demo: false });
    const code = t.otp.lastCode(email)!;
    expect(code).toMatch(/^\d{6}$/);

    // Only a keyed hash is stored, never the code.
    const stored = await t.c.users.findOne({ email });
    expect(stored?.otp).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), expiresAt: expect.any(Date), tries: 0 });

    const ok = await verify(token, code);
    expect(ok.status).toBe(200);
    expect(typeof ok.body.token).toBe('string');
    const verified = await t.c.users.findOne({ email });
    expect(verified?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(verified?.otp).toBeUndefined();

    const j = await rushJourney();
    expect((await joinWith(ok.body.token, j)).status).toBe(200);
    // The old token still says "not verified": the page swaps in the new one.
    expect((await joinWith(token, j)).status).toBe(403);
    const login = await request(t.server).post('/api/auth/login').send({ email, password });
    expect((await joinWith(login.body.token, await rushJourney())).status).toBe(200);

    // Used once: the code is gone, and a verified account gets no new one.
    expect((await verify(token, code)).body.error).toBe('no_valid_code');
    const again = await askCode(token);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_verified');
  });

  test('a wrong code is refused; after 5 tries even the right one is, until a new code is asked for', async () => {
    const { email, token } = await register();
    await askCode(token);
    const code = t.otp.lastCode(email)!;
    for (let left = 4; left >= 0; left--) {
      const res = await verify(token, wrong(code));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'wrong_code', triesLeft: left });
    }
    const late = await verify(token, code);
    expect(late.status).toBe(400);
    expect(late.body.error).toBe('no_valid_code');

    await askCode(token);
    expect((await verify(token, t.otp.lastCode(email)!)).status).toBe(200);
  });

  test('guesses sent at once still get only 5 tries between them', async () => {
    const { email, token } = await register();
    await askCode(token);
    const code = t.otp.lastCode(email)!;

    const guesses = await Promise.all(Array.from({ length: 20 }, () => verify(token, wrong(code))));
    expect(guesses.filter((r) => r.body.error === 'wrong_code')).toHaveLength(5);
    expect(guesses.filter((r) => r.body.error === 'no_valid_code')).toHaveLength(15);
    expect((await t.c.users.findOne({ email }))?.otp?.tries).toBe(5);
    expect((await verify(token, code)).body.error).toBe('no_valid_code');
  });

  test('an expired code is refused', async () => {
    const { email, token } = await register();
    await askCode(token);
    await t.c.users.updateOne({ email }, { $set: { 'otp.expiresAt': new Date(Date.now() - 1000) } });
    expect((await verify(token, t.otp.lastCode(email)!)).body.error).toBe('no_valid_code');
  });

  test('asking again replaces the code and its tries: one code per user', async () => {
    const { email, token } = await register();
    await askCode(token);
    const first = t.otp.lastCode(email)!;
    await verify(token, wrong(first));
    expect((await t.c.users.findOne({ email }))?.otp?.tries).toBe(1);

    await askCode(token);
    const second = t.otp.lastCode(email)!;
    expect((await t.c.users.findOne({ email }))?.otp?.tries).toBe(0);
    // Skipped in the 1-in-a-million case where both codes are the same.
    if (first !== second) expect((await verify(token, first)).body.error).toBe('wrong_code');
    expect((await verify(token, second)).status).toBe(200);
  });

  test('the code must be six digits', async () => {
    const { token } = await register();
    await askCode(token);
    for (const code of ['12345', '1234567', 'abcdef', '']) {
      expect((await verify(token, code)).body.error).toBe('invalid_request');
    }
  });

  test('both routes need a login', async () => {
    expect((await request(t.server).post('/api/auth/otp')).status).toBe(401);
    expect((await request(t.server).post('/api/auth/otp/verify').send({ code: '123456' })).status).toBe(401);
  });
});

describe('demo sender', () => {
  test('prints the code in the server log and says it verifies nothing', async () => {
    const lines: string[] = [];
    const out = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const sender = demoSender(pino(out));
    expect(sender.demo).toBe(true);

    await sender.send('asha@example.com', '012345');
    await new Promise((resolve) => setImmediate(resolve));
    const line = JSON.parse(lines[0]!) as { code: string; msg: string };
    expect(line.code).toBe('012345');
    expect(line.msg).toMatch(/verifies nothing/);
  });
});
