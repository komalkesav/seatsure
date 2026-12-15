// Reads every run folder in results/stage8 and writes results/stage8/summary.json
// and summary.md: one row per run, every number taken from that run's files
// (and the API CPU per request worked out from two of them), so the report
// quotes numbers that can be traced to results/.
//
//   node loadtest/summarize-stage8.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'results/stage8'; // another folder: trial runs
// Windows PowerShell writes a byte order mark, and its ">" writes UTF-16.
function read(path) {
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
  return JSON.parse(text.replace(/^﻿/, ''));
}
const r1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
const r0 = (n) => (n == null ? null : Math.round(n));

const runs = [];
for (const label of readdirSync(dir)) {
  const run = join(dir, label);
  const p = read(join(run, 'processes.json'));
  const k6 = read(join(run, 'k6-summary.json'))?.summary;
  if (!p || !k6) continue;
  const verify = read(join(run, 'verify.json'));
  const log = read(join(run, 'api-log-summary.json'));
  const watchers = read(join(run, 'watchers.json'));
  const machine = read(join(run, 'machine.json'));
  const mongoBefore = read(join(run, 'mongo-before.json'));
  const mongoAfter = read(join(run, 'mongo-after.json'));
  const mongoDelta = (pick) => (mongoBefore && mongoAfter ? pick(mongoAfter) - pick(mongoBefore) : null);
  const busy = (p.pcCpuBusyPercentEachSecond ?? []).slice().sort((a, b) => a - b);
  const count = (name) => k6.counters?.[name]?.count ?? 0;
  const dur = (route) => k6.routes?.[route]?.duration_ms;
  const reqs = (route) => k6.routes?.[route]?.reqs?.count ?? 0;
  const serverRoute = (prefix) => log?.routes.filter((r) => r.route.startsWith(prefix)) ?? [];

  runs.push({
    label,
    setup: {
      scenario: p.scenario, seats: p.seats ?? 1000, users: p.users, arriveS: p.arriveS, opensInS: p.opensInS, workers: p.workers,
      admitPerSecond: p.admitPerSecond, holdSeconds: p.holdSeconds, payWindowSeconds: p.payWindowSeconds, payments: p.payments,
      live: p.live, watchers: p.watchers, profiled: p.profileSeconds > 0, k6Vus: p.vus, maxInflightPerVu: p.maxInflightPerVu,
      freeRamGBAtStart: machine?.freeRamGBAtStart, cpuBusyPercentBeforeStart: machine?.cpuBusyPercentBeforeStart,
    },
    k6: {
      requests: k6.http_reqs?.count ?? null,
      requestsPerSecond: r0(k6.http_reqs?.rate),
      failedShare: k6.http_req_failed?.rate ?? null,
      durationMs: k6.http_req_duration_ms,
      // Scenario Q (stage 5's script) names its counters differently and has no routes.
      outcomes: k6.counters ?? {
        booked: k6.booked_201?.count, soldOut: k6.sold_out_409?.count, notAdmitted: k6.not_admitted_403?.count,
        rateLimited: k6.rate_limited_429?.count, gaveUp: k6.gave_up_waiting?.count, claimBusyRetries: k6.claim_busy_retries?.count,
        iterations: k6.iterations?.count, droppedIterations: k6.dropped_iterations?.count,
      },
      queueWaitMs: k6.queue_wait_ms,
      waitlistWaitMs: k6.waitlist_wait_ms ?? null,
      heldBackInK6: k6.counters ? { requests: count('client_held_back_requests'), ms: k6.client_held_back_ms } : null,
      routes: k6.routes ? Object.fromEntries(Object.keys(k6.routes).filter((r) => reqs(r) > 0).map((r) => [r, { n: reqs(r), ...dur(r) }])) : null,
    },
    api: {
      cpuSeconds: p.apiCpuSeconds,
      cpuSecondsPerProcess: p.apiCpuSecondsPerProcess,
      requestsLogged: log?.requests ?? null,
      cpuMsPerRequest: log?.requests ? r1((p.apiCpuSeconds * 1000) / log.requests) : null,
      peakMB: p.apiPeakWorkingSetMB,
      serverMsByRoute: log?.routes.slice(0, 14) ?? null,
      peakInFlight: log?.peakInFlight ?? null,
      bookingServerMs: serverRoute('POST /api/bookings '),
      preQueueOpened: log?.preQueueOpened ?? [],
      admissions: log?.admissions ?? null,
      paymentOutcomes: log?.payments ?? null,
      warnings: log ? Object.fromEntries(Object.entries(log.otherMessages).filter(([k]) => /^(warn|error|fatal)/.test(k))) : null,
    },
    others: {
      mongodCpuSeconds: p.mongodCpuSeconds, mongodPeakMB: p.mongodPeakWorkingSetMB,
      mongoWriteConflicts: mongoDelta((m) => m.writeConflicts),
      mongoOps: mongoBefore ? Object.fromEntries(Object.keys(mongoAfter.opcounters).map((k) => [k, mongoDelta((m) => m.opcounters[k])])) : null,
      mongoScannedKeys: mongoDelta((m) => m.scannedKeys),
      mongoScannedObjects: mongoDelta((m) => m.scannedObjects),
      redisCpuSeconds: p.redisCpuSeconds, redisCommands: p.redisCommands,
      k6CpuSeconds: p.k6CpuSeconds, k6PeakMB: p.k6PeakWorkingSetMB, watchersCpuSeconds: p.watchersCpuSeconds,
      wallSeconds: p.wallSeconds,
      pcCpuBusyPercent: busy.length ? { median: busy[Math.floor(busy.length / 2)], max: busy[busy.length - 1], seconds: busy.length } : null,
    },
    verify: verify && {
      allPass: verify.checks.every((c) => c.ok),
      failed: verify.checks.filter((c) => !c.ok),
      seats: verify.seats, bookings: verify.bookings, liveBookings: verify.liveBookings, paidBookings: verify.paidBookings,
      claimsPerSecondMax: verify.claimsPerSecond?.max,
    },
    watchers,
  });
}

writeFileSync(join(dir, 'summary.json'), JSON.stringify({ note: 'written by loadtest/summarize-stage8.mjs from the run folders', runs }, null, 2));

const cell = (v) => (v == null ? '-' : String(v));
const rows = [
  ['run', 'users', 'workers', 'live/maps', 'k6 req/s', 'failed %', 'booked', 'queue wait p50/p95 s', 'API CPU s', 'API CPU ms/req', 'mongod CPU s', 'Redis CPU s', 'k6 CPU s', 'PC busy % med/max', 'verify'],
  ...runs.map((r) => [
    r.label, r.setup.users, r.setup.workers, `${r.setup.live}/${r.setup.watchers}`, r.k6.requestsPerSecond,
    r.k6.failedShare == null ? null : r1(r.k6.failedShare * 100),
    r.k6.outcomes.outcome_booked_201?.count ?? r.k6.outcomes.booked,
    r.k6.queueWaitMs ? `${r1(r.k6.queueWaitMs.med / 1000)}/${r1(r.k6.queueWaitMs['p(95)'] / 1000)}` : null,
    r.api.cpuSeconds, r.api.cpuMsPerRequest, r.others.mongodCpuSeconds, r.others.redisCpuSeconds, r.others.k6CpuSeconds,
    r.others.pcCpuBusyPercent ? `${r.others.pcCpuBusyPercent.median}/${r.others.pcCpuBusyPercent.max}` : null,
    r.verify ? (r.verify.allPass ? 'pass' : 'FAIL') : null,
  ]),
];
const md = rows.map((row, i) => `| ${row.map(cell).join(' | ')} |${i === 0 ? `\n|${row.map(() => '---').join('|')}|` : ''}`).join('\n');
writeFileSync(join(dir, 'summary.md'), `<!-- written by loadtest/summarize-stage8.mjs -->\n\n${md}\n`);
console.log(md);
