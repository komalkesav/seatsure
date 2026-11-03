'use strict';
// SeatSure stage 1: NAIVE booking server (baseline, no protections).
//
// Stand-in note: the real project uses MongoDB. This sandbox has no MongoDB, so the seat
// inventory lives in Redis. The booking logic is the same check-then-act pattern a naive
// MongoDB app would use:
//   step 1: find the first free seat      (like findOne({ status: 'free' }))
//   step 2: mark that seat as booked      (like updateOne({ _id: seat }, { status: 'booked' }))
// Nothing makes the two steps atomic, so concurrent requests can pick the same seat.
//
// Config (env): SEATS (default 1000), PORT (default 3000),
//               DB_LATENCY_MS (default 0): extra delay added before each database step to
//               imitate a networked database. It is an assumption, not a measurement.

const express = require('express');
const Redis = require('ioredis');
const { monitorEventLoopDelay } = require('perf_hooks');

const SEATS = parseInt(process.env.SEATS || '1000', 10);
const PORT = parseInt(process.env.PORT || '3000', 10);
const DB_LATENCY_MS = parseInt(process.env.DB_LATENCY_MS || '0', 10);

const KEY_SEATS = 'train:12345:seats';          // bitmap: bit i = 1 means seat i is booked
const KEY_CONF = 'train:12345:confirmations';   // list of "userId:seat", one entry per confirmation issued

const redis = new Redis();
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

const dbDelay = () => (DB_LATENCY_MS > 0 ? new Promise((r) => setTimeout(r, DB_LATENCY_MS)) : null);

let inFlight = 0;
let peakInFlight = 0;
let handled = 0;

const app = express();
app.use(express.json());

app.post('/book', async (req, res) => {
  inFlight++;
  if (inFlight > peakInFlight) peakInFlight = inFlight;
  try {
    const userId = req.body.userId;

    // Step 1: find the first free seat.
    await dbDelay();
    const seat = await redis.bitpos(KEY_SEATS, 0);
    if (seat >= SEATS) {
      res.status(409).json({ error: 'sold out' });
      return;
    }

    // Step 2: mark it booked. Another request may have picked the same seat in between.
    await dbDelay();
    await redis.setbit(KEY_SEATS, seat, 1);

    // Ground truth for the verifier: every confirmation the server tells a user about.
    await redis.rpush(KEY_CONF, `${userId}:${seat}`);
    res.status(200).json({ userId, seat });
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
    seats: SEATS,
    dbLatencyMs: DB_LATENCY_MS,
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
  await redis.del(KEY_SEATS, KEY_CONF);
  inFlight = 0;
  peakInFlight = 0;
  handled = 0;
  loopDelay.reset();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`naive server on :${PORT}, seats=${SEATS}, dbLatencyMs=${DB_LATENCY_MS}`);
});
