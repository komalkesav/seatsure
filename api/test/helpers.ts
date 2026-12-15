import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import * as os from 'node:os';
import type { Redis } from 'ioredis';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import pino, { type Logger } from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth';
import type { Config } from '../src/config';
import { collections, ensureIndexes } from '../src/db';
import { startLive, type Live } from '../src/live';
import { queueDeps, type QueueDeps } from '../src/queue';
import { createRedis, redisKeys, type RedisKeys } from '../src/redis';
import { FakeGateway } from '../src/payments/fake';
import { FakeOtpSender } from './fake-otp';

export interface TestContext {
  db: Db;
  config: Config;
  server: Server;
  gateway: FakeGateway;
  otp: FakeOtpSender;
  redis: Redis;
  keys: RedisKeys;
  queue: QueueDeps;
  logger: Logger;
  c: ReturnType<typeof collections>;
  close(): Promise<void>;
}

export interface TestAppOptions {
  // Connect to Redis first and fail if it is not there (queue and rate limit tests).
  // Other tests run without Redis: with rate limits off and no rush journey,
  // the only Redis use left is the sold-out shortcut, which is skipped when Redis fails.
  redis?: boolean;
  redisUrl?: string;
  rateLimits?: 'on' | 'off';
  admitPerSecond?: number;
  waitlistCapPercent?: number;
  // Socket.io and the change streams behind it (stage 7).
  live?: boolean;
  // 'fake': as PAYMENTS=fake runs it (stage 8), with no Razorpay keys.
  payments?: 'razorpay' | 'fake';
}

export async function startTestApp(name: string, opts: TestAppOptions = {}): Promise<TestContext> {
  const url = process.env.TEST_MONGO_URL;
  if (!url) throw new Error('TEST_MONGO_URL is not set; run the tests through jest');
  // A test that does not ask for Redis gets an address where nothing listens.
  // Given a real one, the client would connect on its first command
  // (lazyConnect), part-way through the test, and from then on the sold-out
  // shortcut would turn users away before they write a booking. Whether it did
  // would depend on the machine's speed: in CI it did, and claim.test.ts counted
  // 40 cancelled bookings instead of 150 (stage 9).
  const realRedis = opts.redisUrl ?? process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
  const redisUrl = opts.redis || opts.redisUrl ? realRedis : 'redis://127.0.0.1:1';
  // The driver loads Node's os module with a dynamic import(), which Jest's
  // sandbox refuses; without it the handshake is empty and the server rejects
  // it. Handing the module over directly avoids the import.
  const client = await MongoClient.connect(url, { runtimeAdapters: { os } });
  const db = client.db(`test_${name}_${Date.now()}`);
  await ensureIndexes(db);

  const config: Config = {
    PORT: 0,
    MONGO_URL: url,
    MONGO_DB: db.databaseName,
    JWT_SECRET: 'test-secret-test-secret-test-secret-42',
    HOLD_SECONDS: 10,
    SWEEP_EVERY_MS: 5000,
    ORPHAN_AFTER_SECONDS: 60,
    LOG_LEVEL: 'silent',
    API_WORKERS: 1,
    PAY_WINDOW_SECONDS: 300,
    PAYMENTS: opts.payments ?? 'razorpay',
    RAZORPAY_KEY_ID: opts.payments === 'fake' ? undefined : 'rzp_test_fake',
    RAZORPAY_KEY_SECRET: opts.payments === 'fake' ? undefined : 'test-key-secret',
    RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret',
    REDIS_URL: redisUrl,
    // Each app has its own keys, so test files running side by side never share a queue or a bucket.
    REDIS_PREFIX: `test:${name}:${Date.now()}:`,
    ADMIT_PER_SECOND: opts.admitPerSecond ?? 250,
    RATE_LIMITS: opts.rateLimits ?? 'off',
    TRUST_PROXY: '',
    WAITLIST_CAP_PERCENT: opts.waitlistCapPercent ?? 25,
    LIVE_FLUSH_MS: 250,
    LIVE_UPDATES: 'on',
  };
  const logger = pino({ level: 'silent' });
  const redis = createRedis(config.REDIS_URL);
  redis.on('error', () => {}); // expected in the Redis-down tests; failures surface as answers
  if (opts.redis) {
    try {
      await redis.connect();
    } catch {
      redis.disconnect();
      throw new Error(`Redis is not reachable at ${redisUrl}. Start Redis (Memurai on Windows) and run the tests again.`);
    }
  }
  const keys = redisKeys(config.REDIS_PREFIX);
  const queue = queueDeps(db, redis, keys);
  const gateway = new FakeGateway();
  const otp = new FakeOtpSender();
  const server = createApp({ db, config, logger, gateway, otpSender: otp, redis, keys, queue }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const live: Live | undefined = opts.live ? startLive(server, { db, secret: config.JWT_SECRET, flushMs: config.LIVE_FLUSH_MS, logger }) : undefined;

  return {
    db,
    config,
    server,
    gateway,
    otp,
    redis,
    keys,
    queue,
    logger,
    c: collections(db),
    async close() {
      if (live) await live.close(); // closes the HTTP server too
      else await new Promise((resolve) => server.close(resolve));
      await db.dropDatabase();
      await client.close();
      if (redis.status === 'ready') {
        const stale = await redis.keys(`${config.REDIS_PREFIX}*`);
        if (stale.length > 0) await redis.del(...stale);
      }
      redis.disconnect();
    },
  };
}

// Sends POST /api/bookings as the given user. Each call is a fresh request
// with its own idempotency key unless one is passed.
export function book(t: TestContext, userId: ObjectId, journeyId: ObjectId, key: string = randomUUID()) {
  return request(t.server)
    .post('/api/bookings')
    .set('Authorization', `Bearer ${signToken(userId, t.config.JWT_SECRET)}`)
    .set('Idempotency-Key', key)
    .send({ journeyId: journeyId.toHexString(), class: 'SL' });
}

// The token says the email is verified unless asked otherwise: joining a queue
// needs that (stage 5b), and most tests are about something else.
export function asUser(t: TestContext, userId: ObjectId, { verified = true } = {}) {
  const auth = `Bearer ${signToken(userId, t.config.JWT_SECRET, verified)}`;
  return {
    get: (path: string) => request(t.server).get(path).set('Authorization', auth),
    post: (path: string) => request(t.server).post(path).set('Authorization', auth),
  };
}

export const newUsers = (n: number) => Array.from({ length: n }, () => new ObjectId());
