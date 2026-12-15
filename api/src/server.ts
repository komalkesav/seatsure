import cluster from 'node:cluster';
import type { Redis } from 'ioredis';
import { MongoClient, type Db } from 'mongodb';
import pino, { type Logger } from 'pino';
import { createApp } from './app';
import { loadConfig, type Config } from './config';
import { ensureIndexes } from './db';
import { startLive } from './live';
import { FakeGateway } from './payments/fake';
import type { PaymentGateway } from './payments/gateway';
import { razorpayGateway } from './payments/razorpay';
import { queueDeps, startAdmissions, type QueueDeps } from './queue';
import { createRedis, redisKeys } from './redis';
import { startSweeper } from './sweeper';

// With API_WORKERS = 1, this one process serves HTTP and runs the sweeper and
// the admission worker. With more, the primary runs those two and restarts
// workers, and the workers serve HTTP: several cores answer requests, and
// exactly one sweeper and one admission worker run.
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL });
  if (config.API_WORKERS === 1) await runSingle(config, logger);
  else if (cluster.isPrimary) await runPrimary(config, logger);
  else await runWorker(config, logger.child({ worker: cluster.worker?.id }));
}

async function connect(config: Config, logger: Logger) {
  const client = await MongoClient.connect(config.MONGO_URL);
  const db = client.db(config.MONGO_DB);
  const redis = createRedis(config.REDIS_URL);
  redis.on('error', (err: Error) => logger.warn({ err: err.message }, 'redis error'));
  // Start without Redis rather than not at all: bookings outside a rush stay
  // correct without it, and ioredis keeps trying to connect.
  await redis.connect().catch(() => logger.warn({ url: config.REDIS_URL }, 'Redis not reachable: rush routes answer 503 until it is'));
  const queue = queueDeps(db, redis, redisKeys(config.REDIS_PREFIX));
  return { client, db, redis, queue };
}

function background(db: Db, queue: QueueDeps, config: Config, logger: Logger): () => void {
  const stopSweeper = startSweeper(
    db,
    { everyMs: config.SWEEP_EVERY_MS, orphanAfterSeconds: config.ORPHAN_AFTER_SECONDS, payWindowSeconds: config.PAY_WINDOW_SECONDS },
    logger,
  );
  const stopAdmissions = startAdmissions(queue, config.ADMIT_PER_SECOND, logger);
  return () => {
    stopSweeper();
    stopAdmissions();
  };
}

function pickGateway(config: Config, logger: Logger): PaymentGateway | undefined {
  if (config.PAYMENTS === 'fake') {
    logger.warn('PAYMENTS=fake: an in-memory gateway stands in for Razorpay, for load tests only; no money moves');
    return new FakeGateway();
  }
  const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = config;
  if (keyId && keySecret) return razorpayGateway(keyId, keySecret);
  logger.warn('Razorpay keys not set in .env: payment routes answer 503');
  return undefined;
}

function listen(db: Db, redis: Redis, queue: QueueDeps, config: Config, logger: Logger) {
  const gateway = pickGateway(config, logger);
  return createApp({ db, config, logger, gateway, redis, keys: queue.keys, queue }).listen(config.PORT, () => {
    logger.info(
      { port: config.PORT, db: config.MONGO_DB, holdSeconds: config.HOLD_SECONDS, admitPerSecond: config.ADMIT_PER_SECOND, rateLimits: config.RATE_LIMITS, payments: config.PAYMENTS, live: config.LIVE_UPDATES },
      'listening',
    );
  });
}

function onShutdown(stop: () => void): void {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function runSingle(config: Config, logger: Logger): Promise<void> {
  const { client, db, redis, queue } = await connect(config, logger);
  await ensureIndexes(db);
  const stopBackground = background(db, queue, config, logger);
  const server = listen(db, redis, queue, config, logger);
  // Socket.io runs only in a single process: with several, each would send
  // its own batches (MICRO_DESIGN section 9).
  const live = config.LIVE_UPDATES === 'on' ? startLive(server, { db, secret: config.JWT_SECRET, flushMs: config.LIVE_FLUSH_MS, logger }) : undefined;
  if (!live) logger.warn('LIVE_UPDATES=off: seat maps get no live updates');
  onShutdown(() => {
    logger.info('shutting down');
    stopBackground();
    // live.close() closes the sockets and then the HTTP server.
    const closed = live ? live.close() : new Promise<void>((resolve) => server.close(() => resolve()));
    void closed.then(() => {
      void client.close();
      redis.disconnect();
    });
  });
}

async function runPrimary(config: Config, logger: Logger): Promise<void> {
  // On Windows Node leaves spreading connections to the OS, which its docs warn
  // is very uneven. Round robin from the primary spreads them evenly; with
  // keep-alive clients it only hands over each new connection, not each request.
  cluster.schedulingPolicy = cluster.SCHED_RR;

  const { client, db, redis, queue } = await connect(config, logger);
  await ensureIndexes(db);
  const stopBackground = background(db, queue, config, logger);

  let stopping = false;
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return;
    logger.warn({ pid: worker.process.pid, code, signal }, 'worker died, starting another');
    cluster.fork();
  });
  for (let i = 0; i < config.API_WORKERS; i++) cluster.fork();
  logger.info({ workers: config.API_WORKERS }, 'primary started');
  logger.warn('live seat updates are off with API_WORKERS above 1: they need sticky sessions and the Socket.io Redis adapter');

  onShutdown(() => {
    logger.info('shutting down');
    stopping = true;
    stopBackground();
    for (const worker of Object.values(cluster.workers ?? {})) worker?.kill();
    void client.close();
    redis.disconnect();
  });
}

async function runWorker(config: Config, logger: Logger): Promise<void> {
  const { client, db, redis, queue } = await connect(config, logger);
  const server = listen(db, redis, queue, config, logger);
  onShutdown(() =>
    server.close(() => {
      void client.close();
      redis.disconnect();
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
