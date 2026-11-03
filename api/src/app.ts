import { randomUUID } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { requireAuth } from './auth';
import type { Config } from './config';
import { errorHandler } from './http';
import type { PaymentGateway } from './payments/gateway';
import { authRoutes } from './routes/auth';
import { bookingRoutes } from './routes/bookings';
import { journeyRoutes } from './routes/journeys';
import { paymentRoutes } from './routes/payments';

export interface AppDeps {
  db: Db;
  config: Config;
  logger: Logger;
  gateway?: PaymentGateway; // absent when the Razorpay keys are not set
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

export function createApp({ db, config, logger, gateway }: AppDeps): Express {
  const app = express();
  app.use(requestLog(logger));
  app.use(helmet());
  // Before express.json(): the webhook needs the raw body for its signature.
  app.use('/api/payments', paymentRoutes(db, config, gateway, logger));
  app.use(express.json({ limit: '10kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });
  app.use('/api/auth', authRoutes(db, config.JWT_SECRET));
  app.use('/api/journeys', journeyRoutes(db));
  app.use('/api/bookings', requireAuth(config.JWT_SECRET), bookingRoutes(db, config, gateway));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(errorHandler(logger));
  return app;
}
