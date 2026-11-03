'use strict';
// SeatSure stage 2: verifier for the fixed server. Reads the server's ground-truth
// confirmation list from Redis and checks it, then accounts for every seat.

const Redis = require('ioredis');

const SEATS = parseInt(process.env.SEATS || '1000', 10);
const P = 'train:12345:';

(async () => {
  const redis = new Redis();
  const conf = await redis.lrange(P + 'confirmations', 0, -1);
  const perSeat = new Map();
  const perUser = new Map();
  for (const entry of conf) {
    const [user, seat] = entry.split(':');
    perSeat.set(seat, (perSeat.get(seat) || 0) + 1);
    perUser.set(user, (perUser.get(user) || 0) + 1);
  }
  const counts = [...perSeat.values()];
  const taken = await redis.bitcount(P + 'taken');
  const confirmedBitmap = await redis.bitcount(P + 'confirmed');
  const holdsOpen = await redis.zcard(P + 'holds');
  const stats = await redis.hgetall(P + 'stats');
  const result = {
    seatsInInventory: SEATS,
    confirmationsIssued: conf.length,
    distinctSeatsConfirmed: perSeat.size,
    seatsConfirmedMoreThanOnce: counts.filter((c) => c > 1).length,
    passengersWithoutARealSeat: conf.length - perSeat.size,
    overbookedBy: Math.max(0, conf.length - SEATS),
    usersConfirmedMoreThanOnce: [...perUser.values()].filter((c) => c > 1).length,
    seatsMarkedTakenAtEnd: taken,
    seatsConfirmedInBitmapAtEnd: confirmedBitmap, // holds mode only
    holdsStillOpenAtEnd: holdsOpen,               // holds mode only
    holdsReleasedAfterExpiry: parseInt(stats.holds_expired || '0', 10), // holds mode only
  };
  console.log(JSON.stringify(result, null, 2));
  await redis.quit();
})();
