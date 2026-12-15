// Reads a rush run's API log and writes when things happened at the server:
// when the users' first joins arrived (k6 plans 200,000 in 60 s, but it can
// fall behind), when the train sold out, and how much queue traffic came after
// that, plus k6's failed requests by kind. The full logs are too big for git;
// rush-timeline.json keeps the facts.
//
//   node loadtest/rush-timeline.mjs <run folder>
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('usage: rush-timeline.mjs <run folder>');

const firstJoin = new Map(); // userId -> arrival at the server (ms since epoch)
const held = []; // times of 201 answers to POST /api/bookings
const requests = []; // [arrival, "METHOD path status"]
const admissionRounds = []; // [time, admitted, skipped]
let t0 = null;

for await (const line of createInterface({ input: createReadStream(join(dir, 'api.full.log')), crlfDelay: Infinity })) {
  if (!line.startsWith('{')) continue;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    continue;
  }
  if (e.msg === 'admissions') admissionRounds.push([e.time, e.admitted ?? 0, e.skipped ?? 0]);
  if (e.msg !== 'request' || e.path === '/api/health') continue;
  const arrived = e.time - (e.ms ?? 0);
  t0 = t0 === null ? arrived : Math.min(t0, arrived);
  const path = String(e.path).split('?')[0].replace(/[0-9a-f]{24}/g, ':id');
  requests.push([arrived, `${e.method} ${path} ${e.status}`]);
  if (e.method === 'POST' && path === '/api/journeys/:id/queue' && e.status === 200 && e.userId && !firstJoin.has(e.userId)) {
    firstJoin.set(e.userId, arrived);
  }
  if (e.method === 'POST' && path === '/api/bookings' && e.status === 201) held.push(e.time);
}

// k6's failed requests by kind (refused, timed out, ...), from its own log.
const k6Errors = new Map();
try {
  for await (const line of createInterface({ input: createReadStream(join(dir, 'k6-stderr.full.log')), crlfDelay: Infinity })) {
    const m = /msg="Request Failed" error="(.*)"$/.exec(line);
    if (!m) continue;
    const kind = m[1].replace(/^(Get|Post) \\"[^\\]*\\": /, '').replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:port');
    k6Errors.set(kind, (k6Errors.get(kind) ?? 0) + 1);
  }
} catch {
  // no k6 log: leave the counts empty
}

const s = (t) => Math.round((t - t0) / 100) / 10; // seconds after the first request, one decimal
const joins = [...firstJoin.values()].sort((a, b) => a - b);
const at = (share) => (joins.length ? s(joins[Math.min(joins.length - 1, Math.ceil(joins.length * share) - 1)]) : null);
held.sort((a, b) => a - b);
const soldOutAt = held.length >= 1000 ? held[999] : null;

const after = new Map();
let totalAfter = 0;
if (soldOutAt !== null) {
  for (const [t, key] of requests) {
    if (t <= soldOutAt) continue;
    after.set(key, (after.get(key) ?? 0) + 1);
    totalAfter++;
  }
}
const roundsAfter = soldOutAt === null ? [] : admissionRounds.filter(([t]) => t > soldOutAt);

const out = {
  note: 'Seconds are counted from the first request the API logged (health check excluded). Arrival = log time minus the request\'s ms.',
  requestsLogged: requests.length,
  k6FailedRequestsByKind: Object.fromEntries([...k6Errors].sort((a, b) => b[1] - a[1])),
  firstJoins: {
    users: joins.length,
    secondsUntil: { '50%': at(0.5), '90%': at(0.9), '99%': at(0.99), all: at(1) },
    within60s: joins.filter((t) => t - t0 <= 60_000).length,
  },
  seatsHeld: held.length,
  thousandthHoldAnsweredAtS: soldOutAt === null ? null : s(soldOutAt),
  lastRequestAtS: requests.length ? s(requests.reduce((m, [t]) => Math.max(m, t), -Infinity)) : null,
  afterSoldOut:
    soldOutAt === null
      ? null
      : {
          requests: totalAfter,
          byRoute: Object.fromEntries([...after].sort((a, b) => b[1] - a[1])),
          admissionRounds: roundsAfter.length,
          admitted: roundsAfter.reduce((n, [, a]) => n + a, 0),
          skipped: roundsAfter.reduce((n, [, , k]) => n + k, 0),
        },
};
writeFileSync(join(dir, 'rush-timeline.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
