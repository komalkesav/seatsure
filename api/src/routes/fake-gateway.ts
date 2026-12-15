import express, { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http';
import { GatewayError } from '../payments/gateway';
import type { FakeGateway } from '../payments/fake';

const PayBody = z.object({ orderId: z.string().min(1).max(64) });

// Mounted only with PAYMENTS=fake. Stands in for the user paying in Razorpay
// Checkout: it records a captured payment for the order and returns it. The
// load test then delivers the signed webhook Razorpay would send, so the
// webhook route does the confirming, as it does with Razorpay.
export function fakeGatewayRoutes(fake: FakeGateway): Router {
  const router = Router();
  router.post('/pay', express.json({ limit: '1kb' }), (req, res) => {
    const { orderId } = PayBody.parse(req.body);
    try {
      res.json({ payment: fake.pay(orderId) });
    } catch (err) {
      if (err instanceof GatewayError) throw new HttpError(404, 'no_such_order');
      throw err;
    }
  });
  return router;
}
