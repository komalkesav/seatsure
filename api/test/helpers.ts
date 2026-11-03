import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import * as os from 'node:os';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app';
import { signToken } from '../src/auth';
import type { Config } from '../src/config';
import { collections, ensureIndexes } from '../src/db';
import { FakeGateway } from './fake-gateway';

export interface TestContext {
  db: Db;
  config: Config;
  server: Server;
  gateway: FakeGateway;
  c: ReturnType<typeof collections>;
  close(): Promise<void>;
}

export async function startTestApp(name: string): Promise<TestContext> {
  const url = process.env.TEST_MONGO_URL;
  if (!url) throw new Error('TEST_MONGO_URL is not set; run the tests through jest');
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
    RAZORPAY_KEY_ID: 'rzp_test_fake',
    RAZORPAY_KEY_SECRET: 'test-key-secret',
    RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret',
  };
  const gateway = new FakeGateway();
  const server = createApp({ db, config, logger: pino({ level: 'silent' }), gateway }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    db,
    config,
    server,
    gateway,
    c: collections(db),
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await db.dropDatabase();
      await client.close();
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

export function asUser(t: TestContext, userId: ObjectId) {
  const auth = `Bearer ${signToken(userId, t.config.JWT_SECRET)}`;
  return {
    get: (path: string) => request(t.server).get(path).set('Authorization', auth),
    post: (path: string) => request(t.server).post(path).set('Authorization', auth),
  };
}

export const newUsers = (n: number) => Array.from({ length: n }, () => new ObjectId());
