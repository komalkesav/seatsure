import request from 'supertest';
import { seedJourney } from '../src/seed';
import { book, newUsers, startTestApp, type TestContext } from './helpers';

describe('rate limits (MICRO_DESIGN section 7)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('ratelimit', { redis: true, rateLimits: 'on' });
  });
  afterAll(() => t.close());

  const login = (forwardedFor?: string) => {
    const req = request(t.server).post('/api/auth/login');
    if (forwardedFor) req.set('X-Forwarded-For', forwardedFor);
    return req.send({ email: 'nobody@example.test', password: 'not-a-password' });
  };

  test('over the limit gets 429 with Retry-After', async () => {
    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let i = 0; i < 12; i++) {
      last = await login();
      statuses.push(last.status);
    }
    // Login allows a burst of 10 per address.
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect(last!.body.error).toBe('rate_limited');
    expect(Number(last!.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  test('a made-up X-Forwarded-For does not get a fresh allowance when no proxy is trusted', async () => {
    // A fresh app, so the address starts with a full allowance.
    const own = await startTestApp('ratelimit_xff', { redis: true, rateLimits: 'on' });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) {
        const res = await request(own.server)
          .post('/api/auth/login')
          .set('X-Forwarded-For', `10.0.0.${i}`)
          .send({ email: 'nobody@example.test', password: 'not-a-password' });
        statuses.push(res.status);
      }
      expect(statuses.slice(10)).toEqual([429, 429]);
    } finally {
      await own.close();
    }
  });

  test('asking for email codes is limited per user', async () => {
    // A fresh app: the login test above used up this address's auth allowance.
    const own = await startTestApp('ratelimit_otp', { redis: true, rateLimits: 'on' });
    try {
      const tokenFor = async (email: string) =>
        (await request(own.server).post('/api/auth/register').send({ email, password: 'correct horse battery' })).body.token as string;
      const ask = (token: string) => request(own.server).post('/api/auth/otp').set('Authorization', `Bearer ${token}`);

      const alice = await tokenFor('alice@example.com');
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await ask(alice)).status);
      // A burst of 3 codes; a real email provider would charge for each.
      expect(statuses).toEqual([202, 202, 202, 429]);

      expect((await ask(await tokenFor('bob@example.com'))).status).toBe(202);
    } finally {
      await own.close();
    }
  });

  test('booking is limited per user: one user is held back, another is not', async () => {
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 10 });
    const [alice, bob] = newUsers(2);
    const key = 'same-key-for-retries';

    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await book(t, alice!, j, key)).status);
    // A burst of 5: the first books, the next 4 are repeats of it, then 429.
    expect(statuses).toEqual([201, 200, 200, 200, 200, 429, 429]);

    expect((await book(t, bob!, j)).status).toBe(201);
  });
});
