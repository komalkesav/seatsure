import type { Redis } from 'ioredis';
import type { Db, ObjectId } from 'mongodb';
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
// How long a journey's rush flag is trusted from memory.
const RUSH_CACHE_MS = 5000;

export type QueueStatus =
  | { state: 'admitted'; admitExpiresInSeconds: number }
  | { state: 'waiting'; position: number } // 1 is next in
  | { state: 'not_in_queue' };

export interface QueueDeps {
  redis: Redis;
  keys: RedisKeys;
  isRush(journeyId: ObjectId): Promise<boolean | null>; // null: no such journey
}

export function queueDeps(db: Db, redis: Redis, keys: RedisKeys): QueueDeps {
  const { journeys } = collections(db);
  const cache = new Map<string, { rush: boolean | null; at: number }>();
  return {
    redis,
    keys,
    // Asked on every booking request, so kept in memory: a request that will be
    // turned away should not cost a database read.
    async isRush(journeyId) {
      const id = journeyId.toHexString();
      const hit = cache.get(id);
      if (hit && Date.now() - hit.at < RUSH_CACHE_MS) return hit.rush;
      const journey = await journeys.findOne({ _id: journeyId }, { projection: { rush: 1 } });
      if (cache.size > 10_000) cache.clear(); // made-up ids must not grow it without end
      cache.set(id, { rush: journey ? journey.rush : null, at: Date.now() });
      return journey ? journey.rush : null;
    },
  };
}

// Scripts answer {kind, value}: {1, ms of admission left}, {0, rank}, or {2, 0}.
function toStatus(reply: unknown): QueueStatus {
  const [kind, value] = reply as [number, number];
  if (kind === 1) return { state: 'admitted', admitExpiresInSeconds: Math.ceil(value / 1000) };
  if (kind === 0) return { state: 'waiting', position: value + 1 };
  return { state: 'not_in_queue' };
}

// KEYS: queue, seq, alive, admit, queues. ARGV: user, journey, alive seconds.
// The arrival number and the add happen in one script, so a user is in the
// queue once, and two users never share a number.
const JOIN = new LuaScript(`
local ttl = redis.call('PTTL', KEYS[4])
if ttl > 0 then return {1, ttl} end
redis.call('SET', KEYS[3], '1', 'EX', ARGV[3])
local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if not rank then
  redis.call('ZADD', KEYS[1], 'NX', redis.call('INCR', KEYS[2]), ARGV[1])
  redis.call('SADD', KEYS[5], ARGV[2])
  rank = redis.call('ZRANK', KEYS[1], ARGV[1])
end
return {0, rank}
`);

// KEYS: queue, alive, admit. ARGV: user, alive seconds (0: only look).
const STATUS = new LuaScript(`
local ttl = redis.call('PTTL', KEYS[3])
if ttl > 0 then return {1, ttl} end
local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if not rank then return {2, 0} end
if tonumber(ARGV[2]) > 0 then redis.call('SET', KEYS[2], '1', 'EX', ARGV[2]) end
return {0, rank}
`);

// KEYS: queue, queues, alive key prefix, admit key prefix.
// ARGV: journey, most to admit, admit seconds, most entries to look at.
// Pop and admit in one script, so a crash can never pop a user without
// admitting them. Users whose heartbeat ran out are dropped without using a
// place. (Keys built from prefixes are fine on one Redis; a Redis Cluster
// would need them declared.)
const ADMIT = new LuaScript(`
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

export async function joinQueue(q: QueueDeps, journeyId: string, userId: string): Promise<QueueStatus> {
  const { keys } = q;
  const reply = await JOIN.run(
    q.redis,
    [keys.queue(journeyId), keys.seq(journeyId), keys.alive(journeyId, userId), keys.admit(journeyId, userId), keys.queues()],
    [userId, journeyId, ALIVE_SECONDS],
  );
  return toStatus(reply);
}

// With heartbeat on (the page's status check), it also keeps the user's place.
export async function queueStatus(q: QueueDeps, journeyId: string, userId: string, heartbeat: boolean): Promise<QueueStatus> {
  const { keys } = q;
  const reply = await STATUS.run(
    q.redis,
    [keys.queue(journeyId), keys.alive(journeyId, userId), keys.admit(journeyId, userId)],
    [userId, heartbeat ? ALIVE_SECONDS : 0],
  );
  return toStatus(reply);
}

export async function admitOnce(q: QueueDeps, journeyId: string, max: number): Promise<{ admitted: number; skipped: number }> {
  const { keys } = q;
  const reply = await ADMIT.run(
    q.redis,
    [keys.queue(journeyId), keys.queues(), keys.alive(journeyId, ''), keys.admit(journeyId, '')],
    // Looking at dead entries is cheap, but bounded so one round stays short.
    [journeyId, max, ADMIT_SECONDS, Math.max(1000, max * 10)],
  );
  const [admitted, skipped] = reply as [number, number];
  return { admitted, skipped };
}

// One round a second, each letting in up to perSecond users per rush journey.
// The next round is scheduled only when this one ends, so rounds never overlap
// and never come faster than one a second. Runs where the sweeper runs: once.
export function startAdmissions(q: QueueDeps, perSecond: number, logger: Logger): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const round = async () => {
    try {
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
