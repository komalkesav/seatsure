// Checks a running copy of the whole app through its front door (Nginx), the
// way a browser reaches it: the page, the API, gzip, register and login, a live
// seat socket, a booking and its cancel, and the webhook's signature check.
//
//   npm run smoke -- http://127.0.0.1:8080
//
// It needs a seeded journey without a rush (seat by seat, no queue). It books
// one seat and cancels it again, so it leaves one test user behind and no seat.
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { io, type Socket } from 'socket.io-client';

const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok   ${what}`);
}

async function call(path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.token) headers.set('authorization', `Bearer ${init.token}`);
  if (init.body) headers.set('content-type', 'application/json');
  const res = await fetch(base + path, { ...init, headers });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON (the page itself); the text is kept below.
  }
  return { status: res.status, body, text };
}

// fetch hides compression, so ask with node:http and look at the header.
function contentEncoding(path: string): Promise<string | undefined> {
  const url = new URL(base + path);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { headers: { 'accept-encoding': 'gzip' } }, (res) => {
      res.resume();
      resolve(res.headers['content-encoding']);
    });
    req.on('error', reject);
    req.end();
  });
}

function waitFor<T>(socket: Socket, event: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${event}" within ${timeoutMs} ms`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

async function main(): Promise<void> {
  console.log(`smoke test against ${base}`);

  const page = await call('/');
  check(page.status === 200 && page.text.includes('<div id="root">'), 'GET / serves the page');

  const health = await call('/api/health');
  check(health.status === 200 && health.body.ok === true, 'GET /api/health');

  const list = await call('/api/journeys');
  const journeys = (list.body.journeys ?? []) as { id: string; rush: boolean; classes: { code: string }[] }[];
  const journey = journeys.find((j) => !j.rush);
  check(journey, 'a journey without a rush exists (seed one first)');
  const cls = journey.classes[0]?.code;
  check(cls, 'the journey has a class');

  check((await contentEncoding(`/api/journeys/${journey.id}/seats`)) === 'gzip', 'the seat list comes gzipped');

  const email = `smoke-${Date.now()}-${randomBytes(3).toString('hex')}@example.com`;
  const password = randomBytes(12).toString('hex');
  const reg = await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
  check(reg.status === 201 && typeof reg.body.token === 'string', 'register');
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  check(login.status === 200 && typeof login.body.token === 'string', 'login');
  const token = login.body.token as string;

  // WebSocket only, as the page does: this fails if Nginx does not pass the upgrade on.
  const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false });
  try {
    await waitFor(socket, 'connect', 5000);
    check(true, 'live socket connects through the front door');
    const watched = (await socket.timeout(5000).emitWithAck('watch', journey.id)) as { seq?: number };
    check(typeof watched.seq === 'number', 'watch answers with the journey seq');
    const batch = waitFor<{ journeyId: string }>(socket, 'seats', 10_000);
    batch.catch(() => undefined); // awaited below; this only stops an early failure from also reporting it

    const booked = await call('/api/bookings', {
      method: 'POST',
      token,
      headers: { 'idempotency-key': randomUUID() },
      body: JSON.stringify({ journeyId: journey.id, class: cls }),
    });
    const booking = booked.body.booking as { id: string; status: string } | undefined;
    check(booked.status === 201 && booking?.status === 'pending_payment', 'book a seat (held, waiting for payment)');
    check((await batch).journeyId === journey.id, 'the booking arrives on the live socket');

    const cancelled = await call(`/api/bookings/${booking.id}/cancel`, { method: 'POST', token });
    check(cancelled.status === 200, 'cancel the booking (seat given back)');
  } finally {
    socket.close();
  }

  // Unsigned: refused either way. 503 means the Razorpay keys are not set.
  const hook = await call('/api/payments/webhook', {
    method: 'POST',
    headers: { 'x-razorpay-signature': 'not-a-signature' },
    body: '{}',
  });
  check(hook.status === 400 || hook.status === 503, `webhook refuses a bad signature (${hook.status} ${String(hook.body.error)})`);

  console.log('smoke test passed');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
