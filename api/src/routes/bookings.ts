import { Router } from 'express';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { currentUser } from '../auth';
import { bookingView, cancelBooking, createBooking } from '../booking';
import type { Config } from '../config';
import { collections } from '../db';
import { HttpError, ObjectIdString, parseId } from '../http';

const CreateBody = z.object({ journeyId: ObjectIdString, class: z.string().min(1).max(8) });
const IdempotencyKey = z.string().min(8).max(100);

// Mounted behind requireAuth.
export function bookingRoutes(db: Db, config: Config): Router {
  const { bookings, seats } = collections(db);
  const router = Router();

  router.get('/', async (_req, res) => {
    const mine = await bookings.find({ userId: currentUser(res) }, { sort: { createdAt: -1 }, limit: 50 }).toArray();
    const theirSeats = await seats.find({ bookingId: { $in: mine.map((b) => b._id) } }).toArray();
    res.json({
      bookings: mine.map((b) => bookingView(b, theirSeats.find((s) => s.bookingId?.equals(b._id)) ?? null)),
    });
  });

  router.post('/', async (req, res) => {
    const userId = currentUser(res);
    const body = CreateBody.parse(req.body);
    // Required, so a client that retries after a timeout never makes a second booking.
    const key = IdempotencyKey.safeParse(req.get('idempotency-key'));
    if (!key.success) throw new HttpError(400, 'idempotency_key_required');
    res.locals.journeyId = body.journeyId;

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
      default:
        res.status(409).json({ error: out.kind });
    }
  });

  router.post('/:id/cancel', async (req, res) => {
    const out = await cancelBooking(db, currentUser(res), parseId(req.params.id));
    if (out.kind === 'not_found') throw new HttpError(404, 'no_such_booking');
    if (out.kind === 'not_cancellable') {
      res.status(409).json({ error: 'not_cancellable', booking: bookingView(out.booking, null) });
      return;
    }
    res.json({ booking: bookingView(out.booking, null) });
  });

  return router;
}
