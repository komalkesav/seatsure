import { Router, type Response } from 'express';
import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { z } from 'zod';
import { currentUser } from '../auth';
import { bookingView, cancelBooking, createBooking } from '../booking';
import type { Config } from '../config';
import { collections } from '../db';
import { HttpError, ObjectIdString, parseId } from '../http';
import { confirmPayment, startPayment } from '../payment';
import type { PaymentGateway } from '../payments/gateway';
import { checkoutSignatureOk } from '../payments/signatures';
import { clearSoldOut, isSoldOut, markSoldOut, orUnavailable, queueStatus, takeClaimSlot, type QueueDeps } from '../queue';
import { rateLimit, type Limits } from '../ratelimit';

const CreateBody = z.object({ journeyId: ObjectIdString, class: z.string().min(1).max(8) });
const IdempotencyKey = z.string().min(8).max(100);
// What Razorpay Checkout hands the browser after a successful payment.
const CheckoutResult = z.object({
  razorpay_order_id: z.string().min(1).max(64),
  razorpay_payment_id: z.string().min(1).max(64),
  razorpay_signature: z.string().min(1).max(128),
});

export interface BookingDeps {
  db: Db;
  config: Config;
  gateway: PaymentGateway | undefined;
  queue: QueueDeps;
  limits: Limits;
  logger: Logger;
}

// Mounted behind requireAuth.
export function bookingRoutes({ db, config, gateway, queue, limits, logger }: BookingDeps): Router {
  const { bookings, seats } = collections(db);
  const router = Router();
  const byUser = (_req: unknown, res: Response) => currentUser(res).toHexString();

  const payments = () => {
    if (!gateway) throw new HttpError(503, 'payments_not_configured');
    return gateway;
  };
  // Only the Checkout callback needs the key secret: it checks Checkout's signature.
  const checkout = () => {
    if (!config.RAZORPAY_KEY_SECRET) throw new HttpError(503, 'payments_not_configured');
    return { gateway: payments(), keySecret: config.RAZORPAY_KEY_SECRET };
  };

  router.get('/', async (_req, res) => {
    const mine = await bookings.find({ userId: currentUser(res) }, { sort: { createdAt: -1 }, limit: 50 }).toArray();
    const theirSeats = await seats.find({ bookingId: { $in: mine.map((b) => b._id) } }).toArray();
    res.json({
      bookings: mine.map((b) => bookingView(b, theirSeats.find((s) => s.bookingId?.equals(b._id)) ?? null)),
    });
  });

  router.post('/', rateLimit(limits, 'booking', byUser, 'open'), async (req, res) => {
    const userId = currentUser(res);
    const body = CreateBody.parse(req.body);
    // Required, so a client that retries after a timeout never makes a second booking.
    const key = IdempotencyKey.safeParse(req.get('idempotency-key'));
    if (!key.success) throw new HttpError(400, 'idempotency_key_required');
    res.locals.journeyId = body.journeyId;
    const journeyId = body.journeyId.toHexString();

    // Turned away from Redis before MongoDB is touched (PERFORMANCE rule 1):
    // in a rush only admitted users get through, and right after a sold-out
    // answer the next ones get the same answer without a claim.
    const journey = await queue.journey(body.journeyId);
    const rush = journey?.rush === true;
    if (journey && rush) {
      const status = await orUnavailable(queueStatus(queue, journeyId, userId.toHexString(), false, journey.opensAt), logger);
      if (status.state !== 'admitted') {
        res.status(403).json({ error: 'not_admitted', queue: status });
        return;
      }
    }
    if (await isSoldOut(queue, journeyId, body.class)) {
      res.status(409).json({ error: 'sold_out' });
      return;
    }
    // Last, so sold-out answers never use up a slot. The admission lasts 120 s,
    // long enough to come back a second later.
    if (rush && !(await orUnavailable(takeClaimSlot(queue, journeyId, config.ADMIT_PER_SECOND), logger))) {
      res.set('Retry-After', '1');
      res.status(429).json({ error: 'claim_busy' });
      return;
    }

    const out = await createBooking(db, {
      userId,
      journeyId: body.journeyId,
      cls: body.class,
      idempotencyKey: key.data,
      holdSeconds: config.HOLD_SECONDS,
    });
    // Answered directly rather than thrown: under a rush most requests end in a 409.
    switch (out.kind) {
      case 'held':
        res.status(201).json({ booking: bookingView(out.booking, out.seat) });
        return;
      case 'repeat':
        res.status(200).json({ booking: bookingView(out.booking, out.seat) });
        return;
      case 'no_such_class':
        res.status(404).json({ error: 'no_such_class' });
        return;
      case 'key_reused':
        res.status(422).json({ error: 'idempotency_key_reused' });
        return;
      case 'sold_out':
        await markSoldOut(queue, journeyId, body.class);
        res.status(409).json({ error: 'sold_out' });
        return;
      default:
        res.status(409).json({ error: out.kind });
    }
  });

  // Unpaid: the seat goes to the next waiting user, or back on sale. Paid: the
  // same, then a full refund (stage 7).
  router.post('/:id/cancel', async (req, res) => {
    const out = await cancelBooking(db, gateway, { userId: currentUser(res), bookingId: parseId(req.params.id), holdSeconds: config.PAY_WINDOW_SECONDS });
    switch (out.kind) {
      case 'not_found':
        throw new HttpError(404, 'no_such_booking');
      case 'payments_not_configured':
        throw new HttpError(503, 'payments_not_configured');
      case 'not_cancellable':
        res.status(409).json({ error: 'not_cancellable', booking: bookingView(out.booking, null) });
        return;
      case 'refund_pending':
        // The seat has moved on; the money is still owed. Cancelling again retries.
        logger.error({ err: out.error, bookingId: out.booking._id.toHexString() }, 'refund failed');
        res.status(502).json({ error: 'refund_pending', booking: bookingView(out.booking, null) });
        return;
      case 'cancelled':
        // A seat back on sale means "sold out" is no longer true. One given to a
        // waiting user changes nothing for anyone else.
        if (out.seat === 'freed') await clearSoldOut(queue, out.booking.journeyId.toHexString(), out.booking.class);
        res.json({ booking: bookingView(out.booking, null) });
    }
  });

  router.post('/:id/pay', async (req, res) => {
    const gateway = payments();
    const out = await startPayment(db, gateway, {
      userId: currentUser(res),
      bookingId: parseId(req.params.id),
      payWindowSeconds: config.PAY_WINDOW_SECONDS,
    });
    switch (out.kind) {
      case 'order':
        res.json({ orderId: out.orderId, amount: out.amount, currency: 'INR', keyId: gateway.keyId, holdExpiresAt: out.holdExpiresAt });
        return;
      case 'not_found':
        throw new HttpError(404, 'no_such_booking');
      case 'hold_gone':
        throw new HttpError(410, 'hold_gone');
      default:
        throw new HttpError(409, out.kind); // already_paid, in_progress
    }
  });

  // The browser's report after Checkout. The webhook is the authority; this
  // only lets a user see "confirmed" sooner when the webhook is slow.
  router.post('/:id/verify', async (req, res) => {
    const { gateway, keySecret } = checkout();
    const body = CheckoutResult.parse(req.body);
    const booking = await bookings.findOne({ _id: parseId(req.params.id), userId: currentUser(res) });
    if (!booking) throw new HttpError(404, 'no_such_booking');
    if (!booking.razorpayOrderId) throw new HttpError(409, 'payment_not_started');
    if (!checkoutSignatureOk(booking.razorpayOrderId, body.razorpay_payment_id, body.razorpay_signature, keySecret)) {
      throw new HttpError(400, 'bad_signature');
    }

    // A good signature proves the payment belongs to this order, not that the
    // money was captured, so ask Razorpay before confirming.
    const payment = await gateway.fetchPayment(body.razorpay_payment_id);
    if (payment.order_id !== booking.razorpayOrderId) throw new HttpError(400, 'bad_signature');
    if (payment.status !== 'captured') {
      res.status(202).json({ booking: bookingView(booking, null), waitingFor: 'capture' });
      return;
    }

    const out = await confirmPayment(db, gateway, {
      orderId: payment.order_id,
      paymentId: payment.id,
      amount: payment.amount,
      currency: payment.currency,
    });
    if (out.kind === 'amount_mismatch' || out.kind === 'unknown_order') throw new HttpError(400, out.kind);
    const seat = await seats.findOne({ bookingId: out.booking._id });
    if (out.kind === 'refunded') {
      res.status(409).json({ error: 'hold_lost_refunded', booking: bookingView(out.booking, seat) });
      return;
    }
    res.json({ booking: bookingView(out.booking, seat) });
  });

  return router;
}
