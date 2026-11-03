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
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return Env.parse(env);
}
