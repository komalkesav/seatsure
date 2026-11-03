// Prints how MongoDB runs the seat claim (MICRO_DESIGN section 1) on a journey
// of 1,000 seats, first with all seats free, then with all held and none run out:
// the "sold out" case that most requests in a rush end in.
// Uses its own throwaway replica set: npx tsx scripts/explain-claim.ts
import * as os from 'node:os';
import { MongoClient, type Document } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { claimSteps, HOLD_RAN_OUT } from '../api/src/booking';
import { collections, ensureIndexes } from '../api/src/db';
import { seedJourney } from '../api/src/seed';

function summary(plan: Document) {
  const stats = plan.executionStats as Document;
  const stages: string[] = [];
  const walk = (s: Document | undefined) => {
    if (!s) return;
    stages.push(s.indexName ? `${s.stage}(${s.indexName})` : String(s.stage));
    walk(s.inputStage as Document | undefined);
    for (const child of (s.inputStages as Document[] | undefined) ?? []) walk(child);
  };
  walk(plan.queryPlanner?.winningPlan as Document | undefined);
  return { plan: stages.join(' <- '), keysExamined: stats.totalKeysExamined, docsExamined: stats.totalDocsExamined };
}

async function main(): Promise<void> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const client = await MongoClient.connect(replSet.getUri(), { runtimeAdapters: { os } });
  try {
    const db = client.db('explain');
    await ensureIndexes(db);
    const journeyId = await seedJourney(db);
    const { seats } = collections(db);

    // Each claim step as the API runs it (api/src/booking.ts), and for
    // comparison the first version: one query with $or and no hint.
    const explain = async (query: Document, hint?: Document) =>
      summary(
        await db.command({
          explain: { findAndModify: 'seats', query, sort: { coach: 1, number: 1 }, update: [{ $set: { status: 'held' } }], ...(hint && { hint }) },
          verbosity: 'executionStats',
        }),
      );
    const report = async (state: string) => {
      const [free, runOut] = claimSteps(journeyId, 'SL');
      console.log(`\n${state}`);
      console.log('  step 1, free seat:   ', await explain(free!.filter, free!.hint));
      console.log('  step 2, run-out hold:', await explain(runOut!.filter, runOut!.hint));
      console.log('  first version ($or): ', await explain({ journeyId, class: 'SL', $or: [{ status: 'free' }, { status: 'held', ...HOLD_RAN_OUT }] }));
    };

    const hold = { $set: { status: 'held' as const, holdExpiresAt: new Date(Date.now() + 600_000) } };
    await report('all free');
    // Half the seats, the first ones in claim order (coaches sort as text: S1, S10, S2...).
    const firstHalf = await seats.find({ journeyId }, { sort: { coach: 1, number: 1 }, limit: 500, projection: { _id: 1 } }).toArray();
    await seats.updateMany({ _id: { $in: firstHalf.map((s) => s._id) } }, hold);
    await report('half held');
    await seats.updateMany({ journeyId }, hold);
    await report('all held, none run out (sold out)');
  } finally {
    await client.close();
    await replSet.stop();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
