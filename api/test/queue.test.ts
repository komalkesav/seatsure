import type { ObjectId } from 'mongodb';
import { admitOnce, startAdmissions } from '../src/queue';
import { seedJourney } from '../src/seed';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

describe('waiting queue (MICRO_DESIGN section 6)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('queue', { redis: true });
  });
  afterAll(() => t.close());

  const rushJourney = (seats = 10) => seedJourney(t.db, { coaches: 1, seatsPerCoach: seats, rush: true });
  const join = (u: ObjectId, j: ObjectId) => asUser(t, u).post(`/api/journeys/${j.toHexString()}/queue`);
  const status = (u: ObjectId, j: ObjectId) => asUser(t, u).get(`/api/journeys/${j.toHexString()}/queue`);
  const admit = (j: ObjectId, max: number) => admitOnce(t.queue, j.toHexString(), max);

  test('users are let in in the order they joined', async () => {
    const j = await rushJourney();
    const users = newUsers(5);
    for (const u of users) expect((await join(u, j)).status).toBe(200);
    expect(await Promise.all(users.map(async (u) => (await status(u, j)).body.position))).toEqual([1, 2, 3, 4, 5]);

    expect(await admit(j, 2)).toEqual({ admitted: 2, skipped: 0 });

    expect((await status(users[0]!, j)).body.state).toBe('admitted');
    expect((await status(users[1]!, j)).body.state).toBe('admitted');
    expect((await status(users[2]!, j)).body).toEqual({ state: 'waiting', position: 1 });
  });

  test('users joining at the same moment all get different places', async () => {
    const j = await rushJourney();
    const users = newUsers(50);
    await Promise.all(users.map((u) => join(u, j)));
    const positions = await Promise.all(users.map(async (u) => (await status(u, j)).body.position as number));
    expect(new Set(positions).size).toBe(50);
    expect(Math.min(...positions)).toBe(1);
    expect(Math.max(...positions)).toBe(50);
  });

  test('one queue entry per user, however often they join', async () => {
    const j = await rushJourney();
    const [alice, bob] = newUsers(2);
    const joins = await Promise.all(Array.from({ length: 10 }, () => join(alice!, j)));
    expect(joins.every((r) => r.status === 200)).toBe(true);
    await join(bob!, j);

    expect(await t.redis.zcard(t.keys.queue(j.toHexString()))).toBe(2);
    expect((await status(alice!, j)).body.position).toBe(1);
    expect((await status(bob!, j)).body.position).toBe(2);
  });

  test('each round lets in at most the configured number', async () => {
    const j = await rushJourney();
    await Promise.all(newUsers(25).map((u) => join(u, j)));

    expect(await admit(j, 10)).toEqual({ admitted: 10, skipped: 0 });
    expect(await admit(j, 10)).toEqual({ admitted: 10, skipped: 0 });
    expect(await admit(j, 10)).toEqual({ admitted: 5, skipped: 0 });
    expect(await admit(j, 10)).toEqual({ admitted: 0, skipped: 0 });
  });

  test('the admission worker lets in no more than N per second', async () => {
    const j = await rushJourney();
    const users = newUsers(100);
    await Promise.all(users.map((u) => join(u, j)));

    // One round a second, the first after a second: by 3.5 s at most 3 rounds of 5.
    const stop = startAdmissions(t.queue, 5, t.logger);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    stop();

    const states = await Promise.all(users.map(async (u) => (await status(u, j)).body.state as string));
    const admitted = states.filter((s) => s === 'admitted').length;
    expect(admitted).toBeGreaterThanOrEqual(5);
    expect(admitted).toBeLessThanOrEqual(15);
  });

  test('users who stopped checking in are skipped and do not use up a place', async () => {
    const j = await rushJourney();
    const users = newUsers(4);
    for (const u of users) await join(u, j);
    // Their browsers closed: no status check for 30 s, so the heartbeat key ran out.
    await t.redis.del(t.keys.alive(j.toHexString(), users[0]!.toHexString()), t.keys.alive(j.toHexString(), users[2]!.toHexString()));

    expect(await admit(j, 2)).toEqual({ admitted: 2, skipped: 2 });

    expect((await status(users[1]!, j)).body.state).toBe('admitted');
    expect((await status(users[3]!, j)).body.state).toBe('admitted');
    expect((await status(users[0]!, j)).body).toEqual({ state: 'not_in_queue' });
  });

  test('a rush booking needs an admission; with one it goes through', async () => {
    const j = await rushJourney();
    const [user] = newUsers(1);

    const early = await book(t, user!, j);
    expect(early.status).toBe(403);
    expect(early.body).toEqual({ error: 'not_admitted', queue: { state: 'not_in_queue' } });

    await join(user!, j);
    const waiting = await book(t, user!, j);
    expect(waiting.status).toBe(403);
    expect(waiting.body.queue).toEqual({ state: 'waiting', position: 1 });
    expect(await t.c.bookings.countDocuments({ userId: user! })).toBe(0);

    await admit(j, 1);
    expect((await book(t, user!, j)).status).toBe(201);
  });

  test('a journey without a rush has no queue', async () => {
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [user] = newUsers(1);
    expect((await join(user!, j)).status).toBe(409);
    expect((await book(t, user!, j)).status).toBe(201);
  });

  test('after a sold-out answer, later requests are turned away without a claim, until a seat is freed', async () => {
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, bob, carol] = newUsers(3);
    const held = await book(t, alice!, j);
    expect(held.status).toBe(201);
    expect((await book(t, bob!, j)).body.error).toBe('sold_out');

    const turnedAway = await book(t, carol!, j);
    expect(turnedAway.status).toBe(409);
    expect(turnedAway.body.error).toBe('sold_out');
    // The shortcut answered: Carol's request never wrote a booking.
    expect(await t.c.bookings.countDocuments({ userId: carol! })).toBe(0);

    await asUser(t, alice!).post(`/api/bookings/${held.body.booking.id as string}/cancel`);
    expect((await book(t, carol!, j)).status).toBe(201);
  });
});

describe('claim limit in a rush (RESULTS-stage5.md)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('claim_limit', { redis: true, admitPerSecond: 3 });
  });
  afterAll(() => t.close());

  // The limit counts per second of Redis's clock, so start just after a second
  // begins: six requests then land in the same second.
  async function startOfSecond() {
    for (;;) {
      const [, micros] = await t.redis.time();
      if (Number(micros) < 200_000) return;
      await new Promise((resolve) => setTimeout(resolve, (1_000_000 - Number(micros)) / 1000 + 5));
    }
  }

  test('at most N admitted bookings reach the claim per second; the rest get 429 and get through on retry', async () => {
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 10, rush: true });
    const users = newUsers(6);
    for (const u of users) await asUser(t, u).post(`/api/journeys/${j.toHexString()}/queue`);
    await admitOnce(t.queue, j.toHexString(), 6);

    await startOfSecond();
    const first = await Promise.all(users.map((u) => book(t, u, j, `key-${u.toHexString()}`)));
    const through = first.filter((r) => r.status === 201);
    const busy = first.filter((r) => r.status === 429);
    expect(through).toHaveLength(3);
    expect(busy).toHaveLength(3);
    expect(busy.every((r) => r.body.error === 'claim_busy' && r.headers['retry-after'] === '1')).toBe(true);
    // Turned away before the claim: only the three that went through wrote a booking.
    expect(await t.c.bookings.countDocuments({ journeyId: j })).toBe(3);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const waiting = users.filter((_, i) => first[i]!.status === 429);
    const retried = await Promise.all(waiting.map((u) => book(t, u, j, `key-${u.toHexString()}`)));
    expect(retried.map((r) => r.status)).toEqual([201, 201, 201]);
  });

  test('a journey without a rush has no claim limit', async () => {
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 10 });
    await startOfSecond();
    const all = await Promise.all(newUsers(6).map((u) => book(t, u, j)));
    expect(all.every((r) => r.status === 201)).toBe(true);
  });
});

describe('queue with Redis down', () => {
  let t: TestContext;
  beforeAll(async () => {
    // Nothing listens on port 1, so every Redis command fails at once.
    t = await startTestApp('queue_down', { redisUrl: 'redis://127.0.0.1:1' });
  });
  afterAll(() => t.close());

  test('a rush booking gets 503, a journey without a rush still books', async () => {
    const rush = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1, rush: true });
    const normal = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [user] = newUsers(1);

    const refused = await book(t, user!, rush);
    expect(refused.status).toBe(503);
    expect(refused.body.error).toBe('queue_unavailable');
    expect((await book(t, user!, normal)).status).toBe(201);
  });
});
