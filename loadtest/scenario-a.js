// k6 scenario A (MICRO_DESIGN section 12): direct claim, no queue.
// ATTEMPTS booking attempts spread evenly over DURATION_S seconds, one attempt
// per user, open loop: k6 starts each attempt on schedule whatever the server
// does, and counts the ones it could not start as dropped_iterations.
//
// Users are synthetic: each attempt signs its own HS256 token with the API's
// JWT_SECRET for a made-up user id, so register/login (bcrypt) is not part of
// this test.
//
// k6 run -e JOURNEY_ID=... -e JWT_SECRET=... loadtest/scenario-a.js
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';
const JOURNEY_ID = __ENV.JOURNEY_ID;
const JWT_SECRET = __ENV.JWT_SECRET;
const ATTEMPTS = Number(__ENV.ATTEMPTS || 200000);
const DURATION_S = Number(__ENV.DURATION_S || 60);
const OUT = __ENV.OUT || 'results/stage3/k6-summary.json';

if (!JOURNEY_ID || !JWT_SECRET) throw new Error('set JOURNEY_ID and JWT_SECRET');

export const options = {
  scenarios: {
    rush: {
      executor: 'constant-arrival-rate',
      rate: ATTEMPTS,
      timeUnit: `${DURATION_S}s`,
      duration: `${DURATION_S}s`,
      preAllocatedVUs: Number(__ENV.PRE_VUS || 1000),
      maxVUs: Number(__ENV.MAX_VUS || 3000),
      gracefulStop: '30s',
    },
  },
  discardResponseBodies: true,
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max'],
};

// "Sold out" is an expected answer, so only other statuses count as failed requests.
http.setResponseCallback(http.expectedStatuses(201, 409));

const held = new Counter('outcome_held_201');
const soldOut = new Counter('outcome_sold_out_409');
const other = new Counter('outcome_other');

const header = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');

function tokenFor(userId) {
  const now = Math.floor(Date.now() / 1000);
  const body = encoding.b64encode(JSON.stringify({ sub: userId, iat: now, exp: now + 3600 }), 'rawurl');
  const signature = crypto.hmac('sha256', JWT_SECRET, `${header}.${body}`, 'base64rawurl');
  return `${header}.${body}.${signature}`;
}

export default function () {
  const n = exec.scenario.iterationInTest;
  const userId = n.toString(16).padStart(24, '0');
  const res = http.post(`${BASE_URL}/api/bookings`, JSON.stringify({ journeyId: JOURNEY_ID, class: 'SL' }), {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenFor(userId)}`,
      'Idempotency-Key': `attempt-${n}`,
    },
    timeout: '30s',
  });
  // Each user tries once, so a 409 here can only be "sold out", never "already booked".
  if (res.status === 201) held.add(1);
  else if (res.status === 409) soldOut.add(1);
  else other.add(1, { status: String(res.status) });
}

function metric(data, name) {
  const m = data.metrics[name];
  return m ? m.values : null;
}

export function handleSummary(data) {
  const summary = {
    attempts_planned: ATTEMPTS,
    duration_s: DURATION_S,
    iterations: metric(data, 'iterations'),
    dropped_iterations: metric(data, 'dropped_iterations'),
    held_201: metric(data, 'outcome_held_201'),
    sold_out_409: metric(data, 'outcome_sold_out_409'),
    other: metric(data, 'outcome_other'),
    http_reqs: metric(data, 'http_reqs'),
    http_req_failed: metric(data, 'http_req_failed'),
    http_req_duration_ms: metric(data, 'http_req_duration'),
    vus_max: metric(data, 'vus_max'),
  };
  return {
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    [OUT]: JSON.stringify({ summary, raw: data }, null, 2),
  };
}
