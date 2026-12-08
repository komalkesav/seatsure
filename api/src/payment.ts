import type { Db, ObjectId } from 'mongodb';
import { collections, type BookingDoc } from './db';
import { GatewayError, type PaymentGateway } from './payments/gateway';

const HOLD_LIVE = { $expr: { $gt: ['$holdExpiresAt', '$$NOW'] } };

export type StartOutcome =
  | { kind: 'order'; orderId: string; amount: number; holdExpiresAt: Date | null }
  | { kind: 'not_found' }
  | { kind: 'already_paid' }
  | { kind: 'hold_gone' }
  | { kind: 'in_progress' };

// The user pressed "pay" (MICRO_DESIGN section 4).
export async function startPayment(
  db: Db,
  gateway: PaymentGateway,
  input: { userId: ObjectId; bookingId: ObjectId; payWindowSeconds: number },
): Promise<StartOutcome> {
  const { bookings, seats } = collections(db);
  const { userId, bookingId, payWindowSeconds } = input;
  const booking = await bookings.findOne({ _id: bookingId, userId });
  if (!booking) return { kind: 'not_found' };
  if (booking.status === 'confirmed') return { kind: 'already_paid' };
  if (booking.status !== 'pending_payment') return { kind: 'hold_gone' };

  // Extend the hold so a payment in progress cannot lose its seat. Only a live
  // hold not yet in payment matches, so it happens once: nobody can keep a seat
  // forever by pressing "pay" again.
  const extended = await seats.findOneAndUpdate(
    { bookingId, status: 'held', heldBy: userId, payStarted: false, ...HOLD_LIVE },
    // The later of the two ends: pressing "pay" early must not cut a long hold short.
    [{ $set: { payStarted: true, holdExpiresAt: { $max: ['$holdExpiresAt', { $dateAdd: { startDate: '$$NOW', unit: 'second', amount: payWindowSeconds } }] } } }],
    { returnDocument: 'after' },
  );
  if (!extended) {
    // Pressed again: hand back the order already made, without extending.
    const seat = await seats.findOne({ bookingId, status: 'held', payStarted: true, ...HOLD_LIVE });
    if (!seat) return { kind: 'hold_gone' };
    const current = await bookings.findOne({ _id: bookingId });
    if (!current?.razorpayOrderId) return { kind: 'in_progress' }; // the first press is still creating it
    return { kind: 'order', orderId: current.razorpayOrderId, amount: current.amount, holdExpiresAt: seat.holdExpiresAt };
  }

  let orderId: string;
  try {
    // The amount comes from the booking (the journey's fare), never from the client.
    const order = await gateway.createOrder({
      amount: booking.amount,
      receipt: bookingId.toHexString(),
      notes: { bookingId: bookingId.toHexString() },
    });
    orderId = order.id;
  } catch (err) {
    // Razorpay failed: let the next press try again (the hold keeps its new end).
    await seats.updateOne({ _id: extended._id, bookingId }, { $set: { payStarted: false } });
    throw err;
  }
  await bookings.updateOne({ _id: bookingId, razorpayOrderId: { $exists: false } }, { $set: { razorpayOrderId: orderId } });
  return { kind: 'order', orderId, amount: booking.amount, holdExpiresAt: extended.holdExpiresAt };
}

export interface PaymentFacts {
  orderId: string;
  paymentId: string;
  amount: number;
  currency: string;
}

export type ConfirmOutcome =
  | { kind: 'confirmed'; booking: BookingDoc }
  | { kind: 'refunded'; booking: BookingDoc }
  | { kind: 'amount_mismatch' }
  | { kind: 'unknown_order' };

// One confirm for the webhook and the client callback, safe to run any number
// of times, also at once (MICRO_DESIGN section 5). Call it only for a payment
// Razorpay has captured.
export async function confirmPayment(db: Db, gateway: PaymentGateway, p: PaymentFacts): Promise<ConfirmOutcome> {
  const { bookings, seats } = collections(db);
  const booking = await bookings.findOne({ razorpayOrderId: p.orderId });
  if (!booking) return { kind: 'unknown_order' };
  // I5: only a payment of the booking's own amount confirms it.
  if (p.amount !== booking.amount || p.currency !== 'INR') return { kind: 'amount_mismatch' };

  if (booking.status === 'confirmed') {
    if (booking.razorpayPaymentId === p.paymentId) return { kind: 'confirmed', booking };
    // A second payment for an order already paid: give it back.
    await refundOnce(gateway, p, booking._id);
    return { kind: 'confirmed', booking };
  }

  // Seat first: only the seat this booking still holds can become confirmed. If
  // it is already confirmed for this booking, a confirm ran before (perhaps one
  // that stopped before the booking write below).
  const seat =
    (await seats.findOneAndUpdate(
      { bookingId: booking._id, status: 'held' },
      { $set: { status: 'confirmed', holdExpiresAt: null } },
      { returnDocument: 'after' },
    )) ?? (await seats.findOne({ bookingId: booking._id, status: 'confirmed' }));

  if (seat) {
    const confirmed = await bookings.findOneAndUpdate(
      { _id: booking._id, status: 'pending_payment' },
      { $set: { status: 'confirmed', razorpayPaymentId: p.paymentId } },
      { returnDocument: 'after' },
    );
    if (confirmed) return { kind: 'confirmed', booking: confirmed };
    // Another confirm finished first.
    const now = await bookings.findOne({ _id: booking._id });
    if (now?.status === 'confirmed' && now.razorpayPaymentId !== p.paymentId) await refundOnce(gateway, p, booking._id);
    return { kind: 'confirmed', booking: now ?? booking };
  }

  // I6: the hold was lost (it ran out and the seat went to someone else, or the
  // user cancelled), so the money goes back.
  await refundOnce(gateway, p, booking._id);
  const refunded = await bookings.findOneAndUpdate(
    { _id: booking._id, status: { $ne: 'confirmed' } },
    { $set: { status: 'refunded', active: false, razorpayPaymentId: p.paymentId } },
    { returnDocument: 'after' },
  );
  return { kind: 'refunded', booking: refunded ?? booking };
}

// Razorpay treats a refund's receipt as an idempotency key, so a retry cannot
// refund twice. When it refuses a retry, the payment shows whether the first
// went through. Also used when a user cancels a paid booking (stage 7): the
// same receipt, so that refund and an I6 refund of the same payment are one.
export async function refundOnce(gateway: PaymentGateway, p: Pick<PaymentFacts, 'paymentId' | 'amount'>, bookingId: ObjectId): Promise<void> {
  try {
    await gateway.refund(p.paymentId, {
      amount: p.amount,
      receipt: `refund-${p.paymentId}`.slice(0, 40),
      notes: { bookingId: bookingId.toHexString() },
    });
  } catch (err) {
    if (!(err instanceof GatewayError) || err.status >= 500) throw err;
    const payment = await gateway.fetchPayment(p.paymentId);
    if (payment.amount_refunded < payment.amount) throw err;
  }
}
