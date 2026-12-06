import type { ObjectId } from 'mongodb';
import request from 'supertest';
import { admitOnce, openPreQueue, placePreQueue, readPreQueue, shuffle, startAdmissions } from '../src/queue';
import { seedJourney } from '../src/seed';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

describe('Fisher-Yates shuffle', () => {
  test('with a fixed random source the order is known, and each step draws from 0 to i', () => {
    const draws = [2, 0, 1, 0];
    const asked: number[] = [];
    const source = (max: number) => {
      asked.push(max);
      return draws.shift()!;
    };
    // [a b c d e] -> swap 4,2 -> [a b e d c] -> swap 3,0 -> [d b e a c] -> swap 2,1 -> [d e b a c] -> swap 1,0 -> [e d b a c]
    expect(shuffle(['a', 'b', 'c', 'd', 'e'], source)).toEqual(['e', 'd', 'b', 'a', 'c']);
    // i + 1 each time. Drawing from 0 to i - 1 instead never leaves an item
    // where it was (Sattolo's algorithm), so some orders could never come up.
    expect(asked).toEqual([5, 4, 3, 2]);
  });

  test('the input is left as it was', () => {
    const input = ['a', 'b', 'c'];
    shuffle(input, () => 0);
    expect(input).toEqual(['a', 'b', 'c']);
  });

  test('with crypto.randomInt, each order of three comes up about equally often', () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 60_000; i++) {
      const order = shuffle(['a', 'b', 'c']).join('');
      counts.set(order, (counts.get(order) ?? 0) + 1);
    }
    expect(counts.size).toBe(6);
    // 10,000 expected each; a fair shuffle stays within 1,000 of it (about 11
    // standard deviations). The common mistake of swapping with any position
    // gives 8,889 and 11,111, and Sattolo's gives only 2 orders.
    for (const n of counts.values()) {
      expect(n).toBeGreaterThan(9_000);
      expect(n).toBeLessThan(11_000);
    }
  });
});

describe('timed opening (STAGES.md stage 5b)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('opening', { redis: true });
  });
  afterAll(() => t.close());

  // A rush journey that opens shortly. Joins before then go to the pre-queue.
  // 3 s is room for the joins when every test file runs at once (1.5 s was
  // not: the last joins of 130 landed after opening, as they should then).
  async function opensSoon(ms = 3000) {
    const opensAt = new Date(Date.now() + ms);
    const j = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 10, rush: true, opensAt });
    return { j, id: j.toHexString(), opensAt: opensAt.getTime() };
  }
  // Says so if a test's joins ran past the opening, instead of failing later
  // in a way that looks like a lost or misplaced user.
  function stillBefore(opensAt: number) {
    if (Date.now() >= opensAt) throw new Error('test setup too slow: the joins finished after the opening time');
  }
  // Redis's clock decides; it runs on this machine, so a small margin covers rounding.
  async function until(ms: number) {
    const left = ms + 100 - Date.now();
    if (left > 0) await sleep(left);
  }
  const join = (u: ObjectId, j: ObjectId) => asUser(t, u).post(`/api/journeys/${j.toHexString()}/queue`);
  const status = (u: ObjectId, j: ObjectId) => asUser(t, u).get(`/api/journeys/${j.toHexString()}/queue`);
  const positions = (users: ObjectId[], j: ObjectId) => Promise.all(users.map(async (u) => (await status(u, j)).body.position as number));
  const states = (users: ObjectId[], j: ObjectId) => Promise.all(users.map(async (u) => (await status(u, j)).body.state as string));

  test('before opening, joins wait in the pre-queue and nobody is let in', async () => {
    const { j, id, opensAt } = await opensSoon();
    const [user] = newUsers(1);

    const shown = await request(t.server).get(`/api/journeys/${id}`);
    expect(shown.body.journey.opensAt).toBe(new Date(opensAt).toISOString());

    const joined = await join(user!, j);
    expect(joined.status).toBe(200);
    expect(joined.body.state).toBe('pre_queue');
    expect(joined.body.opensInSeconds).toBeGreaterThanOrEqual(1);
    // A check-in keeps the place, as in the normal queue.
    await t.redis.del(t.keys.alive(id, user!.toHexString()));
    expect((await status(user!, j)).body.state).toBe('pre_queue');
    expect(await t.redis.exists(t.keys.alive(id, user!.toHexString()))).toBe(1);

    expect(await t.redis.zcard(t.keys.queue(id))).toBe(0);
    expect(await admitOnce(t.queue, id, 10)).toEqual({ admitted: 0, skipped: 0 });
    const early = await book(t, user!, j);
    expect(early.status).toBe(403);
    expect(early.body.queue.state).toBe('pre_queue');
    // Not yet time: the opener leaves the pre-queue alone.
    expect(await openPreQueue(t.queue, id, opensAt)).toBeNull();
    expect(await t.redis.scard(t.keys.preQueue(id))).toBe(1);
  });

  test('every pre-queue user gets exactly one place; joining many times before opening counts once', async () => {
    const { j, id, opensAt } = await opensSoon();
    const users = newUsers(30);
    // Everyone joins, and ten of them press join ten times at once.
    const repeats = users.slice(0, 10).flatMap((u) => Array.from({ length: 10 }, () => join(u, j)));
    await Promise.all([...users.map((u) => join(u, j)), ...repeats]);
    stillBefore(opensAt);
    expect(await t.redis.scard(t.keys.preQueue(id))).toBe(30);

    await until(opensAt);
    expect(await openPreQueue(t.queue, id, opensAt)).toBe(30);
    expect(await t.redis.exists(t.keys.preQueue(id))).toBe(0);
    expect(await t.redis.zcard(t.keys.queue(id))).toBe(30);
    const places = await positions(users, j);
    expect(sorted(places)).toEqual(range(1, 30));
    // Shuffled: not the order of the ids (1 in 30! that it is by chance).
    const byId = [...users].sort((a, b) => (a.toHexString() < b.toHexString() ? -1 : 1));
    expect(await positions(byId, j)).not.toEqual(range(1, 30));

    // Opening again finds nothing left to place.
    expect(await openPreQueue(t.queue, id, opensAt)).toBe(0);
    expect(await t.redis.zcard(t.keys.queue(id))).toBe(30);
  });

  test('with a fixed random source the opening order is known', async () => {
    const { j, id, opensAt } = await opensSoon();
    const users = newUsers(4);
    for (const u of users) await join(u, j);
    stillBefore(opensAt);
    await until(opensAt);

    // The opener sorts the ids first, so the input order is fixed too.
    const [u0, u1, u2, u3] = [...users].sort((a, b) => (a.toHexString() < b.toHexString() ? -1 : 1));
    // Always 0: [u0 u1 u2 u3] -> [u3 u1 u2 u0] -> [u2 u1 u3 u0] -> [u1 u2 u3 u0]
    expect(await openPreQueue(t.queue, id, opensAt, () => 0)).toBe(4);
    expect(await positions([u1!, u2!, u3!, u0!], j)).toEqual([1, 2, 3, 4]);
  });

  test('everyone who arrives after opening is behind the shuffled block, in arrival order', async () => {
    const { j, id, opensAt } = await opensSoon();
    const early = newUsers(20);
    await Promise.all(early.map((u) => join(u, j)));
    stillBefore(opensAt);
    await until(opensAt);

    // Opening time has passed, but the opener has not run yet.
    const late = newUsers(10);
    for (const u of late) expect((await join(u, j)).body.state).toBe('waiting');
    // Nobody is let in before the pre-queue has its places.
    expect(await admitOnce(t.queue, id, 100)).toEqual({ admitted: 0, skipped: 0 });

    expect(await openPreQueue(t.queue, id, opensAt)).toBe(20);
    const later = newUsers(5);
    for (const u of later) await join(u, j);

    expect(sorted(await positions(early, j))).toEqual(range(1, 20));
    expect(await positions(late, j)).toEqual(range(21, 30));
    expect(await positions(later, j)).toEqual(range(31, 35));

    // The first round lets in exactly the pre-queue.
    expect(await admitOnce(t.queue, id, 20)).toEqual({ admitted: 20, skipped: 0 });
    expect(await states(early, j)).toEqual(Array(20).fill('admitted'));
    expect(await states(late, j)).toEqual(Array(10).fill('waiting'));
  });

  test('a join during the switch is neither lost nor counted twice', async () => {
    const { j, id, opensAt } = await opensSoon();
    const early = newUsers(20);
    await Promise.all(early.map((u) => join(u, j)));
    stillBefore(opensAt);
    await until(opensAt);

    // The opener has read the pre-queue but not written the places yet.
    const snapshot = await readPreQueue(t.queue, id, opensAt);
    expect(snapshot).toHaveLength(20);
    const late = newUsers(10);
    const during = await Promise.all([...early.map((u) => join(u, j)), ...late.map((u) => join(u, j))]);
    // Pre-queue users are told their place is being drawn and are not added again.
    expect(during.slice(0, 20).map((r) => r.body.state)).toEqual(Array(20).fill('opening'));
    expect(during.slice(20).map((r) => r.body.state)).toEqual(Array(10).fill('waiting'));
    expect((await status(early[0]!, j)).body.state).toBe('opening');

    expect(await placePreQueue(t.queue, id, shuffle(snapshot!))).toBe(20);
    expect(await t.redis.zcard(t.keys.queue(id))).toBe(30);
    expect(sorted(await positions(early, j))).toEqual(range(1, 20));
    expect(sorted(await positions(late, j))).toEqual(range(21, 30));
  });

  test('joins racing the opening are neither lost nor counted twice', async () => {
    const { j, id, opensAt } = await opensSoon();
    const early = newUsers(50);
    await Promise.all(early.map((u) => join(u, j)));
    stillBefore(opensAt);
    await until(opensAt);

    const late = newUsers(25);
    const [placed] = await Promise.all([
      openPreQueue(t.queue, id, opensAt),
      ...early.map((u) => join(u, j)),
      ...late.map((u) => join(u, j)),
    ]);
    expect(placed).toBe(50);
    expect(await t.redis.zcard(t.keys.queue(id))).toBe(75);
    expect(sorted(await positions(early, j))).toEqual(range(1, 50));
    expect(sorted(await positions(late, j))).toEqual(range(51, 75));
  });

  test('places are written only for exactly the users the opener read', async () => {
    const { j, id, opensAt } = await opensSoon();
    const users = newUsers(3);
    for (const u of users) await join(u, j);
    stillBefore(opensAt);
    await until(opensAt);

    const snapshot = (await readPreQueue(t.queue, id, opensAt))!;
    const stranger = newUsers(1)[0]!.toHexString();
    // One missing, one too many, someone else in a place, or someone twice (so
    // another would be left out): refused and nothing changes, so the next
    // round reads again.
    expect(await placePreQueue(t.queue, id, snapshot.slice(1))).toBe(-1);
    expect(await placePreQueue(t.queue, id, [...snapshot, stranger])).toBe(-1);
    expect(await placePreQueue(t.queue, id, [...snapshot.slice(1), stranger])).toBe(-1);
    expect(await placePreQueue(t.queue, id, [snapshot[0]!, ...snapshot.slice(0, 2)])).toBe(-1);
    expect(await t.redis.scard(t.keys.preQueue(id))).toBe(3);
    expect(await t.redis.zcard(t.keys.queue(id))).toBe(0);

    expect(await placePreQueue(t.queue, id, snapshot)).toBe(3);
  });

  test('the admission worker opens the pre-queue when the time comes, then lets people in', async () => {
    const { j, opensAt } = await opensSoon(2500);
    const users = newUsers(5);
    for (const u of users) await join(u, j);
    stillBefore(opensAt - 1500);

    // Rounds run every second: two before opening, then one within a second of it.
    const stop = startAdmissions(t.queue, 10, t.logger);
    try {
      await until(opensAt - 400);
      expect(await states(users, j)).toEqual(Array(5).fill('pre_queue'));
      await until(opensAt + 1500);
      expect(await states(users, j)).toEqual(Array(5).fill('admitted'));
    } finally {
      stop();
    }
  });
});
