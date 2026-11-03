'use strict';
// SeatSure load generator (open loop).
//
// Sends TOTAL booking attempts spread evenly over DURATION_S seconds. "Open loop" means a new
// attempt is sent on schedule whether or not earlier ones have finished, like real users
// arriving independently of how slow the server is. Latency is measured from each attempt's
// scheduled send time, so queueing inside this client is counted rather than hidden.
//
// Optional pay step (PAY=1, for the server's holds mode): a user who got a seat pays later.
// These are ASSUMPTIONS about user behaviour, not measurements:
//   PAY_PERCENT of users who get a seat go on to pay; the rest abandon.
//   Of the payers, every tenth pays too late (after the hold has expired).
//   On-time payers pay between 2 and 8 s after getting the seat.
//
// Config (env): TOTAL (200000), DURATION_S (60), TARGET (http://127.0.0.1:3000),
//               CONNECTIONS (512), TIMEOUT_MS (10000), LABEL, OUT (results file),
//               PAY (0), HOLD_TTL_MS (10000), PAY_PERCENT (70)

const { Pool } = require('undici');
const { performance } = require('perf_hooks');
const fs = require('fs');

const TOTAL = parseInt(process.env.TOTAL || '200000', 10);
const DURATION_S = parseInt(process.env.DURATION_S || '60', 10);
const TARGET = process.env.TARGET || 'http://127.0.0.1:3000';
const CONNECTIONS = parseInt(process.env.CONNECTIONS || '512', 10);
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS || '10000', 10);
const LABEL = process.env.LABEL || 'run';
const OUT = process.env.OUT || `loadgen-${LABEL}.json`;
const PAY = process.env.PAY === '1';
const HOLD_TTL_MS = parseInt(process.env.HOLD_TTL_MS || '10000', 10);
const PAY_PERCENT = parseInt(process.env.PAY_PERCENT || '70', 10);

const pool = new Pool(TARGET, {
  connections: CONNECTIONS,
  pipelining: 1,
  headersTimeout: TIMEOUT_MS,
  bodyTimeout: TIMEOUT_MS,
});

const intervalMs = (DURATION_S * 1000) / TOTAL;
const latency = new Float64Array(TOTAL);
const status = new Int16Array(TOTAL); // HTTP status, or -1 for a client-side error or timeout
let sent = 0;
let done = 0;
let maxDispatchLagMs = 0;
let sumDispatchLagMs = 0;
let lastDispatchAt = 0;
let finished = false;
const t0 = performance.now();

// pay-step bookkeeping
const pay = { holdsGranted: 0, abandonedByDesign: 0, payAttempts: 0, payConfirmed_200: 0, payRejectedExpired_410: 0, payError: 0 };
let payPending = 0;

const consume = (r) => (r.body.dump ? r.body.dump() : r.body.text());

function schedulePay(i, seat) {
  pay.holdsGranted++;
  if (i % 100 >= PAY_PERCENT) {
    pay.abandonedByDesign++;
    return;
  }
  const late = i % 10 === 3;
  const delay = late ? HOLD_TTL_MS + 2000 : 2000 + ((i * 7919) % 6000);
  payPending++;
  setTimeout(() => {
    pay.payAttempts++;
    pool
      .request({
        path: '/pay',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: i, seat }),
      })
      .then(async (r) => {
        await consume(r);
        if (r.statusCode === 200) pay.payConfirmed_200++;
        else if (r.statusCode === 410) pay.payRejectedExpired_410++;
        else pay.payError++;
      })
      .catch(() => {
        pay.payError++;
      })
      .finally(() => {
        payPending--;
        maybeFinish();
      });
  }, delay);
}

function fire(i, scheduledAt) {
  const dispatchLag = performance.now() - scheduledAt;
  if (dispatchLag > maxDispatchLagMs) maxDispatchLagMs = dispatchLag;
  sumDispatchLagMs += dispatchLag;

  pool
    .request({
      path: '/book',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: i }),
    })
    .then(async (r) => {
      status[i] = r.statusCode;
      if (PAY && r.statusCode === 200) {
        const body = await r.body.json();
        schedulePay(i, body.seat);
      } else {
        await consume(r);
      }
    })
    .catch(() => {
      status[i] = -1;
    })
    .finally(() => {
      latency[i] = performance.now() - scheduledAt;
      done++;
      maybeFinish();
    });
}

const timer = setInterval(() => {
  const elapsed = performance.now() - t0;
  const due = Math.min(TOTAL, Math.floor(elapsed / intervalMs) + 1);
  while (sent < due) {
    fire(sent, t0 + sent * intervalMs);
    sent++;
  }
  if (sent >= TOTAL) {
    lastDispatchAt = performance.now() - t0;
    clearInterval(timer);
  }
}, 1);

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function maybeFinish() {
  if (!finished && done === TOTAL && payPending === 0) {
    finished = true;
    finish();
  }
}

function finish() {
  const totalMs = performance.now() - t0;
  const counts = { confirmed_or_held_200: 0, sold_out_409: 0, server_error_5xx: 0, client_error_or_timeout: 0, other: 0 };
  for (let i = 0; i < TOTAL; i++) {
    const s = status[i];
    if (s === 200) counts.confirmed_or_held_200++;
    else if (s === 409) counts.sold_out_409++;
    else if (s >= 500) counts.server_error_5xx++;
    else if (s === -1) counts.client_error_or_timeout++;
    else counts.other++;
  }
  const sorted = Float64Array.from(latency).sort();
  const result = {
    label: LABEL,
    config: { TOTAL, DURATION_S, CONNECTIONS, TIMEOUT_MS, targetRatePerSec: Math.round(TOTAL / DURATION_S), PAY, HOLD_TTL_MS, PAY_PERCENT },
    achieved: {
      allAttemptsDispatchedInSec: +(lastDispatchAt / 1000).toFixed(2),
      achievedSendRatePerSec: Math.round(TOTAL / (lastDispatchAt / 1000)),
      allResponsesReceivedInSec: +(totalMs / 1000).toFixed(2),
      meanDispatchLagMs: +(sumDispatchLagMs / TOTAL).toFixed(2),
      maxDispatchLagMs: +maxDispatchLagMs.toFixed(2),
    },
    outcomes: counts,
    ...(PAY ? { payStep: pay } : {}),
    latencyMsFromScheduledSend: {
      p50: +percentile(sorted, 50).toFixed(2),
      p95: +percentile(sorted, 95).toFixed(2),
      p99: +percentile(sorted, 99).toFixed(2),
      max: +sorted[sorted.length - 1].toFixed(2),
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  pool.close().then(() => process.exit(0));
}
