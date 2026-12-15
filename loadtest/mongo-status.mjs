// MongoDB's own counters, read before and after a run (stage 8): operations,
// documents, index keys and documents examined, and write conflicts (two
// writes to one document at once; MongoDB retries the loser itself, so they
// cost time without any error reaching the API).
//
//   node loadtest/mongo-status.mjs     prints JSON
import { MongoClient } from 'mongodb';

const client = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://127.0.0.1:27017/?replicaSet=rs0');
try {
  const s = await client.db('admin').command({ serverStatus: 1 });
  const op = s.metrics?.operation ?? {};
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      version: s.version,
      opcounters: s.opcounters,
      writeConflicts: op.writeConflicts ?? null,
      documents: s.metrics?.document ?? null,
      scannedKeys: s.metrics?.queryExecutor?.scanned ?? null,
      scannedObjects: s.metrics?.queryExecutor?.scannedObjects ?? null,
      connections: { current: s.connections?.current, totalCreated: s.connections?.totalCreated },
    }),
  );
} finally {
  await client.close();
}
