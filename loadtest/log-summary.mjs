// Reads the API's log from a run (pino JSON lines) and writes the small facts
// the stage 8 report needs, because the full log of a big run is too large for
// git. Ids in paths become :id, so each route is one row.
//
//   node loadtest/log-summary.mjs <api.full.log> <out.json>
import { createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('usage: log-summary.mjs <api log> <out json>');

const routes = new Map(); // "GET /api/... 200" -> ms values
const spans = []; // [start, end, "METHOD path"]: what was in the API at once
const messages = new Map(); // "level message" -> count
const opened = [];
const admissions = { rounds: 0, admitted: 0, skipped: 0, firstAt: null, lastAt: null };
const payments = new Map();
let lines = 0;
let notJson = 0;
let first = null;
let last = null;

const LEVELS = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  lines++;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    notJson++;
    continue;
  }
  first ??= e.time;
  last = e.time;
  if (e.msg === 'request') {
    const path = String(e.path).split('?')[0].replace(/[0-9a-f]{24}/g, ':id');
    const key = `${e.method} ${path} ${e.status}`;
    let ms = routes.get(key);
    if (!ms) routes.set(key, (ms = []));
    ms.push(e.ms);
    spans.push([e.time - e.ms, e.time, `${e.method} ${path}`]);
    continue;
  }
  const key = `${LEVELS[e.level] ?? e.level} ${e.msg}`;
  messages.set(key, (messages.get(key) ?? 0) + 1);
  if (e.msg === 'pre-queue opened') opened.push({ at: new Date(e.time).toISOString(), placed: e.placed, ms: e.ms });
  if (e.msg === 'admissions') {
    admissions.rounds++;
    admissions.admitted += e.admitted ?? 0;
    admissions.skipped += e.skipped ?? 0;
    admissions.firstAt ??= new Date(e.time).toISOString();
    admissions.lastAt = new Date(e.time).toISOString();
  }
  if (e.msg === 'payment handled' || e.msg === 'payment not confirmed') {
    payments.set(e.outcome, (payments.get(e.outcome) ?? 0) + 1);
  }
}

// Requests inside the API at once (logged when they finish, with their duration).
const edges = spans.flatMap(([from, to, route]) => [[from, 1, route], [to, -1, route]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
const now = new Map();
const peak = new Map();
let inside = 0;
let peakAll = 0;
for (const [, step, route] of edges) {
  now.set(route, (now.get(route) ?? 0) + step);
  peak.set(route, Math.max(peak.get(route) ?? 0, now.get(route)));
  inside += step;
  peakAll = Math.max(peakAll, inside);
}
// Bookings started and finished in each second from the first request.
const t0 = edges.length ? edges[0][0] : 0;
const perSecond = (pick) => {
  const out = [];
  for (const [from, to, route] of spans) {
    if (route !== 'POST /api/bookings') continue;
    const sec = Math.floor((pick(from, to) - t0) / 1000);
    out[sec] = (out[sec] ?? 0) + 1;
  }
  const first = out.findIndex((n) => n !== undefined);
  return { fromSecond: first, counts: Array.from(out.slice(first), (n) => n ?? 0) };
};

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const routeRows = [...routes]
  .map(([route, ms]) => {
    ms.sort((a, b) => a - b);
    return { route, count: ms.length, msMedian: pct(ms, 50), msP95: pct(ms, 95), msP99: pct(ms, 99), msMax: ms[ms.length - 1] };
  })
  .sort((a, b) => b.count - a.count);

writeFileSync(
  output,
  JSON.stringify(
    {
      note: "ms is the API's own time per request (from the request log), without time spent in the network or in k6",
      lines,
      notJson,
      firstAt: first && new Date(first).toISOString(),
      lastAt: last && new Date(last).toISOString(),
      requests: routeRows.reduce((n, r) => n + r.count, 0),
      routes: routeRows,
      peakInFlight: { all: peakAll, byRoute: Object.fromEntries([...peak].sort((a, b) => b[1] - a[1])) },
      bookingsStartedPerSecond: perSecond((from) => from),
      bookingsFinishedPerSecond: perSecond((_, to) => to),
      preQueueOpened: opened,
      admissions,
      payments: Object.fromEntries(payments),
      otherMessages: Object.fromEntries([...messages].sort((a, b) => b[1] - a[1])),
    },
    null,
    2,
  ),
);
