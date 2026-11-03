# SeatSure stage 1: baseline results (naive server, no protections)

Single run of each scenario, in a 2-CPU sandbox. Numbers vary from run to run.

## Test

- Load: 200,000 booking attempts sent evenly over 60 s (3,333 requests/s), one attempt per user, all for one train with 1,000 seats. Open-loop: each attempt is sent on schedule whether or not earlier ones finished.
- Server: Express with check-then-act seat allocation. Step 1 finds the first free seat, step 2 marks it booked. Nothing makes the two steps atomic.
- Stand-in: the seat inventory is in Redis, not MongoDB (no MongoDB available in the sandbox). The race is the same pattern as findOne followed by updateOne.
- Scenario "raw": no added delay. Scenario "3 ms": 3 ms added before each database step, an assumption that imitates a networked database. It is not a measurement.
- Load generator: custom Node script (undici), not k6. k6 could not be installed in the sandbox.

## Results

| | raw | 3 ms per DB step |
|---|---|---|
| Attempts sent / achieved rate | 200,000 / 3,333 per s | 200,000 / 3,333 per s |
| Confirmations issued (inventory = 1,000 seats) | 9,101 | 18,056 |
| Seats confirmed to more than one passenger | 778 of 1,000 | 999 of 1,000 |
| Most passengers confirmed for one seat | 134 | 183 |
| Passengers holding no real seat | 8,101 | 17,056 |
| "Sold out" responses (409) | 190,899 | 181,944 |
| Server errors (5xx) / client timeouts | 0 / 0 | 0 / 0 |
| Latency from scheduled send: p50 / p95 / p99 / max | 1.8 / 18.9 / 158 / 1,842 ms | 5.1 / 12.6 / 145 / 1,611 ms |
| Peak requests in flight on the server | 239 | 248 |
| Load generator dispatch lag: mean / max | 0.9 / 70 ms | 0.8 / 40 ms |

Check: 9,101 + 190,899 = 200,000 and 18,056 + 181,944 = 200,000.

## What this shows

- The naive allocation is badly wrong under concurrency. With 1,000 seats it issued 9 to 18 times as many confirmations, and a longer database delay made it worse.
- Every confirmation was recorded by the server itself (ground truth), and each user attempted once, so the extra confirmations are real double bookings, not retries.

## What this does not show

- The server did not overload. At 3,333 requests/s this stand-in answered everything with no errors or timeouts, so the "server melts down" failure did not appear. Only the correctness failure did.
- Latency and throughput numbers are specific to this sandbox (2 CPUs shared by the server, Redis and the load generator) and to the Redis stand-in. They do not transfer to MongoDB or to real hardware.
- Arrivals were evenly spread. A real opening-minute burst is front-loaded and spikier.
- The event-loop delay figures include the 10 ms sampling interval of the monitor, so they overstate the real delay.
- Nothing here has been run against MongoDB. The MongoDB parts (transactions, unique index) still need to be built and checked on a machine with a MongoDB replica set.

## Files

- server-naive.js, loadgen.js, verify.js, run-baseline.sh, package.json
- results/: raw JSON and logs for both runs
- Run: `npm install`, start redis-server, then `./run-baseline.sh raw 0` and `./run-baseline.sh db3ms 3`
