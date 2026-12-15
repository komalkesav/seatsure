// Reads MongoDB after a run and checks invariants I1 to I4, and the payment
// side of I2, I5 and I6 (docs/ARCHITECTURE.md), for one journey. Prints the counts and a pass/fail table; exits 1 on a failure.
// Usage: npm run verify -- [journeyId] [--json]
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { collections } from '../api/src/db';

interface Check {
  invariant: string;
  what: string;
  found: number;
  ok: boolean;
}

async function countOf(db: Db, collection: string, pipeline: object[]): Promise<number> {
  const [row] = await db.collection(collection).aggregate<{ n: number }>([...pipeline, { $count: 'n' }]).toArray();
  return row?.n ?? 0;
}

async function main(): Promise<void> {
  const url = process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
  const dbName = process.env.MONGO_DB ?? 'seatsure';
  const json = process.argv.includes('--json');
  const idArg = process.argv.slice(2).find((a) => !a.startsWith('--'));

  const client = await MongoClient.connect(url);
  try {
    const db = client.db(dbName);
    const { journeys, seats, bookings } = collections(db);

    let journeyId: ObjectId;
    if (idArg) journeyId = new ObjectId(idArg);
    else {
      const all = await journeys.find({}, { projection: { _id: 1 } }).toArray();
      if (all.length !== 1 || !all[0]) throw new Error(`found ${all.length} journeys; pass the journey id`);
      journeyId = all[0]._id;
    }

    const seatCounts = Object.fromEntries(
      (await seats.aggregate<{ _id: string; n: number }>([{ $match: { journeyId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray()).map((r) => [r._id, r.n]),
    );
    const bookingCounts = Object.fromEntries(
      (await bookings.aggregate<{ _id: string; n: number }>([{ $match: { journeyId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray()).map((r) => [r._id, r.n]),
    );
    const totalSeats = await seats.countDocuments({ journeyId });
    const liveBookings = await bookings.countDocuments({ journeyId, active: true });
    // To compare with the payments the load generator made.
    const paidBookings = await bookings.countDocuments({ journeyId, razorpayPaymentId: { $type: 'string' } });
    const taken = (seatCounts.held ?? 0) + (seatCounts.confirmed ?? 0);

    const checks: Check[] = [
      {
        invariant: 'I1',
        what: 'seats claimed by more than one live booking',
        found: await countOf(db, 'bookings', [
          { $match: { journeyId, active: true, seatId: { $ne: null } } },
          { $group: { _id: '$seatId', n: { $sum: 1 } } },
          { $match: { n: { $gt: 1 } } },
        ]),
        ok: false,
      },
      {
        invariant: 'I1',
        what: 'held or confirmed seats whose booking is not live or not the holder’s',
        found: await countOf(db, 'seats', [
          { $match: { journeyId, status: { $in: ['held', 'confirmed'] } } },
          { $lookup: { from: 'bookings', localField: 'bookingId', foreignField: '_id', as: 'b' } },
          { $match: { $expr: { $not: { $and: [{ $eq: [{ $size: '$b' }, 1] }, { $arrayElemAt: ['$b.active', 0] }, { $eq: [{ $arrayElemAt: ['$b.userId', 0] }, '$heldBy'] }] } } } },
        ]),
        ok: false,
      },
      {
        invariant: 'I2',
        what: 'confirmed bookings without a confirmed seat pointing back',
        found: await countOf(db, 'bookings', [
          { $match: { journeyId, status: 'confirmed' } },
          { $lookup: { from: 'seats', localField: '_id', foreignField: 'bookingId', as: 's' } },
          { $match: { $expr: { $ne: [{ $size: { $filter: { input: '$s', cond: { $eq: ['$$this.status', 'confirmed'] } } } }, 1] } } },
        ]),
        ok: false,
      },
      {
        invariant: 'I3',
        what: 'held + confirmed seats beyond the seats in the journey',
        found: Math.max(0, taken - totalSeats),
        ok: false,
      },
      {
        invariant: 'I4',
        what: 'users with more than one live booking',
        found: await countOf(db, 'bookings', [
          { $match: { journeyId, active: true } },
          { $group: { _id: '$userId', n: { $sum: 1 } } },
          { $match: { n: { $gt: 1 } } },
        ]),
        ok: false,
      },
      {
        invariant: 'I2',
        what: 'confirmed seats whose booking is not confirmed',
        found: await countOf(db, 'seats', [
          { $match: { journeyId, status: 'confirmed' } },
          { $lookup: { from: 'bookings', localField: 'bookingId', foreignField: '_id', as: 'b' } },
          { $match: { $expr: { $ne: [{ $arrayElemAt: ['$b.status', 0] }, 'confirmed'] } } },
        ]),
        ok: false,
      },
      {
        // The amount itself is checked by the API against the gateway; MongoDB
        // only shows that no booking was confirmed without a payment.
        invariant: 'I5',
        what: 'confirmed bookings with no payment recorded',
        found: await bookings.countDocuments({ journeyId, status: 'confirmed', razorpayPaymentId: { $exists: false } }),
        ok: false,
      },
      {
        // Money taken must end as a ticket or a refund.
        invariant: 'I6',
        what: 'paid bookings neither confirmed nor refunded',
        found: await bookings.countDocuments({ journeyId, razorpayPaymentId: { $type: 'string' }, status: { $nin: ['confirmed', 'refunded'] } }),
        ok: false,
      },
      {
        invariant: '-',
        what: 'live bookings with no seat pointing to them',
        found: await countOf(db, 'bookings', [
          { $match: { journeyId, active: true } },
          { $lookup: { from: 'seats', localField: '_id', foreignField: 'bookingId', as: 's' } },
          { $match: { s: { $size: 0 } } },
        ]),
        ok: false,
      },
    ];
    for (const c of checks) c.ok = c.found === 0;

    // How often each index was used since the collection was created (the run
    // script resets the database first), to see which plan the claim really took.
    const indexUse = async (name: 'seats' | 'bookings') =>
      Object.fromEntries(
        (await db.collection(name).aggregate<{ name: string; accesses: { ops: number } }>([{ $indexStats: {} }]).toArray()).map((s) => [
          s.name,
          s.accesses.ops,
        ]),
      );

    // Every request that reaches the claim writes its booking first (MICRO_DESIGN
    // section 2), so bookings per second of createdAt is the rate the claim saw,
    // whatever the load generator sent. Stage 5 compares it with ADMIT_PER_SECOND.
    const perSecond = await bookings
      .aggregate<{ _id: Date; n: number }>([
        { $match: { journeyId } },
        { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'second' } }, n: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    const claimsPerSecond = {
      max: Math.max(0, ...perSecond.map((r) => r.n)),
      secondsWithClaims: perSecond.length,
      series: perSecond.map((r) => r.n),
    };

    const report = {
      journeyId: journeyId.toHexString(),
      totalSeats,
      seats: seatCounts,
      liveBookings,
      paidBookings,
      bookings: bookingCounts,
      checks,
      claimsPerSecond,
      indexUse: { seats: await indexUse('seats'), bookings: await indexUse('bookings') },
    };
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`journey ${report.journeyId}: ${totalSeats} seats`);
      console.log('seats by status:   ', seatCounts);
      console.log('bookings by status:', bookingCounts);
      console.log(`live bookings: ${liveBookings}, paid bookings: ${paidBookings}`);
      console.log(`claims per second: max ${claimsPerSecond.max} over ${claimsPerSecond.secondsWithClaims} s`);
      console.table(checks.map((c) => ({ invariant: c.invariant, check: c.what, found: c.found, result: c.ok ? 'pass' : 'FAIL' })));
    }
    if (!checks.every((c) => c.ok)) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
