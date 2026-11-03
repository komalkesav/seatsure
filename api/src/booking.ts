import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import { collections, type BookingDoc, type SeatDoc } from './db';
import { isDuplicateKey } from './http';

const FREE = { status: 'free', heldBy: null, bookingId: null, holdExpiresAt: null, payStarted: false } as const;

// "This hold has run out", judged by the database's clock, so API servers
// whose clocks drift apart still agree.
export const HOLD_RAN_OUT = { $expr: { $lte: ['$holdExpiresAt', '$$NOW'] } };

// The claim looks in two places, each with the index it must use. The hints
// matter: MongoDB caches the plan it picks for a query shape, and the first
// scenario A run showed a plan chosen while seats were free being reused once
// they were gone, reading all 1,000 held seats on every "sold out" request.
export function claimSteps(journeyId: ObjectId, cls: string): { filter: Filter<SeatDoc>; hint: Document }[] {
  return [
    // The first free seat in order: the index has it as its first entry.
    { filter: { journeyId, class: cls, status: 'free' }, hint: { journeyId: 1, class: 1, status: 1, coach: 1, number: 1 } },
    // Only when none is free, a hold that has run out (usually none: the sweeper frees them).
    { filter: { journeyId, class: cls, status: 'held', ...HOLD_RAN_OUT }, hint: { status: 1, holdExpiresAt: 1 } },
  ];
}

export type CreateOutcome =
  | { kind: 'held'; booking: BookingDoc; seat: SeatDoc }
  | { kind: 'repeat'; booking: BookingDoc; seat: SeatDoc | null }
  | { kind: 'in_progress' }
  | { kind: 'sold_out' }
  | { kind: 'already_booked' }
  | { kind: 'key_reused' }
  | { kind: 'no_such_class' };

export interface CreateInput {
  userId: ObjectId;
  journeyId: ObjectId;
  cls: string;
  idempotencyKey: string;
  holdSeconds: number;
}

// Booking first, then the seat (MICRO_DESIGN sections 1 and 2).
export async function createBooking(db: Db, input: CreateInput): Promise<CreateOutcome> {
  const { journeys, bookings, seats } = collections(db);
  const { userId, journeyId, cls, idempotencyKey, holdSeconds } = input;

  const journey = await journeys.findOne({ _id: journeyId }, { projection: { classes: 1 } });
  const fare = journey?.classes.find((c) => c.code === cls);
  if (!fare) return { kind: 'no_such_class' };

  // 1. Write the booking. The unique index on (userId, journeyId) where active
  //    is true turns away a second live booking, even when two requests race.
  const booking: BookingDoc = {
    _id: new ObjectId(),
    userId,
    journeyId,
    class: cls,
    seatId: null,
    status: 'pending_payment',
    active: true,
    amount: fare.pricePaise,
    idempotencyKey,
    createdAt: new Date(),
  };
  try {
    await bookings.insertOne(booking);
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    return repeatOrRefuse(db, input);
  }

  // 2. Claim a seat. Each step is one atomic update, so two requests can never
  //    both take a seat. "before" tells us whether we took over a run-out hold.
  const hold = [
    {
      $set: {
        status: 'held',
        heldBy: userId,
        bookingId: booking._id,
        payStarted: false,
        holdExpiresAt: { $dateAdd: { startDate: '$$NOW', unit: 'second', amount: holdSeconds } },
      },
    },
  ];
  let before: SeatDoc | null = null;
  for (const { filter, hint } of claimSteps(journeyId, cls)) {
    before = await seats.findOneAndUpdate(filter, hold, { sort: { coach: 1, number: 1 }, returnDocument: 'before', hint });
    if (before) break;
  }

  // 3. No seat left: this booking is over.
  if (!before) {
    await bookings.updateOne({ _id: booking._id }, { $set: { status: 'cancelled', active: false } });
    return { kind: 'sold_out' };
  }

  await Promise.all([
    bookings.updateOne({ _id: booking._id }, { $set: { seatId: before._id } }),
    before.status === 'held' && before.bookingId ? expireBooking(db, before.bookingId) : null,
  ]);
  const seat = await seats.findOne({ _id: before._id });
  if (!seat) throw new Error(`seat ${before._id.toHexString()} vanished after its claim`);
  return { kind: 'held', booking: { ...booking, seatId: seat._id }, seat };
}

// The insert hit a unique index: either this exact request was sent before
// (same idempotency key), or the user already has a live booking here.
async function repeatOrRefuse(db: Db, input: CreateInput): Promise<CreateOutcome> {
  const { bookings, seats } = collections(db);
  const earlier = await bookings.findOne({ userId: input.userId, idempotencyKey: input.idempotencyKey });
  if (!earlier) return { kind: 'already_booked' };
  if (!earlier.journeyId.equals(input.journeyId) || earlier.class !== input.cls) return { kind: 'key_reused' };

  const seat = await seats.findOne({ bookingId: earlier._id });
  if (!seat && earlier.status === 'pending_payment') return { kind: 'in_progress' };
  if (!seat && !earlier.seatId) return { kind: 'sold_out' };
  return { kind: 'repeat', booking: earlier, seat };
}

export async function expireBooking(db: Db, bookingId: ObjectId): Promise<void> {
  await collections(db).bookings.updateOne({ _id: bookingId, status: 'pending_payment' }, { $set: { status: 'expired', active: false } });
}

// Every path that frees a seat goes through here.
// Stage 7: promote the waitlist here, so the seat never shows as free while someone waits (I7).
export async function releaseSeat(db: Db, filter: Filter<SeatDoc>): Promise<boolean> {
  const result = await collections(db).seats.updateOne(filter, { $set: FREE });
  return result.modifiedCount === 1;
}

export type CancelOutcome =
  | { kind: 'cancelled'; booking: BookingDoc }
  | { kind: 'not_cancellable'; booking: BookingDoc }
  | { kind: 'not_found' };

export async function cancelBooking(db: Db, userId: ObjectId, bookingId: ObjectId): Promise<CancelOutcome> {
  const { bookings } = collections(db);
  const booking = await bookings.findOne({ _id: bookingId, userId });
  if (!booking) return { kind: 'not_found' };
  // A confirmed booking needs a refund first; that comes with payments (stages 4 and 7).
  if (booking.status !== 'pending_payment') return { kind: 'not_cancellable', booking };

  // Seat first, so it is back on sale at once. If the process dies before the
  // booking write, the sweeper finds a pending booking with no seat and closes it.
  await releaseSeat(db, { bookingId, status: 'held' });
  const cancelled = await bookings.findOneAndUpdate(
    { _id: bookingId, status: 'pending_payment' },
    { $set: { status: 'cancelled', active: false } },
    { returnDocument: 'after' },
  );
  if (cancelled) return { kind: 'cancelled', booking: cancelled };
  // The hold ran out and was closed in the meantime.
  return { kind: 'not_cancellable', booking: (await bookings.findOne({ _id: bookingId })) ?? booking };
}

export function bookingView(booking: BookingDoc, seat: SeatDoc | null) {
  const own = seat?.bookingId?.equals(booking._id) ? seat : null;
  return {
    id: booking._id,
    journeyId: booking.journeyId,
    class: booking.class,
    status: booking.status,
    amount: booking.amount,
    createdAt: booking.createdAt,
    seat: own && { id: own._id, coach: own.coach, number: own.number, status: own.status, holdExpiresAt: own.holdExpiresAt },
  };
}
