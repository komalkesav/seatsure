# SeatSure stage 2: the fixes, same test as stage 1

Single run of each scenario, in a 2-CPU sandbox. Numbers vary from run to run.

## What was changed

- **Atomic claim (`MODE=atomic`)**: finding a free seat and taking it is one step, so two requests can no longer read the same "free" seat. Implemented as one Lua script in Redis.
- **Expiring holds (`MODE=holds`)**: a booking request now only holds a seat for 10 s. The user must then pay. If they do not, the seat is released and given to a later user. A payment after the hold expired, or for a seat now held by someone else, is rejected (410). Confirmation is issued only on a successful payment.

## Test (same as stage 1)

- 200,000 booking attempts over 60 s (3,333 per s), one attempt per user, one train with 1,000 seats, open-loop load generator.
- Stand-in: seat inventory is in Redis, not MongoDB (none in the sandbox). In MongoDB the atomic claim would be a single `findOneAndUpdate` on one seat document. That is **not built or run here**.
- Payment is **simulated** by the load generator calling `/pay`. There is no Razorpay and no signed webhook.
- Payment behaviour in the holds run is an **assumption**, not a measurement: 70% of users who get a seat pay, the rest abandon; on-time payers pay 2 to 8 s after getting the seat; every tenth payer pays after the hold has expired.

## Results

| | Stage 1 raw (naive) | Stage 2 atomic | Stage 2 holds |
|---|---|---|---|
| Attempts sent / achieved rate | 200,000 / 3,333 per s | 200,000 / 3,333 per s | 200,000 / 3,333 per s |
| Seats in inventory | 1,000 | 1,000 | 1,000 |
| Confirmations issued | 9,101 | 1,000 | 1,000 |
| Seats confirmed to more than one passenger | 778 | 0 | 0 |
| Passengers holding no real seat | 8,101 | 0 | 0 |
| "Sold out" responses (409) | 190,899 | 199,000 | 198,483 |
| Seats granted (confirmed in atomic, held in holds) | n/a | 1,000 | 1,517 |
| Holds released after expiry | n/a | n/a | 517 |
| Payments: ok / rejected as expired / errors | n/a | n/a | 1,000 / 117 / 0 |
| Server errors (5xx) / client timeouts | 0 / 0 | 0 / 0 | 0 / 0 |
| Latency from scheduled send: p50 / p95 / p99 / max (ms) | 1.8 / 18.9 / 158 / 1,842 | 1.6 / 6.9 / 22 / 1,099 | 1.6 / 6.3 / 42 / 1,042 |
| Peak requests in flight on the server | 239 | 91 | 107 |

Checks: 1,000 + 199,000 = 200,000. 1,517 + 198,483 = 200,000. In holds: 1,517 holds = 1,000 confirmed + 517 released; 517 released = 400 abandoned + 117 paid too late. Payments: 1,000 ok + 117 rejected = 1,117 attempts; 1,117 + 400 abandoned = 1,517 holds.

## What this shows

- The double booking from stage 1 is gone in both modes: confirmations equal distinct seats equal inventory, checked against the server's own confirmation list.
- In holds mode, 517 seats that were held but not paid for were released and sold again, and no seat was confirmed twice, including when a late payer came back for a seat that had already been given to someone else.

## What this does not show

- Nothing here has been run on MongoDB. The Redis scripts demonstrate the idea, not the MongoDB implementation.
- Latency and in-flight differences are from one run on a shared 2-CPU sandbox. The naive version also made three Redis calls per request instead of one, so part of the gap is round trips. Do not quote them as a general speed-up.
- Still open: no waiting queue, so all 200,000 attempts still reach the booking endpoint; no bot blocking or per-user limit. In holds mode one user calling `/book` repeatedly would take several seats, and this test does not try that because each user attempts once.
- Not built: real payment, payment webhook, waitlist, live seat updates.
- Arrivals were evenly spread. A real opening-minute burst is front-loaded and spikier.
- The stage-1 numbers come from the earlier load generator. `loadgen.js` was extended with the pay step; with `PAY` unset it behaves as before, but the outcome key is now `confirmed_or_held_200` instead of `confirmed_200`.

## Files

- `server-fixed.js`, `loadgen.js`, `verify-fixed.js`, `run-fixed.sh` (stage 2); stage-1 files are unchanged except `loadgen.js`
- `results/`: raw JSON and logs for `atomic` and `holds`
- Run: `npm install`, start redis-server, then `./run-fixed.sh atomic atomic` and `./run-fixed.sh holds holds`
