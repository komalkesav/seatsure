import { MongoClient } from 'mongodb';
import pino from 'pino';
import { createApp } from './app';
import { loadConfig } from './config';
import { ensureIndexes } from './db';
import { startSweeper } from './sweeper';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL });

  const client = await MongoClient.connect(config.MONGO_URL);
  const db = client.db(config.MONGO_DB);
  await ensureIndexes(db);

  const stopSweeper = startSweeper(db, { everyMs: config.SWEEP_EVERY_MS, orphanAfterSeconds: config.ORPHAN_AFTER_SECONDS }, logger);
  const server = createApp({ db, config, logger }).listen(config.PORT, () => {
    logger.info({ port: config.PORT, db: config.MONGO_DB, holdSeconds: config.HOLD_SECONDS }, 'listening');
  });

  const shutdown = () => {
    logger.info('shutting down');
    stopSweeper();
    server.close(() => void client.close());
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
