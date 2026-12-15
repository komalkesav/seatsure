// Opens WATCHERS seat maps on one journey through Socket.io, as the page does
// (stage 8), and records what reaches them while a k6 run books seats.
//
// For every socket: batches received, gaps in seq (a missed batch), resyncs.
// For every batch: how long after the first socket got it the last one did.
// For socket 0: when each seat first arrived as held, compared (same PC clock) with
//  - when that seat's first booking was written (MongoDB's createdAt), so the
//    delay includes the claim itself, which waits when claims queue up;
//  - when the API answered that booking's user 201 (the API's request log,
//    API_LOG), so the delay is what another person's seat map lags behind
//    the booker's own screen: the change stream, the wait for the next flush
//    (LIVE_FLUSH_MS) and sending. Negative: the seat map was first.
//
// Started by run-stage8.ps1, which writes READY_FILE's name and later creates
// STOP_FILE; the results go to OUT as JSON.
import { createHmac } from 'node:crypto';
import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { MongoClient, ObjectId } from 'mongodb';
import { io } from 'socket.io-client';

const env = process.env;
const BASE_URL = env.BASE_URL || 'http://127.0.0.1:4000';
const { JOURNEY_ID, JWT_SECRET, OUT, STOP_FILE, READY_FILE } = env;
const WATCHERS = Number(env.WATCHERS || 500);
if (!JOURNEY_ID || !JWT_SECRET || !OUT || !STOP_FILE || !READY_FILE) throw new Error('set JOURNEY_ID, JWT_SECRET, OUT, STOP_FILE, READY_FILE');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function tokenFor(userId) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: userId, emailVerified: true, iat: now, exp: now + 7200 })}`;
  return `${unsigned}.${createHmac('sha256', JWT_SECRET).update(unsigned).digest('base64url')}`;
}

const sockets = [];
const perSeq = new Map(); // seq -> { first, last, count }
const firstHeld = new Map(); // socket 0: seat id -> ms when first seen held
const totals = { connectErrors: 0, disconnects: 0, resyncs: 0, gaps: 0, socketsWithGaps: 0, watchErrors: 0 };

function open(i) {
  // Ids that no k6 user has: k6 users count up from 0.
  const userId = `ee${i.toString(16).padStart(22, '0')}`;
  const s = { batches: 0, gaps: 0, lastSeq: null, watching: false };
  const socket = io(BASE_URL, { transports: ['websocket'], auth: { token: tokenFor(userId) } });
  socket.on('connect', () => {
    socket.emit('watch', JOURNEY_ID, (reply) => {
      if (typeof reply?.seq !== 'number') {
        totals.watchErrors++;
        return;
      }
      s.lastSeq = reply.seq;
      s.watching = true;
    });
  });
  socket.on('connect_error', () => totals.connectErrors++);
  socket.on('disconnect', () => totals.disconnects++);
  socket.on('resync', () => totals.resyncs++);
  socket.on('seats', (batch) => {
    const now = Date.now();
    s.batches++;
    if (s.lastSeq !== null && batch.seq !== s.lastSeq + 1) s.gaps++;
    s.lastSeq = batch.seq;
    const seen = perSeq.get(batch.seq);
    if (seen) {
      seen.last = now;
      seen.count++;
    } else perSeq.set(batch.seq, { first: now, last: now, count: 1 });
    if (i === 0) for (const seat of batch.seats) if (seat.status === 'held' && !firstHeld.has(seat.id)) firstHeld.set(seat.id, now);
  });
  sockets.push({ socket, s });
}

// 100 sockets every 100 ms, so opening them is not itself a storm.
const started = Date.now();
for (let i = 0; i < WATCHERS; i += 100) {
  for (let j = i; j < Math.min(WATCHERS, i + 100); j++) open(j);
  await new Promise((r) => setTimeout(r, 100));
}
while (sockets.some((x) => !x.s.watching) && Date.now() - started < 60_000) await new Promise((r) => setTimeout(r, 200));
const watching = sockets.filter((x) => x.s.watching).length;
writeFileSync(READY_FILE, JSON.stringify({ watching, openSeconds: (Date.now() - started) / 1000 }));
console.log(`watching: ${watching} of ${WATCHERS}`);

while (!existsSync(STOP_FILE)) await new Promise((r) => setTimeout(r, 500));
for (const { socket } of sockets) socket.close();

const pct = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const stats = (values) => ({ n: values.length, median: pct(values, 50), p95: pct(values, 95), p99: pct(values, 99), max: pct(values, 100) });

for (const { s } of sockets) {
  totals.gaps += s.gaps;
  if (s.gaps > 0) totals.socketsWithGaps++;
}
const batches = [...perSeq.values()];
// Deliveries a socket that was watching should have had and did not.
const missedDeliveries = batches.reduce((n, b) => n + (watching - b.count), 0);

// Booking write to seat map, for seats socket 0 saw held.
const client = await MongoClient.connect(env.MONGO_URL || 'mongodb://127.0.0.1:27017/?replicaSet=rs0');
let delays = [];
let afterAnswer = [];
try {
  const ids = [...firstHeld.keys()].map((id) => new ObjectId(id));
  const firstBookings = await client
    .db(env.MONGO_DB || 'seatsure_load')
    .collection('bookings')
    .aggregate([
      { $match: { journeyId: new ObjectId(JOURNEY_ID), seatId: { $in: ids } } },
      { $sort: { createdAt: 1 } },
      { $group: { _id: '$seatId', at: { $first: '$createdAt' }, userId: { $first: '$userId' } } },
    ])
    .toArray();
  delays = firstBookings.map((b) => firstHeld.get(b._id.toHexString()) - b.at.getTime());

  if (env.API_LOG && existsSync(env.API_LOG)) {
    const seatOf = new Map(firstBookings.map((b) => [b.userId.toHexString(), b._id.toHexString()]));
    const answered = new Map(); // user -> when the API finished their first 201
    for await (const line of createInterface({ input: createReadStream(env.API_LOG) })) {
      if (!line.includes('"status":201')) continue;
      const e = JSON.parse(line);
      if (e.msg === 'request' && e.method === 'POST' && e.path === '/api/bookings' && seatOf.has(e.userId) && !answered.has(e.userId)) answered.set(e.userId, e.time);
    }
    afterAnswer = [...answered].map(([user, at]) => firstHeld.get(seatOf.get(user)) - at);
  }
} finally {
  await client.close();
}

writeFileSync(
  OUT,
  JSON.stringify(
    {
      watchers: WATCHERS,
      watching,
      ...totals,
      batchesSent: perSeq.size,
      batchesPerSocket: stats(sockets.map((x) => x.s.batches)),
      missedDeliveries,
      fanOutSpreadMs: stats(batches.filter((b) => b.count > 1).map((b) => b.last - b.first)),
      bookingToSeatMapMs: { note: 'socket 0, first hold of each seat, booking createdAt to batch arrival', ...stats(delays) },
      answerToSeatMapMs: { note: "socket 0, first hold of each seat, the API's 201 to that user (request log) to batch arrival", ...stats(afterAnswer) },
    },
    null,
    2,
  ),
);
console.log(`wrote ${OUT}`);
process.exit(0);
