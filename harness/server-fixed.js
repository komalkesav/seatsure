'use strict';
// SeatSure stage 2: FIXED booking server.
//
// Stand-in note: the real project uses MongoDB; this sandbox has none, so the seat inventory
// lives in Redis. Each fix is a Lua script, and Redis runs a script start to finish with
// nothing else interleaved, so "find a free seat and take it" can no longer race.
// In MongoDB the same idea is a single findOneAndUpdate on one seat document, which is atomic.
//
// MODE=atomic : find the first free seat and book it in one atomic step (no payment step).
// MODE=holds  : find the first free seat and HOLD it for HOLD_TTL_MS. The user then calls
//               /pay. A hold that is not paid in time is released and the seat can be given
//               to someone else. A late payment is rejected.
//
// Config (env): MODE (atomic), SEATS (1000), PORT (3000), HOLD_TTL_MS (10000)

const express = require('express');
const Redis = require('ioredis');
const { monitorEventLoopDelay } = require('perf_hooks');

const MODE = process.env.MODE || 'atomic';
const SEATS = parseInt(process.env.SEATS || '1000', 10);
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOLD_TTL_MS = parseInt(process.env.HOLD_TTL_MS || '10000', 10);

const P = 'train:12345:';
const K = {
  taken: P + 'taken',          // bitmap: 1 = seat is booked or currently held
  holds: P + 'holds',          // sorted set: seat -> hold expiry time (ms)
  owner: P + 'holdowner',      // hash: seat -> user who holds it
  conf: P + 'confirmations',   // list of "userId:seat", one entry per confirmation issued
  confirmed: P + 'confirmed',  // bitmap: 1 = seat is paid and confirmed (holds mode)
  stats: P + 'stats',          // hash of counters
};

const redis = new Redis();

// atomic mode: find the first free seat, book it, record the confirmation. One step.
redis.defineCommand('claimAtomic', {
  numberOfKeys: 2,
  lua: `
    local pos = redis.call('BITPOS', KEYS[1], 0)
    if pos >= tonumber(ARGV[1]) then return -1 end
    redis.call('SETBIT', KEYS[1], pos, 1)
    redis.call('RPUSH', KEYS[2], ARGV[2] .. ':' .. pos)
    return pos
  `,
});

// holds mode: release expired holds, then find the first free seat and hold it.
redis.defineCommand('claimHold', {
  numberOfKeys: 4,
  lua: `
    local t = redis.call('TIME')
    local now = t[1] * 1000 + math.floor(t[2] / 1000)
    local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, 500)
    for _, s in ipairs(expired) do
      redis.call('SETBIT', KEYS[1], tonumber(s), 0)
      redis.call('ZREM', KEYS[2], s)
      redis.call('HDEL', KEYS[3], s)
      redis.call('HINCRBY', KEYS[4], 'holds_expired', 1)
    end
    local pos = redis.call('BITPOS', KEYS[1], 0)
    if pos >= tonumber(ARGV[1]) then return -1 end
    redis.call('SETBIT', KEYS[1], pos, 1)
    redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), pos)
    redis.call('HSET', KEYS[3], pos, ARGV[3])
    return pos
  `,
});

// holds mode: confirm a seat only if this user still holds it and the hold has not expired.
redis.defineCommand('payHold', {
  numberOfKeys: 4,
  lua: `
    local t = redis.call('TIME')
    local now = t[1] * 1000 + math.floor(t[2] / 1000)
    local expiry = redis.call('ZSCORE', KEYS[1], ARGV[1])
    if not expiry then return 0 end
    if tonumber(expiry) <= now then return 0 end
    if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end
    redis.call('ZREM', KEYS[1], ARGV[1])
    redis.call('HDEL', KEYS[2], ARGV[1])
    redis.call('SETBIT', KEYS[4], tonumber(ARGV[1]), 1)
    redis.call('RPUSH', KEYS[3], ARGV[2] .. ':' .. ARGV[1])
    return 1
  `,
});

const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

let inFlight = 0;
let peakInFlight = 0;
let handled = 0;

const app = express();
app.use(express.json());

app.post('/book', async (req, res) => {
  inFlight++;
  if (inFlight > peakInFlight) peakInFlight = inFlight;
  try {
    const userId = String(req.body.userId);
    const seat =
      MODE === 'atomic'
        ? await redis.claimAtomic(K.taken, K.conf, SEATS, userId)
        : await redis.claimHold(K.taken, K.holds, K.owner, K.stats, SEATS, HOLD_TTL_MS, userId);
    if (seat < 0) {
      res.status(409).json({ error: 'sold out' });
      return;
    }
    // atomic mode: this is a confirmed booking. holds mode: this is a hold, pay within the TTL.
    res.status(200).json({ userId, seat });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  } finally {
    inFlight--;
    handled++;
  }
});

app.post('/pay', async (req, res) => {
  inFlight++;
  if (inFlight > peakInFlight) peakInFlight = inFlight;
  try {
    if (MODE !== 'holds') {
      res.status(400).json({ error: 'no payment step in this mode' });
      return;
    }
    const ok = await redis.payHold(K.holds, K.owner, K.conf, K.confirmed, String(req.body.seat), String(req.body.userId));
    if (ok === 1) res.status(200).json({ confirmed: true });
    else res.status(410).json({ error: 'hold expired or not yours' });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  } finally {
    inFlight--;
    handled++;
  }
});

app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.get('/stats', (_req, res) => {
  res.json({
    mode: MODE,
    seats: SEATS,
    holdTtlMs: HOLD_TTL_MS,
    handled,
    peakInFlight,
    eventLoopDelayMs: {
      mean: +(loopDelay.mean / 1e6).toFixed(2),
      p99: +(loopDelay.percentile(99) / 1e6).toFixed(2),
      max: +(loopDelay.max / 1e6).toFixed(2),
    },
  });
});

app.post('/reset', async (_req, res) => {
  await redis.del(...Object.values(K));
  inFlight = 0;
  peakInFlight = 0;
  handled = 0;
  loopDelay.reset();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`fixed server on :${PORT}, mode=${MODE}, seats=${SEATS}, holdTtlMs=${HOLD_TTL_MS}`);
});
