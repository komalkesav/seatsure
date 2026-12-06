// k6 scenario Q (stage 5): the rush through the waiting queue.
// USERS users arrive evenly over ARRIVE_S seconds (open loop). Each one joins
// the queue of a rush journey, checks in every 3 to 5 s with random jitter (as
// the page will, PERFORMANCE rule 4) until admitted, then books once.
//
// What it is for: the bookings' createdAt in MongoDB (scripts/verify.ts,
// claimsPerSecond) shows how fast requests reached the claim, to compare with
// ADMIT_PER_SECOND and with scenario A, where they arrive unqueued.
//
// Users are synthetic: tokens are signed here with the API's JWT_SECRET, and
// each user sends its own made-up X-Forwarded-For, which the API trusts only
// because the run sets TRUST_PROXY=loopback. Rate limits stay on.
//
// k6 run -e JOURNEY_ID=... -e JWT_SECRET=... loadtest/scenario-q.js
import { sleep } from 'k6';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';
const JOURNEY_ID = __ENV.JOURNEY_ID;
const JWT_SECRET = __ENV.JWT_SECRET;
const USERS = Number(__ENV.USERS || 1500);
const ARRIVE_S = Number(__ENV.ARRIVE_S || 10);
const MAX_WAIT_S = Number(__ENV.MAX_WAIT_S || 240);
const OUT = __ENV.OUT || 'results/stage5/k6-summary.json';

if (!JOURNEY_ID || !JWT_SECRET) throw new Error('set JOURNEY_ID and JWT_SECRET');

export const options = {
  scenarios: {
    rush: {
      executor: 'constant-arrival-rate',
      rate: USERS,
      timeUnit: `${ARRIVE_S}s`,
      duration: `${ARRIVE_S}s`,
      preAllocatedVUs: Number(__ENV.PRE_VUS || 500),
      maxVUs: Number(__ENV.MAX_VUS || 2000),
      // Users still waiting when arrivals stop must be allowed to finish.
      gracefulStop: `${MAX_WAIT_S + 30}s`,
    },
  },
  discardResponseBodies: false,
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max'],
};

// 403 (not admitted yet), 409 (sold out) and 429 (claim limit, retried) are expected answers.
http.setResponseCallback(http.expectedStatuses(200, 201, 403, 409, 429));

const outcome = {
  booked: new Counter('outcome_booked_201'),
  soldOut: new Counter('outcome_sold_out_409'),
  notAdmitted: new Counter('outcome_not_admitted_403'),
  limited: new Counter('outcome_rate_limited_429'),
  gaveUp: new Counter('outcome_gave_up_waiting'),
  other: new Counter('outcome_other'),
};
const waitMs = new Trend('queue_wait_ms', true);
const claimRetries = new Counter('claim_busy_retries');

const header = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');

function tokenFor(userId) {
  const now = Math.floor(Date.now() / 1000);
  const body = encoding.b64encode(JSON.stringify({ sub: userId, emailVerified: true, iat: now, exp: now + 3600 }), 'rawurl');
  const signature = crypto.hmac('sha256', JWT_SECRET, `${header}.${body}`, 'base64rawurl');
  return `${header}.${body}.${signature}`;
}

export default function () {
  const n = exec.scenario.iterationInTest;
  const userId = n.toString(16).padStart(24, '0');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tokenFor(userId)}`,
    // One made-up address per user: 10.x.y.z from the user number.
    'X-Forwarded-For': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
  };
  const queueUrl = `${BASE_URL}/api/journeys/${JOURNEY_ID}/queue`;

  const joined = Date.now();
  let res = http.post(queueUrl, null, { headers, timeout: '30s' });
  let state = res.status === 200 ? res.json('state') : null;
  while (state === 'waiting' && Date.now() - joined < MAX_WAIT_S * 1000) {
    sleep(3 + Math.random() * 2);
    res = http.get(queueUrl, { headers, timeout: '30s' });
    state = res.status === 200 ? res.json('state') : state;
  }
  if (state !== 'admitted') {
    if (res.status === 429) outcome.limited.add(1);
    else outcome.gaveUp.add(1, { last: String(state) });
    return;
  }
  waitMs.add(Date.now() - joined);

  const book = () =>
    http.post(`${BASE_URL}/api/bookings`, JSON.stringify({ journeyId: JOURNEY_ID, class: 'SL' }), {
      headers: { ...headers, 'Idempotency-Key': `attempt-${n}` },
      timeout: '30s',
    });
  res = book();
  // The claim limit (429 claim_busy): wait as told, plus jitter so the retries
  // do not all land at the start of the same second. Same key, so it is one booking.
  for (let tries = 0; res.status === 429 && res.json('error') === 'claim_busy' && tries < 60; tries++) {
    claimRetries.add(1);
    sleep(Number(res.headers['Retry-After'] || 1) + Math.random() * 0.5);
    res = book();
  }
  if (res.status === 201) outcome.booked.add(1);
  else if (res.status === 409) outcome.soldOut.add(1);
  else if (res.status === 403) outcome.notAdmitted.add(1);
  else if (res.status === 429) outcome.limited.add(1);
  else outcome.other.add(1, { status: String(res.status) });
}

function metric(data, name) {
  const m = data.metrics[name];
  return m ? m.values : null;
}

export function handleSummary(data) {
  const summary = {
    users_planned: USERS,
    arrive_s: ARRIVE_S,
    iterations: metric(data, 'iterations'),
    dropped_iterations: metric(data, 'dropped_iterations'),
    booked_201: metric(data, 'outcome_booked_201'),
    sold_out_409: metric(data, 'outcome_sold_out_409'),
    not_admitted_403: metric(data, 'outcome_not_admitted_403'),
    rate_limited_429: metric(data, 'outcome_rate_limited_429'),
    gave_up_waiting: metric(data, 'outcome_gave_up_waiting'),
    other: metric(data, 'outcome_other'),
    queue_wait_ms: metric(data, 'queue_wait_ms'),
    claim_busy_retries: metric(data, 'claim_busy_retries'),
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
