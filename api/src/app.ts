import { randomUUID } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type { Redis } from 'ioredis';
import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { requireAuth } from './auth';
import type { Config } from './config';
import { errorHandler } from './http';
import { demoSender, type OtpSender } from './otp';
import { FakeGateway } from './payments/fake';
import type { PaymentGateway } from './payments/gateway';
import type { QueueDeps } from './queue';
import { byIp, rateLimit, type Limits } from './ratelimit';
import type { RedisKeys } from './redis';
import { authRoutes } from './routes/auth';
import { bookingRoutes } from './routes/bookings';
import { fakeGatewayRoutes } from './routes/fake-gateway';
import { journeyRoutes } from './routes/journeys';
import { paymentRoutes } from './routes/payments';
import { queueRoutes } from './routes/queue';
import { journeyWaitlistRoutes, myWaitlistRoute } from './routes/waitlist';

export interface AppDeps {
  db: Db;
  config: Config;
  logger: Logger;
  gateway?: PaymentGateway; // absent when the Razorpay keys are not set; a FakeGateway with PAYMENTS=fake
  otpSender?: OtpSender; // the demo sender unless a test passes one
  redis: Redis;
  keys: RedisKeys;
  queue: QueueDeps;
}

// Express's "trust proxy": false (nobody), a hop count, or names like "loopback".
function trustProxy(value: string): boolean | number | string {
  if (value === '') return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

// Request id, user and journey on every line; never bodies or headers, which
// carry passwords and tokens.
function requestLog(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    const reqId = randomUUID();
    res.setHeader('x-request-id', reqId);
    res.on('finish', () => {
      logger.info(
        {
          reqId,
          method: req.method,
          path: req.originalUrl,
          status: res.statusCode,
          ms: Math.round(performance.now() - started),
          userId: res.locals.userId?.toHexString(),
          journeyId: res.locals.journeyId?.toHexString(),
        },
        'request',
      );
    });
    next();
  };
}

export function createApp({ db, config, logger, gateway, otpSender, redis, keys, queue }: AppDeps): Express {
  const app = express();
  app.set('trust proxy', trustProxy(config.TRUST_PROXY));
  const limits: Limits = { redis, keys, enabled: config.RATE_LIMITS === 'on' };
  const auth = requireAuth(config.JWT_SECRET);

  app.use(requestLog(logger));
  app.use(helmet());
  // Before express.json(): the webhook needs the raw body for its signature.
  // Before the limits too: Razorpay's retries must never be turned away.
  app.use('/api/payments', paymentRoutes(db, config, gateway, logger));
  // Stands in for Razorpay's side, so it sits outside our limits like the webhook.
  if (config.PAYMENTS === 'fake' && gateway instanceof FakeGateway) app.use('/api/fake-gateway', fakeGatewayRoutes(gateway));
  app.use(rateLimit(limits, 'ip', byIp, 'open'));
  app.use(express.json({ limit: '10kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });
  const sender = otpSender ?? demoSender(logger);
  app.use('/api/auth', rateLimit(limits, 'auth', byIp, 'open'), authRoutes({ db, secret: config.JWT_SECRET, limits, sender }));
  app.use('/api/journeys/:id/queue', auth, queueRoutes(queue, limits, logger));
  app.use('/api/journeys/:id/waitlist', auth, journeyWaitlistRoutes({ db, config, queue, limits }));
  app.use('/api/waitlist', auth, myWaitlistRoute(db));
  app.use('/api/journeys', journeyRoutes(db, config.WAITLIST_CAP_PERCENT));
  app.use('/api/bookings', auth, bookingRoutes({ db, config, gateway, queue, limits, logger }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(errorHandler(logger));
  return app;
}
