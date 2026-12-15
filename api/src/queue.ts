import { randomInt } from 'node:crypto';
import type { Redis } from 'ioredis';
import { ObjectId, type Db } from 'mongodb';
import type { Logger } from 'pino';
import { collections } from './db';
import { HttpError } from './http';
import { LuaScript, type RedisKeys } from './redis';

// A status check keeps a user's place for this long; after it, the admission
// worker treats them as gone (MICRO_DESIGN section 6).
const ALIVE_SECONDS = 30;
// How long an admitted user has to send their booking.
const ADMIT_SECONDS = 120;
// A sold-out answer short-cuts later requests for this long (PERFORMANCE rule 1).
const SOLD_OUT_SECONDS = 3;
// How long a journey's rush flag and opening time are trusted from memory.
const JOURNEY_CACHE_MS = 5000;

export type QueueStatus =
  | { state: 'admitted'; admitExpiresInSeconds: number }
  | { state: 'waiting'; position: number } // 1 is next in
  | { state: 'pre_queue'; opensInSeconds: number } // joined before opening: the place is drawn then
  | { state: 'opening' } // opening time has passed and places are being drawn (about a second)
  | { state: 'not_in_queue' };

// What the queue needs to know about a journey. opensAt is in ms since 1970,
// 0 when the journey has no timed opening (joins go straight into the queue).
export interface QueueJourney {
  rush: boolean;
  opensAt: number;
}

export interface QueueDeps {
  redis: Redis;
  keys: RedisKeys;
  journey(journeyId: ObjectId): Promise<QueueJourney | null>; // null: no such journey
}

export function queueDeps(db: Db, redis: Redis, keys: RedisKeys): QueueDeps {
  const { journeys } = collections(db);
  const cache = new Map<string, { journey: QueueJourney | null; at: number }>();
  return {
    redis,
    keys,
    // Asked on every booking request, so kept in memory: a request that will be
    // turned away should not cost a database read. So a changed opensAt reaches
    // each process within 5 s; it is meant to be set once, before anyone joins.
    async journey(journeyId) {
      const id = journeyId.toHexString();
      const hit = cache.get(id);
      if (hit && Date.now() - hit.at < JOURNEY_CACHE_MS) return hit.journey;
      const doc = await journeys.findOne({ _id: journeyId }, { projection: { rush: 1, opensAt: 1 } });
      const journey = doc ? { rush: doc.rush, opensAt: doc.opensAt?.getTime() ?? 0 } : null;
      if (cache.size > 10_000) cache.clear(); // made-up ids must not grow it without end
      cache.set(id, { journey, at: Date.now() });
      return journey;
    },
  };
}

// Scripts answer {kind, value}: {0, rank}, {1, ms of admission left},
// {2, 0} not in the queue, {3, ms until opening}, {4, 0} places being drawn.
function toStatus(reply: unknown): QueueStatus {
  const [kind, value] = reply as [number, number];
  if (kind === 0) return { state: 'waiting', position: value + 1 };
  if (kind === 1) return { state: 'admitted', admitExpiresInSeconds: Math.ceil(value / 1000) };
  if (kind === 3) return { state: 'pre_queue', opensInSeconds: Math.ceil(value / 1000) };
  if (kind === 4) return { state: 'opening' };
  return { state: 'not_in_queue' };
}

// Redis's clock in ms. Every "has it opened yet?" is asked of this one clock,
// so API processes whose own clocks drift still agree on the moment.
const NOW_MS = `local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)`;

// KEYS: queue, seq, alive, admit, queues, pre-queue, pre-queues.
// ARGV: user, journey, alive seconds, opensAt in ms (0: no timed opening).
// The arrival number and the add happen in one script, so a user is in the
// queue once, and two users never share a number.
// Timed opening (stage 5b): before opensAt a join goes into the pre-queue set.
// From opensAt on, nothing is added to it, so the opener reads a set that can
// no longer change. A pre-queue user who joins while the places are being
// drawn is not added again; anyone else gets the next arrival number, which
// counts up from 1, behind the drawn places (-n to -1).
const JOIN = new LuaScript(`
local ttl = redis.call('PTTL', KEYS[4])
if ttl > 0 then return {1, ttl} end
redis.call('SET', KEYS[3], '1', 'EX', ARGV[3])
local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if rank then return {0, rank} end
${NOW_MS}
if now < tonumber(ARGV[4]) then
  redis.call('SADD', KEYS[6], ARGV[1])
  redis.call('SADD', KEYS[7], ARGV[2])
  return {3, tonumber(ARGV[4]) - now}
end
if redis.call('SISMEMBER', KEYS[6], ARGV[1]) == 1 then return {4, 0} end
redis.call('ZADD', KEYS[1], 'NX', redis.call('INCR', KEYS[2]), ARGV[1])
redis.call('SADD', KEYS[5], ARGV[2])
return {0, redis.call('ZRANK', KEYS[1], ARGV[1])}
`);

// KEYS: queue, alive, admit, pre-queue. ARGV: user, alive seconds (0: only look), opensAt in ms.
const STATUS = new LuaScript(`
local ttl = redis.call('PTTL', KEYS[3])
if ttl > 0 then return {1, ttl} end
local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if not rank and redis.call('SISMEMBER', KEYS[4], ARGV[1]) == 0 then return {2, 0} end
if tonumber(ARGV[2]) > 0 then redis.call('SET', KEYS[2], '1', 'EX', ARGV[2]) end
if rank then return {0, rank} end
${NOW_MS}
if now < tonumber(ARGV[3]) then return {3, tonumber(ARGV[3]) - now} end
return {4, 0}
`);

// KEYS: queue, queues, alive key prefix, admit key prefix, pre-queue.
// ARGV: journey, most to admit, admit seconds, most entries to look at.
// Pop and admit in one script, so a crash can never pop a user without
// admitting them. Users whose heartbeat ran out are dropped without using a
// place. While a pre-queue still waits for its places, nobody is let in:
// someone who came after opening must not get in ahead of it. (Keys built
// from prefixes are fine on one Redis; a Redis Cluster would need them declared.)
const ADMIT = new LuaScript(`
if redis.call('EXISTS', KEYS[5]) == 1 then return {0, 0} end
local admitted, skipped = 0, 0
while admitted < tonumber(ARGV[2]) and admitted + skipped < tonumber(ARGV[4]) do
  local head = redis.call('ZPOPMIN', KEYS[1])
  if #head == 0 then break end
  if redis.call('EXISTS', KEYS[3] .. head[1]) == 1 then
    redis.call('SET', KEYS[4] .. head[1], '1', 'EX', ARGV[3])
    admitted = admitted + 1
  else
    skipped = skipped + 1
  end
end
if redis.call('EXISTS', KEYS[1]) == 0 then redis.call('SREM', KEYS[2], ARGV[1]) end
return {admitted, skipped}
`);

export async function joinQueue(q: QueueDeps, journeyId: string, userId: string, opensAt: number): Promise<QueueStatus> {
  const { keys } = q;
  const reply = await JOIN.run(
    q.redis,
    [
      keys.queue(journeyId),
      keys.seq(journeyId),
      keys.alive(journeyId, userId),
      keys.admit(journeyId, userId),
      keys.queues(),
      keys.preQueue(journeyId),
      keys.preQueues(),
    ],
    [userId, journeyId, ALIVE_SECONDS, opensAt],
  );
  return toStatus(reply);
}

// With heartbeat on (the page's status check), it also keeps the user's place.
export async function queueStatus(
  q: QueueDeps,
  journeyId: string,
  userId: string,
  heartbeat: boolean,
  opensAt: number,
): Promise<QueueStatus> {
  const { keys } = q;
  const reply = await STATUS.run(
    q.redis,
    [keys.queue(journeyId), keys.alive(journeyId, userId), keys.admit(journeyId, userId), keys.preQueue(journeyId)],
    [userId, heartbeat ? ALIVE_SECONDS : 0, opensAt],
  );
  return toStatus(reply);
}

export async function admitOnce(q: QueueDeps, journeyId: string, max: number): Promise<{ admitted: number; skipped: number }> {
  const { keys } = q;
  const reply = await ADMIT.run(
    q.redis,
    [keys.queue(journeyId), keys.queues(), keys.alive(journeyId, ''), keys.admit(journeyId, ''), keys.preQueue(journeyId)],
    // Looking at dead entries is cheap, but bounded so one round stays short.
    [journeyId, max, ADMIT_SECONDS, Math.max(1000, max * 10)],
  );
  const [admitted, skipped] = reply as [number, number];
  return { admitted, skipped };
}

// Fisher-Yates: walk from the end, swapping each item with one at or before
// it, picked at random. Every order is equally likely when each pick is
// uniform from 0 to i (inclusive). crypto.randomInt is uniform and not
// predictable from earlier picks, unlike Math.random. Tests pass a fixed source.
export function shuffle<T>(items: readonly T[], pick: (max: number) => number = (max) => randomInt(max)): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// KEYS: pre-queue, pre-queues. ARGV: journey, opensAt in ms.
// Nothing (nil) before opening. From opening on, the whole pre-queue, which no
// join adds to any more. An empty one is forgotten.
const READ_PRE_QUEUE = new LuaScript(`
${NOW_MS}
if now < tonumber(ARGV[2]) then return false end
local users = redis.call('SMEMBERS', KEYS[1])
if #users == 0 then redis.call('SREM', KEYS[2], ARGV[1]) end
return users
`);

// KEYS: pre-queue, queue, queues, pre-queues. ARGV: journey, then the users in drawn order.
// Only if the users are exactly the pre-queue (no one missing, extra or twice):
// give them places -n to -1 in that order and delete the pre-queue, all in one
// step. Otherwise -1 and nothing changes.
const PLACE_PRE_QUEUE = new LuaScript(`
local n = #ARGV - 1
if redis.call('SCARD', KEYS[1]) ~= n then return -1 end
local seen = {}
for i = 2, #ARGV do
  if seen[ARGV[i]] or redis.call('SISMEMBER', KEYS[1], ARGV[i]) == 0 then return -1 end
  seen[ARGV[i]] = true
end
for i = 2, #ARGV do
  redis.call('ZADD', KEYS[2], 'NX', i - 2 - n, ARGV[i])
end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[4], ARGV[1])
if n > 0 then redis.call('SADD', KEYS[3], ARGV[1]) end
return n
`);

// The pre-queue once opensAt has passed (by Redis's clock), or null before.
export async function readPreQueue(q: QueueDeps, journeyId: string, opensAt: number): Promise<string[] | null> {
  const { keys } = q;
  return (await READ_PRE_QUEUE.run(q.redis, [keys.preQueue(journeyId), keys.preQueues()], [journeyId, opensAt])) as string[] | null;
}

// Number placed, or -1 when the pre-queue is not exactly `order`.
export async function placePreQueue(q: QueueDeps, journeyId: string, order: string[]): Promise<number> {
  const { keys } = q;
  return (await PLACE_PRE_QUEUE.run(
    q.redis,
    [keys.preQueue(journeyId), keys.queue(journeyId), keys.queues(), keys.preQueues()],
    [journeyId, ...order],
  )) as number;
}

// Read, shuffle in this process, write. The shuffle is in Node, not Lua, to use
// crypto.randomInt. A crash before the write changes nothing: the next round
// reads the same pre-queue and draws again. Answers the number placed, 0 when
// none are left to place, null before opening, -1 when the write was refused.
export async function openPreQueue(
  q: QueueDeps,
  journeyId: string,
  opensAt: number,
  pick?: (max: number) => number,
): Promise<number | null> {
  const users = await readPreQueue(q, journeyId, opensAt);
  if (users === null) return null;
  if (users.length === 0) return 0;
  // Sorted first: Redis returns a set in no set order, and with a fixed pick
  // a test then knows the order to expect.
  return placePreQueue(q, journeyId, shuffle(users.sort(), pick));
}

// One round a second: first open any pre-queue whose time has come, then let
// in up to perSecond users per rush journey. The next round is scheduled only
// when this one ends, so rounds never overlap and never come faster than one a
// second. Runs where the sweeper runs: once.
export function startAdmissions(q: QueueDeps, perSecond: number, logger: Logger): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const round = async () => {
    try {
      for (const journeyId of await q.redis.smembers(q.keys.preQueues())) {
        const journey = await q.journey(new ObjectId(journeyId));
        const started = performance.now();
        const placed = await openPreQueue(q, journeyId, journey?.opensAt ?? 0);
        // ms: read, shuffle and write together; Redis answers nobody else during the write (stage 8 measures it).
        const ms = Math.round(performance.now() - started);
        if (placed) logger.info({ journeyId, placed, ms }, placed > 0 ? 'pre-queue opened' : 'pre-queue changed while drawing; next round tries again');
      }
      for (const journeyId of await q.redis.smembers(q.keys.queues())) {
        const out = await admitOnce(q, journeyId, perSecond);
        if (out.admitted || out.skipped) logger.info({ journeyId, ...out }, 'admissions');
      }
    } catch (err) {
      logger.error({ err }, 'admission round failed');
    }
    if (!stopped) timer = setTimeout(() => void round(), 1000);
  };
  timer = setTimeout(() => void round(), 1000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// KEYS: the journey's claim counter prefix. ARGV: most claims a second.
// A counter per second of Redis's clock: answers 1 while this second still
// has room. Kept 2 s, so the next second starts from zero.
const CLAIM_SLOT = new LuaScript(`
local key = KEYS[1] .. redis.call('TIME')[1]
local n = redis.call('INCR', key)
if n == 1 then redis.call('EXPIRE', key, 2) end
if n <= tonumber(ARGV[1]) then return 1 end
return 0
`);

// Admission alone keeps claims under the rate only on average: users learn
// they were let in at their next check-in, 3 to 5 s later, so several rounds
// can book in the same second (RESULTS-stage5.md, busiest second 2.4 times
// the rate). This caps every second at the rate the claim was sized for.
export async function takeClaimSlot(q: QueueDeps, journeyId: string, perSecond: number): Promise<boolean> {
  return (await CLAIM_SLOT.run(q.redis, [q.keys.claims(journeyId)], [perSecond])) === 1;
}

// The queue has no fallback: without Redis nobody can be let in fairly, so
// rush routes answer 503 (ARCHITECTURE, failure cases).
export async function orUnavailable<T>(work: Promise<T>, logger: Logger): Promise<T> {
  try {
    return await work;
  } catch (err) {
    logger.warn({ err }, 'redis unavailable');
    throw new HttpError(503, 'queue_unavailable');
  }
}

// The sold-out flag is only a shortcut; MongoDB stays the authority. Without
// Redis the check is skipped and the claim answers as before.
export async function isSoldOut(q: QueueDeps, journeyId: string, cls: string): Promise<boolean> {
  try {
    return (await q.redis.exists(q.keys.soldOut(journeyId, cls))) === 1;
  } catch {
    return false;
  }
}

export async function markSoldOut(q: QueueDeps, journeyId: string, cls: string): Promise<void> {
  await q.redis.set(q.keys.soldOut(journeyId, cls), '1', 'EX', SOLD_OUT_SECONDS).catch(() => undefined);
}

// A seat came back (cancel). Expired holds freed by the sweeper do not clear
// it; there the flag simply runs out within SOLD_OUT_SECONDS.
export async function clearSoldOut(q: QueueDeps, journeyId: string, cls: string): Promise<void> {
  await q.redis.del(q.keys.soldOut(journeyId, cls)).catch(() => undefined);
}
