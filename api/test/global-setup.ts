import { MongoMemoryReplSet } from 'mongodb-memory-server';

// One real replica set for the whole run (a mocked database cannot show a race).
// Each test file gets its own database on it.
export default async function globalSetup(): Promise<void> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  (globalThis as { __REPLSET__?: MongoMemoryReplSet }).__REPLSET__ = replSet;
  process.env.TEST_MONGO_URL = replSet.getUri();
}
