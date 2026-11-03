import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { expireBooking, HOLD_RAN_OUT, releaseSeat } from './booking';
import { collections } from './db';

export interface SweepResult {
  released: number; // expired holds put back on sale
  closed: number; // pending bookings that no seat pointed to
}

// Claims already treat a run-out hold as free, so no seat is ever stuck. The
// sweeper exists so seat counts and the seat map stay right when nobody is claiming.
export async function sweepOnce(db: Db, orphanAfterSeconds: number): Promise<SweepResult> {
  const { seats, bookings } = collections(db);

  let released = 0;
  const expired = await seats.find({ status: 'held', ...HOLD_RAN_OUT }, { projection: { bookingId: 1 } }).toArray();
  for (const seat of expired) {
    // Matching the booking too leaves alone a seat that a claim took a moment ago.
    if (await releaseSeat(db, { _id: seat._id, status: 'held', bookingId: seat.bookingId, ...HOLD_RAN_OUT })) {
      released++;
      if (seat.bookingId) await expireBooking(db, seat.bookingId);
    }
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

  return { released, closed };
}

export function startSweeper(db: Db, opts: { everyMs: number; orphanAfterSeconds: number }, logger: Logger): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // The next sweep is scheduled only after this one ends, so two never overlap.
  const tick = async () => {
    try {
      const result = await sweepOnce(db, opts.orphanAfterSeconds);
      if (result.released || result.closed) logger.info(result, 'sweep');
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
