import cluster from 'node:cluster';
import { MongoClient, type Db } from 'mongodb';
import pino, { type Logger } from 'pino';
import { createApp } from './app';
import { loadConfig, type Config } from './config';
import { ensureIndexes } from './db';
import { razorpayGateway } from './payments/razorpay';
import { startSweeper } from './sweeper';

// With API_WORKERS = 1, this one process serves HTTP and runs the sweeper.
// With more, the primary runs the sweeper and restarts workers, and the workers
// serve HTTP: several cores answer requests, and exactly one sweeper runs.
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL });
  if (config.API_WORKERS === 1) await runSingle(config, logger);
  else if (cluster.isPrimary) await runPrimary(config, logger);
  else await runWorker(config, logger.child({ worker: cluster.worker?.id }));
}

async function connect(config: Config) {
  const client = await MongoClient.connect(config.MONGO_URL);
  return { client, db: client.db(config.MONGO_DB) };
}

function sweep(db: Db, config: Config, logger: Logger) {
  return startSweeper(db, { everyMs: config.SWEEP_EVERY_MS, orphanAfterSeconds: config.ORPHAN_AFTER_SECONDS }, logger);
}

function listen(db: Db, config: Config, logger: Logger) {
  const { RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret } = config;
  const gateway = keyId && keySecret ? razorpayGateway(keyId, keySecret) : undefined;
  if (!gateway) logger.warn('Razorpay keys not set in .env: payment routes answer 503');
  return createApp({ db, config, logger, gateway }).listen(config.PORT, () => {
    logger.info({ port: config.PORT, db: config.MONGO_DB, holdSeconds: config.HOLD_SECONDS }, 'listening');
  });
}

function onShutdown(stop: () => void): void {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function runSingle(config: Config, logger: Logger): Promise<void> {
  const { client, db } = await connect(config);
  await ensureIndexes(db);
  const stopSweeper = sweep(db, config, logger);
  const server = listen(db, config, logger);
  onShutdown(() => {
    logger.info('shutting down');
    stopSweeper();
    server.close(() => void client.close());
  });
}

async function runPrimary(config: Config, logger: Logger): Promise<void> {
  // On Windows Node leaves spreading connections to the OS, which its docs warn
  // is very uneven. Round robin from the primary spreads them evenly; with
  // keep-alive clients it only hands over each new connection, not each request.
  cluster.schedulingPolicy = cluster.SCHED_RR;

  const { client, db } = await connect(config);
  await ensureIndexes(db);
  const stopSweeper = sweep(db, config, logger);

  let stopping = false;
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return;
    logger.warn({ pid: worker.process.pid, code, signal }, 'worker died, starting another');
    cluster.fork();
  });
  for (let i = 0; i < config.API_WORKERS; i++) cluster.fork();
  logger.info({ workers: config.API_WORKERS }, 'primary started');

  onShutdown(() => {
    logger.info('shutting down');
    stopping = true;
    stopSweeper();
    for (const worker of Object.values(cluster.workers ?? {})) worker?.kill();
    void client.close();
  });
}

async function runWorker(config: Config, logger: Logger): Promise<void> {
  const { client, db } = await connect(config);
  const server = listen(db, config, logger);
  onShutdown(() => server.close(() => void client.close()));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
