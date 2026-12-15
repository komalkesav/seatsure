// k6 scenario B (stage 8): the whole flow, as the page does it.
//
// Each user joins the queue of a rush journey, checks in every 3 to 5 s with
// jitter (the page's own interval, PERFORMANCE rule 4) until admitted, and
// books once. With PAY=on, a user who got a seat then pays through the fake
// gateway (PAYMENTS=fake) and the signed webhook. With WAITLIST=on, a user who
// got "sold out" joins the waitlist and checks it every 3 to 5 s; a promoted
// user pays like the others.
//
// How users pay is an assumption, not a measurement (as in stage 2), chosen
// from the user number so the shares are exact:
//   70% pay 2 to 8 s after the seat is theirs;
//   20% never pay, so their hold runs out and the seat goes to the waitlist;
//   10% press pay in time but the payment completes after the pay window ran
//       out (a slow bank), so the webhook finds the hold lost: refund (I6).
// 5% of webhooks are delivered twice at once, as Razorpay may.
//
// Many users per VU: each VU runs its share of users side by side with async
// requests, so a user waiting in the queue does not hold a whole VU (one VU per
// user would mean 200,000 JavaScript runtimes). At most MAX_INFLIGHT requests per VU are
// in flight; the rest wait in k6 and the wait is recorded (client_held_back_ms),
// so the report can say when k6, not the API, held requests back.
//
// Users are synthetic: tokens are signed here with the run's JWT_SECRET, and
// each user sends its own made-up X-Forwarded-For, which the API trusts only
// because the run sets TRUST_PROXY=loopback. Rate limits stay on.
//
// k6 run -e JOURNEY_ID=... -e JWT_SECRET=... -e WEBHOOK_SECRET=... loadtest/scenario-b.js
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { setTimeout } from 'k6/timers';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4000';
const JOURNEY_ID = __ENV.JOURNEY_ID;
const JWT_SECRET = __ENV.JWT_SECRET;
const WEBHOOK_SECRET = __ENV.WEBHOOK_SECRET;
const USERS = Number(__ENV.USERS || 3000);
const ARRIVE_S = Number(__ENV.ARRIVE_S || 20); // users arrive evenly over this many seconds
const VUS = Number(__ENV.VUS || 50);
const MAX_INFLIGHT = Number(__ENV.MAX_INFLIGHT || 40); // per VU
const MAX_WAIT_S = Number(__ENV.MAX_WAIT_S || 300); // in the queue, then the user gives up
const PAY = (__ENV.PAY || 'on') === 'on';
const WAITLIST = (__ENV.WAITLIST || 'on') === 'on';
const PAY_WINDOW_S = Number(__ENV.PAY_WINDOW_S || 30); // the API's PAY_WINDOW_SECONDS, so late payers are late
const WAITLIST_WAIT_S = Number(__ENV.WAITLIST_WAIT_S || 240);
const OUT = __ENV.OUT || 'results/stage8/k6-summary.json';

if (!JOURNEY_ID || !JWT_SECRET) throw new Error('set JOURNEY_ID and JWT_SECRET');
if (PAY && !WEBHOOK_SECRET) throw new Error('PAY=on needs WEBHOOK_SECRET');

const ROUTES = ['queue_join', 'queue_status', 'book', 'pay', 'fake_pay', 'webhook', 'waitlist_join', 'waitlist_status'];
const thresholds = {};
// Thresholds that always pass, only so the summary has each route's own numbers.
for (const name of ROUTES) {
  thresholds[`http_req_duration{name:${name}}`] = ['max>=0'];
  thresholds[`http_reqs{name:${name}}`] = ['count>=0'];
}

export const options = {
  scenarios: {
    users: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${ARRIVE_S + MAX_WAIT_S + WAITLIST_WAIT_S + 3 * PAY_WINDOW_S + 120}s`,
    },
  },
  thresholds,
  summaryTrendStats: ['min', 'med', 'p(95)', 'p(99)', 'max'],
};

// Expected answers: 403 not admitted, 409 sold out or waitlist full, 410 hold gone, 429 limits.
http.setResponseCallback(http.expectedStatuses(200, 201, 403, 409, 410, 429));

const count = (name) => new Counter(name);
const m = {
  joinFailed: count('join_failed'),
  joinRetries: count('join_retries'),
  rejoined: count('queue_rejoined_after_not_in_queue'),
  gaveUp: count('queue_gave_up_waiting'),
  booked: count('outcome_booked_201'),
  soldOut: count('outcome_sold_out_409'),
  bookOther: count('outcome_book_other'),
  bookRetries: count('book_retries'),
  abandoned: count('pay_abandoned'),
  payStartFailed: count('pay_start_failed'),
  paymentsMade: count('payments_made'),
  webhooksOk: count('webhooks_ok'),
  webhooksFailed: count('webhooks_failed'),
  webhookDuplicates: count('webhooks_sent_twice'),
  wlJoined: count('waitlist_joined'),
  wlRefused: count('waitlist_refused'),
  wlPromoted: count('waitlist_promoted'),
  wlEnded: count('waitlist_ended_other'),
  wlGaveUp: count('waitlist_gave_up'),
  heldBack: count('client_held_back_requests'),
};
const queueWait = new Trend('queue_wait_ms', true);
const promotionWait = new Trend('waitlist_wait_ms', true);
const heldBackMs = new Trend('client_held_back_ms', true);

const sleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000));
const jitter = () => 3 + Math.random() * 2; // the page's check-in interval

// Per VU: at most MAX_INFLIGHT requests at once; a freed slot goes to the
// longest waiter.
let inflight = 0;
const waiters = [];
async function send(method, url, body, params) {
  if (inflight < MAX_INFLIGHT) inflight++;
  else {
    const t0 = Date.now();
    await new Promise((resolve) => waiters.push(resolve));
    m.heldBack.add(1);
    heldBackMs.add(Date.now() - t0);
  }
  try {
    return await http.asyncRequest(method, url, body, { timeout: '30s', ...params });
  } finally {
    const next = waiters.shift();
    if (next) next();
    else inflight--;
  }
}

const header = encoding.b64encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'rawurl');
function tokenFor(userId) {
  const now = Math.floor(Date.now() / 1000);
  const body = encoding.b64encode(JSON.stringify({ sub: userId, emailVerified: true, iat: now, exp: now + 7200 }), 'rawurl');
  return `${header}.${body}.${crypto.hmac('sha256', JWT_SECRET, `${header}.${body}`, 'base64rawurl')}`;
}

// A number in [0, 1) from the user number, spread so neighbours differ.
const share = (n) => (Math.imul(n + 1, 2654435761) >>> 0) / 4294967296;
const payKind = (n) => (share(n) < 0.7 ? 'on_time' : share(n) < 0.9 ? 'abandon' : 'late');
const errorOf = (res) => {
  try {
    return String(res.json('error'));
  } catch {
    return `status_${res.status}`;
  }
};

const WAITING = new Set(['waiting', 'pre_queue', 'opening']);
// As the page decides (web/src/components/QueuePanel.tsx and web/src/book.ts).
const queueRetryable = (res) => res.status === 0 || res.status === 429 || res.status >= 500;
const bookRetryable = (res) => res.status === 0 || res.status === 429 || (res.status === 409 && errorOf(res) === 'in_progress');
const retryAfter = (res) => Number(res.headers['Retry-After']) || 0;

async function user(n) {
  const userId = n.toString(16).padStart(24, '0');
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tokenFor(userId)}`,
    'X-Forwarded-For': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
  };
  const queueUrl = `${BASE_URL}/api/journeys/${JOURNEY_ID}/queue`;

  const joined = Date.now();
  const join = () => send('POST', queueUrl, null, { headers, tags: { name: 'queue_join' } });
  let res = await join();
  while (queueRetryable(res) && Date.now() - joined < MAX_WAIT_S * 1000) {
    m.joinRetries.add(1, { error: errorOf(res) });
    await sleep(retryAfter(res) || jitter());
    res = await join();
  }
  if (res.status !== 200) {
    m.joinFailed.add(1, { error: errorOf(res) });
    return;
  }
  let state = res.json('state');
  while (state !== 'admitted' && Date.now() - joined < MAX_WAIT_S * 1000) {
    await sleep(jitter());
    // Like the page: a user who lost the place (no check-in for 30 s) joins again at the back.
    const rejoin = state === 'not_in_queue';
    if (rejoin) m.rejoined.add(1);
    res = await send(rejoin ? 'POST' : 'GET', queueUrl, null, { headers, tags: { name: rejoin ? 'queue_join' : 'queue_status' } });
    if (res.status === 200) state = res.json('state');
    else if (!WAITING.has(state)) state = 'not_in_queue';
  }
  if (state !== 'admitted') {
    m.gaveUp.add(1, { last: String(state) });
    return;
  }
  queueWait.add(Date.now() - joined);

  const book = () =>
    send('POST', `${BASE_URL}/api/bookings`, JSON.stringify({ journeyId: JOURNEY_ID, class: 'SL' }), {
      headers: { ...headers, 'Idempotency-Key': `attempt-${n}` },
      tags: { name: 'book' },
    });
  res = await book();
  // Like the page: up to 20 tries, Retry-After (1 s if none) plus up to half a
  // second. Same key, so retries stay one booking.
  for (let tries = 1; bookRetryable(res) && tries < 20; tries++) {
    m.bookRetries.add(1, { error: errorOf(res) });
    await sleep((retryAfter(res) || 1) + Math.random() * 0.5);
    res = await book();
  }
  if (res.status === 201) {
    m.booked.add(1);
    if (PAY) await pay(n, headers, res.json('booking.id'));
  } else if (res.status === 409 && errorOf(res) === 'sold_out') {
    m.soldOut.add(1);
    if (WAITLIST) await waitlist(n, headers);
  } else {
    m.bookOther.add(1, { error: errorOf(res) });
  }
}

async function pay(n, headers, bookingId) {
  const kind = payKind(n);
  if (kind === 'abandon') {
    m.abandoned.add(1);
    return;
  }
  await sleep(1 + Math.random()); // reads the page, presses pay
  let res = await send('POST', `${BASE_URL}/api/bookings/${bookingId}/pay`, null, { headers, tags: { name: 'pay' } });
  if (res.status !== 200) {
    m.payStartFailed.add(1, { error: errorOf(res) });
    return;
  }
  const orderId = res.json('orderId');
  // In Checkout. On time: paid 2 to 8 s after the seat was theirs. Late: after the pay window.
  await sleep(kind === 'late' ? PAY_WINDOW_S + 5 + Math.random() * 5 : 1 + Math.random() * 5);
  res = await send('POST', `${BASE_URL}/api/fake-gateway/pay`, JSON.stringify({ orderId }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'fake_pay' },
  });
  if (res.status !== 200) {
    m.payStartFailed.add(1, { error: `fake_pay_${errorOf(res)}` });
    return;
  }
  m.paymentsMade.add(1, { kind });

  // What Razorpay sends next: payment.captured, signed with the webhook secret.
  const body = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: res.json('payment') } } });
  const deliver = () =>
    send('POST', `${BASE_URL}/api/payments/webhook`, body, {
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': crypto.hmac('sha256', WEBHOOK_SECRET, body, 'hex'),
        'x-razorpay-event-id': `evt_${orderId}`,
      },
      tags: { name: 'webhook' },
    });
  const twice = share(n * 7 + 3) < 0.05;
  if (twice) m.webhookDuplicates.add(1);
  const answers = await Promise.all(twice ? [deliver(), deliver()] : [deliver()]);
  for (const a of answers) {
    if (a.status === 200) m.webhooksOk.add(1);
    else m.webhooksFailed.add(1, { status: String(a.status) });
  }
}

async function waitlist(n, headers) {
  let res = await send('POST', `${BASE_URL}/api/journeys/${JOURNEY_ID}/waitlist`, JSON.stringify({ class: 'SL' }), {
    headers,
    tags: { name: 'waitlist_join' },
  });
  if (res.status !== 200 && res.status !== 201) {
    m.wlRefused.add(1, { error: errorOf(res) });
    return;
  }
  m.wlJoined.add(1);
  const since = Date.now();
  while (Date.now() - since < WAITLIST_WAIT_S * 1000) {
    await sleep(jitter());
    res = await send('GET', `${BASE_URL}/api/waitlist`, null, { headers, tags: { name: 'waitlist_status' } });
    if (res.status !== 200) continue;
    const entry = (res.json('entries') || []).find((e) => e.journeyId === JOURNEY_ID && e.class === 'SL');
    if (entry && entry.status === 'waiting') continue;
    if (entry && entry.status === 'done' && entry.booking && entry.booking.status === 'pending_payment') {
      m.wlPromoted.add(1);
      promotionWait.add(Date.now() - since);
      await pay(n, headers, entry.booking.id);
    } else {
      m.wlEnded.add(1, { status: entry ? `${entry.status}/${entry.booking ? entry.booking.status : 'none'}` : 'gone' });
    }
    return;
  }
  m.wlGaveUp.add(1);
}

// This VU's users are n = vu, vu + VUS, ...; user n arrives n * ARRIVE_S / USERS
// seconds after the scenario started.
export default async function () {
  const vu = exec.vu.idInTest - 1;
  const start = exec.scenario.startTime;
  const mine = [];
  for (let n = vu; n < USERS; n += VUS) {
    const at = start + (n * ARRIVE_S * 1000) / USERS;
    mine.push(sleep(Math.max(0, at - Date.now()) / 1000).then(() => user(n)));
  }
  await Promise.all(mine);
}

function values(data, name) {
  const metric = data.metrics[name];
  return metric ? metric.values : null;
}

export function handleSummary(data) {
  const routes = {};
  for (const name of ROUTES) {
    routes[name] = { reqs: values(data, `http_reqs{name:${name}}`), duration_ms: values(data, `http_req_duration{name:${name}}`) };
  }
  const counters = {};
  for (const c of Object.values(m)) counters[c.name] = values(data, c.name);
  const summary = {
    users_planned: USERS,
    arrive_s: ARRIVE_S,
    vus: VUS,
    max_inflight_per_vu: MAX_INFLIGHT,
    pay: PAY,
    waitlist: WAITLIST,
    counters,
    queue_wait_ms: values(data, 'queue_wait_ms'),
    waitlist_wait_ms: values(data, 'waitlist_wait_ms'),
    client_held_back_ms: values(data, 'client_held_back_ms'),
    http_reqs: values(data, 'http_reqs'),
    http_req_failed: values(data, 'http_req_failed'),
    http_req_duration_ms: values(data, 'http_req_duration'),
    routes,
  };
  return {
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    [OUT]: JSON.stringify({ summary, raw: data }, null, 2),
  };
}
