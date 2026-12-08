import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { expireBooking } from './booking';
import { collections } from './db';
import { HOLD_RAN_OUT } from './seats';
import { fillFreeSeats, giveUpSeat, settleStalePromotion } from './waitlist';

export interface SweepResult {
  released: number; // expired holds put back on sale
  promoted: number; // expired holds given to the next waiting user
  closed: number; // pending bookings that no seat pointed to
}

export interface SweepOptions {
  orphanAfterSeconds: number;
  payWindowSeconds: number; // the hold a promoted waitlist user gets
}

// When nobody waits, claims already treat a run-out hold as free, so no seat
// is ever stuck; the sweeper keeps seat counts and the seat map right when
// nobody is claiming. When someone waits, claims leave run-out holds alone and
// the sweeper is what hands them to the next in line.

export async function sweepOnce(db: Db, { orphanAfterSeconds, payWindowSeconds }: SweepOptions): Promise<SweepResult> {
  const { seats, bookings, journeys, waitlist } = collections(db);

  // Run-out holds go to the next waiting user, or back on sale (MICRO_DESIGN sections 3 and 8).
  let released = 0;
  let promoted = 0;
  const expired = await seats.find({ status: 'held', ...HOLD_RAN_OUT }, { projection: { bookingId: 1, journeyId: 1, class: 1 } }).toArray();
  for (const seat of expired) {
    // Matching the booking too leaves alone a seat that a claim or a promotion took a moment ago.
    const out = await giveUpSeat(db, seat, { status: 'held', bookingId: seat.bookingId, ...HOLD_RAN_OUT }, payWindowSeconds);
    if (out.kind === 'unchanged') continue;
    if (out.kind === 'promoted') promoted++;
    else released++;
    if (seat.bookingId) await expireBooking(db, seat.bookingId);
  }

  // A pending booking that no seat points to is dead: the process stopped
  // between writing the booking and claiming, or its run-out seat went to
  // someone else before the old booking was closed. Every live pending booking
  // holds a seat, so this list is no longer than the seats on sale.
  let closed = 0;
  const cutoff = new Date(Date.now() - orphanAfterSeconds * 1000);
  const pending = await bookings.find({ status: 'pending_payment', createdAt: { $lte: cutoff } }, { projection: { seatId: 1 } }).toArray();
  if (pending.length > 0) {
    const holders = await seats.find({ bookingId: { $in: pending.map((b) => b._id) } }, { projection: { bookingId: 1 } }).toArray();
    const holding = new Set(holders.map((s) => s.bookingId?.toHexString()));
    for (const b of pending) {
      if (holding.has(b._id.toHexString())) continue;
      const result = await bookings.updateOne(
        { _id: b._id, status: 'pending_payment' },
        { $set: { status: b.seatId ? 'expired' : 'cancelled', active: false } },
      );
      closed += result.modifiedCount;
    }
  }

  // A promotion the process died in the middle of (waitlist.ts, settleStalePromotion).
  const staleBefore = new Date(Date.now() - 2 * orphanAfterSeconds * 1000);
  for (const entry of await waitlist.find({ status: 'promoting', promotingAt: { $lte: staleBefore } }).toArray()) {
    await settleStalePromotion(db, entry);
  }

  // Backstop for I7: a free seat in a class where someone waits. joinWaitlist
  // and giveUpSeat already close the gap between them; this also covers a
  // process that died between freeing a seat and looking at the waitlist.
  for (const journey of await journeys.find({ 'classes.waiting': { $gt: 0 } }, { projection: { classes: 1 } }).toArray()) {
    for (const c of journey.classes) {
      if (c.waiting > 0) promoted += await fillFreeSeats(db, journey._id, c.code, payWindowSeconds);
    }
  }

  return { released, promoted, closed };
}

export function startSweeper(db: Db, opts: SweepOptions & { everyMs: number }, logger: Logger): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // The next sweep is scheduled only after this one ends, so two never overlap.
  const tick = async () => {
    try {
      const result = await sweepOnce(db, opts);
      if (result.released || result.promoted || result.closed) logger.info(result, 'sweep');
    } catch (err) {
      logger.error({ err }, 'sweep failed');
    }
    if (!stopped) timer = setTimeout(() => void tick(), opts.everyMs);
  };
  timer = setTimeout(() => void tick(), opts.everyMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
