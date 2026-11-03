import express, { Router } from 'express';
import { ObjectId, type Db } from 'mongodb';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Config } from '../config';
import { collections } from '../db';
import { HttpError, isDuplicateKey } from '../http';
import { confirmPayment } from '../payment';
import type { PaymentGateway } from '../payments/gateway';
import { webhookSignatureOk } from '../payments/signatures';

// Razorpay docs, webhook payloads: the payment is at payload.payment.entity.
const WebhookBody = z.object({
  event: z.string(),
  payload: z.object({
    payment: z
      .object({
        entity: z.object({ id: z.string(), order_id: z.string(), amount: z.number().int(), currency: z.string(), status: z.string() }),
      })
      .optional(),
  }),
});

// Both mean the money was captured for the order.
const CAPTURED = new Set(['payment.captured', 'order.paid']);

// The only route without a JWT: Razorpay calls it, and its signature is the proof.
// Mounted before express.json(), because the signature is over the raw body.
export function paymentRoutes(db: Db, config: Config, gateway: PaymentGateway | undefined, logger: Logger): Router {
  const { webhookEvents } = collections(db);
  const router = Router();

  router.post('/webhook', express.raw({ type: 'application/json', limit: '100kb' }), async (req, res) => {
    const secret = config.RAZORPAY_WEBHOOK_SECRET;
    if (!gateway || !secret) throw new HttpError(503, 'payments_not_configured');
    if (!Buffer.isBuffer(req.body) || !webhookSignatureOk(req.body, req.get('x-razorpay-signature'), secret)) {
      throw new HttpError(400, 'bad_signature');
    }

    // Razorpay may deliver an event more than once; the header is unique per event.
    const eventId = req.get('x-razorpay-event-id');
    if (eventId && (await webhookEvents.countDocuments({ eventId }, { limit: 1 }))) {
      res.json({ ok: true, duplicate: true });
      return;
    }

    let parsed: z.infer<typeof WebhookBody> | undefined;
    try {
      parsed = WebhookBody.parse(JSON.parse(req.body.toString('utf8')));
    } catch {
      logger.warn({ eventId }, 'webhook body not understood');
      res.json({ ok: true, ignored: 'unknown_shape' });
      return;
    }

    let ignored: string | undefined;
    const payment = parsed.payload.payment?.entity;
    if (CAPTURED.has(parsed.event) && payment) {
      const out = await confirmPayment(db, gateway, {
        orderId: payment.order_id,
        paymentId: payment.id,
        amount: payment.amount,
        currency: payment.currency,
      });
      if (out.kind === 'amount_mismatch' || out.kind === 'unknown_order') {
        // Signed by Razorpay but not right for any booking: keep the money
        // untouched for a person to look at, and do not confirm anything.
        logger.error({ eventId, paymentId: payment.id, orderId: payment.order_id, outcome: out.kind }, 'payment not confirmed');
        ignored = out.kind;
      } else {
        logger.info({ eventId, paymentId: payment.id, outcome: out.kind, bookingId: out.booking._id.toHexString() }, 'payment handled');
      }
    } else {
      ignored = 'event_not_handled';
    }

    // Recorded only after the work is done: if the process dies before this,
    // the next delivery runs the confirm again, which is safe. Recorded first,
    // a crash in between would make every retry skip the confirm.
    if (eventId) {
      try {
        await webhookEvents.insertOne({ _id: new ObjectId(), eventId, type: parsed.event, receivedAt: new Date() });
      } catch (err) {
        if (!isDuplicateKey(err)) throw err; // two deliveries of one event at once
      }
    }
    res.json({ ok: true, ...(ignored && { ignored }) });
  });

  return router;
}
