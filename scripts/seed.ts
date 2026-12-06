// Seeds one journey with 1,000 seats and prints its id on stdout.
// --reset drops the database first, and only on a local server.
// --rush turns the waiting queue on for it; --opens-in <seconds> (with --rush)
// gives it a timed opening, with joins before then shuffled at opening (stage 5b).
import { MongoClient } from 'mongodb';
import { ensureIndexes } from '../api/src/db';
import { seedJourney } from '../api/src/seed';

async function main(): Promise<void> {
  const url = process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
  const dbName = process.env.MONGO_DB ?? 'seatsure';
  const reset = process.argv.includes('--reset');

  const client = await MongoClient.connect(url);
  try {
    const db = client.db(dbName);
    if (reset) {
      const host = new URL(url).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`refusing to drop a database on ${host}`);
      await db.dropDatabase();
      console.error(`dropped ${dbName}`);
    }
    await ensureIndexes(db);
    const rush = process.argv.includes('--rush');
    const at = process.argv.indexOf('--opens-in');
    const opensIn = at === -1 ? undefined : Number(process.argv[at + 1]);
    if (opensIn !== undefined && (!rush || !(opensIn > 0))) throw new Error('--opens-in needs --rush and a number of seconds');
    const opensAt = opensIn === undefined ? undefined : new Date(Date.now() + opensIn * 1000);
    const journeyId = await seedJourney(db, { rush, opensAt });
    if (opensAt) console.error(`opens at ${opensAt.toISOString()}`);
    console.error(`seeded ${rush ? 'a rush' : 'a'} journey with 1,000 seats in ${dbName}`);
    console.log(journeyId.toHexString());
  } finally {
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
