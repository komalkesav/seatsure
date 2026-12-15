// Times the opening of a timed rush (stage 8) with a big pre-queue, using the
// API's own functions: read the pre-queue (one Lua script), sort and shuffle
// in Node, then place everyone (one Lua script). Redis runs one script at a
// time and answers nobody else meanwhile, so a second connection sends PING in
// a loop; the slowest PING sent while a script ran shows how long Redis stood
// still for everyone else.
//
// Keys use a throwaway prefix and are deleted after each round.
// Usage: npx tsx scripts/opener-bench.ts [--sizes 10000,50000,200000] [--repeats 3] [--out file.json]
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ObjectId } from 'mongodb';
import { placePreQueue, readPreQueue, shuffle, type QueueDeps } from '../api/src/queue';
import { createRedis, redisKeys } from '../api/src/redis';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
}

async function main(): Promise<void> {
  const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
  const sizes = arg('--sizes', '10000,50000,200000').split(',').map(Number);
  const repeats = Number(arg('--repeats', '3'));
  const out = arg('--out', '');

  const redis = createRedis(url);
  const pinger = createRedis(url);
  await Promise.all([redis.connect(), pinger.connect()]);
  const server = (await redis.info('server')).match(/(memurai_version|redis_version):(\S+)/)?.slice(1).join(' ');

  const rounds = [];
  try {
    for (const size of sizes) {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        const prefix = `seatsure_bench:${Date.now()}:`;
        const keys = redisKeys(prefix);
        const q: QueueDeps = { redis, keys, journey: async () => null };
        const journeyId = new ObjectId().toHexString();

        // As joins before opening leave it: the pre-queue set and the list of pre-queues.
        for (let i = 0; i < size; i += 10_000) {
          const members = Array.from({ length: Math.min(10_000, size - i) }, (_, k) => (i + k).toString(16).padStart(24, '0'));
          await redis.sadd(keys.preQueue(journeyId), ...members);
        }
        await redis.sadd(keys.preQueues(), journeyId);

        const pings: { sentAt: number; ms: number }[] = [];
        let stop = false;
        const pinging = (async () => {
          while (!stop) {
            const sentAt = performance.now();
            await pinger.ping();
            pings.push({ sentAt, ms: performance.now() - sentAt });
          }
        })();
        await sleep(200);

        const t0 = performance.now();
        const users = await readPreQueue(q, journeyId, 0);
        const t1 = performance.now();
        const order = shuffle((users ?? []).sort());
        const t2 = performance.now();
        const placed = await placePreQueue(q, journeyId, order);
        const t3 = performance.now();

        await sleep(200);
        stop = true;
        await pinging;
        // Only PINGs sent while a script ran: during the shuffle Node itself is busy and sends none.
        const slowest = (from: number, to: number) => Math.max(0, ...pings.filter((p) => p.sentAt >= from && p.sentAt < to).map((p) => p.ms));
        const before = pings.filter((p) => p.sentAt < t0).map((p) => p.ms);
        const round = (ms: number) => Math.round(ms * 10) / 10;
        rounds.push({
          size,
          repeat,
          placed,
          readMs: round(t1 - t0),
          sortAndShuffleMs: round(t2 - t1),
          placeMs: round(t3 - t2),
          totalMs: round(t3 - t0),
          slowestPingDuringReadMs: round(slowest(t0, t1)),
          slowestPingDuringPlaceMs: round(slowest(t2, t3)),
          slowestPingBeforeMs: round(Math.max(0, ...before)),
        });
        console.log(JSON.stringify(rounds.at(-1)));

        let cursor = '0';
        do {
          const [next, found] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
          cursor = next;
          if (found.length > 0) await redis.unlink(...found);
        } while (cursor !== '0');
      }
    }
  } finally {
    redis.disconnect();
    pinger.disconnect();
  }

  const report = { what: 'opener-bench', at: new Date().toISOString(), node: process.version, redis: server, sizes, repeats, rounds };
  if (out) writeFileSync(out, JSON.stringify(report, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
