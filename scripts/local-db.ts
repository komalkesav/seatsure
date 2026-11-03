// Stand-in for the docker-compose MongoDB while Docker is not installed:
// a real mongod (downloaded by mongodb-memory-server) as a one-node replica
// set on 127.0.0.1:27017, matching MONGO_URL in .env.example.
// Its data lives in a temporary folder and is thrown away when it stops.
import { MongoMemoryReplSet } from 'mongodb-memory-server';

async function main(): Promise<void> {
  const port = Number(process.env.LOCAL_DB_PORT ?? 27017);
  const replSet = await MongoMemoryReplSet.create({
    replSet: { name: 'rs0', count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ port }],
  });
  console.log(`MongoDB replica set ready at ${replSet.getUri()}`);
  console.log('Data is thrown away when this stops. Press Ctrl+C to stop.');

  const stop = async () => {
    await replSet.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
