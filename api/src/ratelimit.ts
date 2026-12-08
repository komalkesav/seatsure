import type { Request, RequestHandler, Response } from 'express';
import type { Redis } from 'ioredis';
import { LuaScript, type RedisKeys } from './redis';

// Token bucket (MICRO_DESIGN section 7): a bucket holds up to `capacity`
// tokens and refills at `perSecond`; each request takes one. One script reads,
// refills, takes and writes, so two requests can never spend the same token.
// Time comes from Redis, so API processes with drifting clocks agree.
// KEYS: the bucket. ARGV: capacity, tokens per second.
// Answers {1, 0} when a token was taken, or {0, ms until one is back}.
const TAKE = new LuaScript(`
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(saved[1]) or capacity
local at = tonumber(saved[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - at) * rate / 1000)
local taken, wait = 0, 0
if tokens >= 1 then
  tokens = tokens - 1
  taken = 1
else
  wait = math.ceil((1 - tokens) * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity * 1000 / rate))
return {taken, wait}
`);

// Stricter on what costs the most or matters in a rush (register, login,
// queue join, booking) than on reads. These are policy choices, not measured
// limits; a person using the site never comes near them.
export const RULES = {
  ip: { capacity: 60, perSecond: 30 }, // per address, every request: only stops floods
  auth: { capacity: 10, perSecond: 10 / 60 }, // per address: bcrypt makes each try expensive
  otpSend: { capacity: 3, perSecond: 3 / 600 }, // per user: 3 codes per 10 minutes; a real provider charges per email
  queueJoin: { capacity: 5, perSecond: 5 / 60 }, // per user
  queueStatus: { capacity: 5, perSecond: 1 }, // per user: the page asks every 3 to 5 s
  booking: { capacity: 5, perSecond: 1 }, // per user
  waitlistJoin: { capacity: 5, perSecond: 5 / 60 }, // per user, like the queue join (stage 7)
} as const;

export type RuleName = keyof typeof RULES;

export interface Limits {
  redis: Redis;
  keys: RedisKeys;
  enabled: boolean;
}

// The client address. It is the forwarded one only when TRUST_PROXY names the
// proxy; otherwise anyone could pick a new address per request.
export const byIp = (req: Request) => req.ip ?? 'unknown';

// When Redis fails: 'open' lets the request through (it stays correct, MongoDB
// decides seats), 'closed' answers 503 (rush routes, which need Redis anyway).
export function rateLimit(
  limits: Limits,
  rule: RuleName,
  id: (req: Request, res: Response) => string,
  onRedisError: 'open' | 'closed',
): RequestHandler {
  if (!limits.enabled) return (_req, _res, next) => next();
  const { capacity, perSecond } = RULES[rule];
  return async (req, res, next) => {
    let reply: [number, number];
    try {
      reply = (await TAKE.run(limits.redis, [limits.keys.bucket(rule, id(req, res))], [capacity, perSecond])) as [number, number];
    } catch {
      if (onRedisError === 'open') return next();
      res.status(503).json({ error: 'queue_unavailable' });
      return;
    }
    if (reply[0] === 1) return next();
    res.set('Retry-After', String(Math.max(1, Math.ceil(reply[1] / 1000))));
    res.status(429).json({ error: 'rate_limited' });
  };
}
