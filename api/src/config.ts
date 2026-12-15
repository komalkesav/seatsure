import { z } from 'zod';

// Unset or empty: payments are off and their routes answer 503.
const optional = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());

const Env = z.object({
  PORT: z.coerce.number().int().nonnegative().default(4000),
  MONGO_URL: z.string().min(1),
  MONGO_DB: z.string().min(1).default('seatsure'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  HOLD_SECONDS: z.coerce.number().int().positive().default(600),
  SWEEP_EVERY_MS: z.coerce.number().int().positive().default(5000),
  ORPHAN_AFTER_SECONDS: z.coerce.number().int().positive().default(60),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // HTTP processes. Keep 1 while Socket.io (stage 7) runs inside the API: more
  // than one needs sticky sessions and the Socket.io adapter.
  API_WORKERS: z.coerce.number().int().min(1).max(16).default(1),
  // How long the hold lasts once payment starts (MICRO_DESIGN section 4).
  PAY_WINDOW_SECONDS: z.coerce.number().int().positive().default(300),
  // Razorpay test-mode keys. Only ever read from .env.
  RAZORPAY_KEY_ID: optional,
  RAZORPAY_KEY_SECRET: optional,
  RAZORPAY_WEBHOOK_SECRET: optional,
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  // Every key starts with this, so several apps (or test files) can share one Redis.
  REDIS_PREFIX: z.string().default('seatsure:'),
  // Users let in from each rush queue per second (MICRO_DESIGN section 6). 250
  // because one API process answered 250 booking attempts a second cleanly on
  // the owner's laptop (RESULTS-stage3.md, run a4); it is not a measured limit
  // of any other machine.
  ADMIT_PER_SECOND: z.coerce.number().int().positive().default(250),
  // "off" only for load tests that measure the claim alone (scenario A).
  RATE_LIMITS: z.enum(['on', 'off']).default('on'),
  // Express "trust proxy": empty trusts nobody, so X-Forwarded-For is ignored.
  // Behind Nginx on the same host: "loopback".
  TRUST_PROXY: z.string().default(''),
  // At most this share of a class's seats can be on its waitlist (STAGES.md
  // stage 7). 25 follows a reported IRCTC rule; it is a policy choice, not a measurement.
  WAITLIST_CAP_PERCENT: z.coerce.number().int().min(0).max(100).default(25),
  // Seat changes are sent to open seat maps in one batch per journey this often (MICRO_DESIGN section 9).
  LIVE_FLUSH_MS: z.coerce.number().int().positive().default(250),
  // "off" only to measure what live seat updates cost (stage 8).
  LIVE_UPDATES: z.enum(['on', 'off']).default('on'),
  // "fake" only for load tests: an in-memory gateway stands in for Razorpay, so
  // no money moves. The webhook, confirm and refund code are the real ones.
  PAYMENTS: z.enum(['razorpay', 'fake']).default('razorpay'),
}).superRefine((env, ctx) => {
  if (env.PAYMENTS !== 'fake') return;
  const refuse = (message: string) => ctx.addIssue({ code: 'custom', message });
  // Real keys next to the fake would make it unclear which one took a payment.
  if (env.RAZORPAY_KEY_ID || env.RAZORPAY_KEY_SECRET) refuse('PAYMENTS=fake refuses to run while RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is set');
  if (!env.RAZORPAY_WEBHOOK_SECRET) refuse('PAYMENTS=fake needs RAZORPAY_WEBHOOK_SECRET: the load test signs its webhooks with it');
  // The fake keeps its orders in one process's memory.
  if (env.API_WORKERS > 1) refuse('PAYMENTS=fake needs API_WORKERS=1');
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return Env.parse(env);
}
