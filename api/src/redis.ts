import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';

// Redis holds the waiting queue, admissions, rate limit buckets and the
// sold-out shortcut. It never decides who owns a seat; MongoDB does.
export function createRedis(url: string): Redis {
  return new Redis(url, {
    // Connect when asked (server start, or a test that needs Redis).
    lazyConnect: true,
    // Fail at once instead of queueing commands while disconnected: with Redis
    // down, a request should get its answer now, not wait for a reconnect.
    enableOfflineQueue: false,
    commandTimeout: 1000,
    connectTimeout: 2000,
  });
}

export function redisKeys(prefix: string) {
  return {
    queues: () => `${prefix}queues`, // journeys whose queue is not empty
    queue: (j: string) => `${prefix}queue:${j}`, // sorted set: user id by arrival number
    seq: (j: string) => `${prefix}queue:${j}:seq`,
    alive: (j: string, u: string) => `${prefix}queue:${j}:alive:${u}`,
    admit: (j: string, u: string) => `${prefix}admit:${j}:${u}`,
    bucket: (rule: string, id: string) => `${prefix}rl:${rule}:${id}`,
    soldOut: (j: string, cls: string) => `${prefix}soldout:${j}:${cls}`,
    claims: (j: string) => `${prefix}claims:${j}:`, // + a second of Redis's clock
    preQueue: (j: string) => `${prefix}prequeue:${j}`, // set: users who joined before opensAt
    preQueues: () => `${prefix}prequeues`, // journeys with a pre-queue still to open
  };
}

export type RedisKeys = ReturnType<typeof redisKeys>;

// A Lua script run by its hash, sent in full only when Redis has not seen it
// yet. Redis runs a script without interleaving other commands, which is what
// makes each check-and-update below atomic.
export class LuaScript {
  private readonly sha: string;

  constructor(private readonly lua: string) {
    this.sha = createHash('sha1').update(lua).digest('hex');
  }

  async run(redis: Redis, keys: string[], args: (string | number)[]): Promise<unknown> {
    // One array, not spread into the call: opening a pre-queue passes every
    // user in it, and a spread of that many arguments can overflow the stack.
    const all = [...keys, ...args.map(String)];
    try {
      return await redis.evalsha(this.sha, keys.length, all);
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith('NOSCRIPT')) throw err;
      return redis.eval(this.lua, keys.length, all);
    }
  }
}
