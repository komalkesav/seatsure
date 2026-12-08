// Seeds one journey with 1,000 seats and prints its id on stdout.
// --reset drops the database first, and only on a local server.
// --rush turns the waiting queue on for it; --opens-in <seconds> (with --rush)
// gives it a timed opening, with joins before then shuffled at opening (stage 5b).
// --coaches <n> --per-coach <n> change the size (default 10 of 100), for
// example a small train to try the waitlist on (stage 7).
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
    const count = (flag: string, fallback: number) => {
      const i = process.argv.indexOf(flag);
      if (i === -1) return fallback;
      const n = Number(process.argv[i + 1]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a whole number above 0`);
      return n;
    };
    const coaches = count('--coaches', 10);
    const seatsPerCoach = count('--per-coach', 100);
    const journeyId = await seedJourney(db, { rush, opensAt, coaches, seatsPerCoach });
    if (opensAt) console.error(`opens at ${opensAt.toISOString()}`);
    console.error(`seeded ${rush ? 'a rush' : 'a'} journey with ${coaches * seatsPerCoach} seats in ${dbName}`);
    console.log(journeyId.toHexString());
  } finally {
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
