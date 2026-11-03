'use strict';
// SeatSure stage 1: verifier. Reads the server's ground-truth confirmation list from Redis
// and reports how many seats were confirmed to more than one passenger.

const Redis = require('ioredis');

const SEATS = parseInt(process.env.SEATS || '1000', 10);
const KEY_CONF = 'train:12345:confirmations';

(async () => {
  const redis = new Redis();
  const conf = await redis.lrange(KEY_CONF, 0, -1);
  const perSeat = new Map();
  const perUser = new Map();
  for (const entry of conf) {
    const [user, seat] = entry.split(':');
    perSeat.set(seat, (perSeat.get(seat) || 0) + 1);
    perUser.set(user, (perUser.get(user) || 0) + 1);
  }
  const counts = [...perSeat.values()];
  const result = {
    seatsInInventory: SEATS,
    confirmationsIssued: conf.length,
    distinctSeatsConfirmed: perSeat.size,
    seatsConfirmedMoreThanOnce: counts.filter((c) => c > 1).length,
    mostConfirmationsForOneSeat: counts.length ? Math.max(...counts) : 0,
    passengersWithoutARealSeat: conf.length - perSeat.size,
    overbookedBy: Math.max(0, conf.length - SEATS),
    usersConfirmedMoreThanOnce: [...perUser.values()].filter((c) => c > 1).length,
  };
  console.log(JSON.stringify(result, null, 2));
  await redis.quit();
})();
