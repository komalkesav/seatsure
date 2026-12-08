import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import { collections, type BookingDoc, type SeatDoc } from './db';
import { isDuplicateKey } from './http';
import { refundOnce } from './payment';
import type { PaymentGateway } from './payments/gateway';
import { FIRST_FREE_HINT, HOLD_RAN_OUT, holdFor } from './seats';
import { giveUpSeat, type GiveUpOutcome } from './waitlist';

export { HOLD_RAN_OUT };

// The claim looks in two places, each with the index it must use. The hints
// matter: MongoDB caches the plan it picks for a query shape, and the first
// scenario A run showed a plan chosen while seats were free being reused once
// they were gone, reading all 1,000 held seats on every "sold out" request.
export function claimSteps(journeyId: ObjectId, cls: string): { filter: Filter<SeatDoc>; hint: Document }[] {
  return [
    // The first free seat in order: the index has it as its first entry.
    { filter: { journeyId, class: cls, status: 'free' }, hint: FIRST_FREE_HINT },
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
  //    While anyone waits for this class, a run-out hold is theirs: the sweeper
  //    gives it to the next in line (I7), so only free seats are looked at.
  const hold = holdFor(userId, booking._id, holdSeconds);
  const steps = claimSteps(journeyId, cls);
  let before: SeatDoc | null = null;
  for (const { filter, hint } of fare.waiting > 0 ? steps.slice(0, 1) : steps) {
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

export type CancelOutcome =
  | { kind: 'cancelled'; booking: BookingDoc; seat: GiveUpOutcome['kind'] } // unpaid, or paid and refunded
  | { kind: 'refund_pending'; booking: BookingDoc; seat: GiveUpOutcome['kind']; error: unknown }
  | { kind: 'not_cancellable'; booking: BookingDoc }
  | { kind: 'payments_not_configured' }
  | { kind: 'not_found' };

// holdSeconds: the hold a waiting user gets if the seat goes to them.
export async function cancelBooking(
  db: Db,
  gateway: PaymentGateway | undefined,
  input: { userId: ObjectId; bookingId: ObjectId; holdSeconds: number },
): Promise<CancelOutcome> {
  const booking = await collections(db).bookings.findOne({ _id: input.bookingId, userId: input.userId });
  if (!booking) return { kind: 'not_found' };
  if (booking.status === 'pending_payment') return cancelUnpaid(db, booking, input.holdSeconds);
  // A cancelled booking that still has its payment id is owed a refund: an
  // earlier cancel moved the seat on but could not reach Razorpay.
  if (booking.status === 'confirmed' || (booking.status === 'cancelled' && booking.razorpayPaymentId)) {
    if (!gateway) return { kind: 'payments_not_configured' };
    return cancelPaid(db, gateway, booking, input.holdSeconds);
  }
  return { kind: 'not_cancellable', booking };
}

async function giveUpSeatOf(db: Db, booking: BookingDoc, status: 'held' | 'confirmed', holdSeconds: number): Promise<GiveUpOutcome['kind']> {
  const seat = await collections(db).seats.findOne({ bookingId: booking._id, status }, { projection: { journeyId: 1, class: 1 } });
  if (!seat) return 'unchanged';
  return (await giveUpSeat(db, seat, { bookingId: booking._id, status }, holdSeconds)).kind;
}

async function cancelUnpaid(db: Db, booking: BookingDoc, holdSeconds: number): Promise<CancelOutcome> {
  const { bookings } = collections(db);
  // Seat first, so it moves on at once. If the process dies before the booking
  // write, the sweeper finds a pending booking with no seat and closes it.
  const seat = await giveUpSeatOf(db, booking, 'held', holdSeconds);
  const cancelled = await bookings.findOneAndUpdate(
    { _id: booking._id, status: 'pending_payment' },
    { $set: { status: 'cancelled', active: false } },
    { returnDocument: 'after' },
  );
  if (cancelled) return { kind: 'cancelled', booking: cancelled, seat };
  // The hold ran out and was closed in the meantime.
  return { kind: 'not_cancellable', booking: (await bookings.findOne({ _id: booking._id })) ?? booking };
}

// A paid booking: the booking is cancelled first (only one request can do
// that), then the seat moves on, then the money goes back, in full. The seat
// goes before the refund so that Razorpay being down cannot keep it from the
// next user; the refund stays owed, and cancelling again retries it.
async function cancelPaid(db: Db, gateway: PaymentGateway, booking: BookingDoc, holdSeconds: number): Promise<CancelOutcome> {
  const { bookings } = collections(db);
  let current = booking;
  if (booking.status === 'confirmed') {
    const cancelled = await bookings.findOneAndUpdate(
      { _id: booking._id, status: 'confirmed' },
      { $set: { status: 'cancelled', active: false } },
      { returnDocument: 'after' },
    );
    const now = cancelled ?? (await bookings.findOne({ _id: booking._id }));
    if (now?.status !== 'cancelled') return { kind: 'not_cancellable', booking: now ?? booking };
    current = now;
  }
  const paymentId = current.razorpayPaymentId;
  if (!paymentId) throw new Error(`paid booking ${booking._id.toHexString()} has no payment id`);

  const seat = await giveUpSeatOf(db, current, 'confirmed', holdSeconds);
  try {
    await refundOnce(gateway, { paymentId, amount: current.amount }, current._id);
  } catch (error) {
    return { kind: 'refund_pending', booking: current, seat, error };
  }
  const refunded = await bookings.findOneAndUpdate({ _id: current._id, status: 'cancelled' }, { $set: { status: 'refunded' } }, { returnDocument: 'after' });
  return { kind: 'cancelled', booking: refunded ?? (await bookings.findOne({ _id: current._id })) ?? current, seat };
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
    fromWaitlist: booking.fromWaitlist === true,
    // Cancelled after paying, and the refund has not gone through: cancelling again retries it.
    refundDue: booking.status === 'cancelled' && Boolean(booking.razorpayPaymentId),
    seat: own && { id: own._id, coach: own.coach, number: own.number, status: own.status, holdExpiresAt: own.holdExpiresAt },
  };
}
