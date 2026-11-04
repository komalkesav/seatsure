# Stage 5 results: the waiting queue in front of the claim

## What ran

- **Scenario Q** (`loadtest/scenario-q.js`, run by `loadtest/run-scenario-q.ps1`): 1,500 synthetic users arrive evenly over 10 s (150 a second, open loop) at a rush journey with 1,000 seats. Each one joins the queue, checks in every 3 to 5 s with random jitter until admitted, then books once. `ADMIT_PER_SECOND=50`, rate limits on, each user with its own made-up `X-Forwarded-For` (`TRUST_PROXY=loopback`). Runs q1 and q2.
- **Scenario A, same arrivals, no queue** (`loadtest/run-scenario-a.ps1 -Stage stage5 -Label a-noqueue -Attempts 1500 -DurationS 10`): the same 1,500 users at 150 a second, each booking at once, rate limits off, journey without the rush flag. One run.
- After each run, `scripts/verify.ts` read MongoDB: invariants I1 to I4, and **claims per second**, the bookings per second of `createdAt`. Every request that reaches the claim writes its booking first, so this counts what the claim saw, not what k6 sent.

Machine: the owner's laptop, Intel Core i5-10210U (4 cores, 8 threads), 7.8 GB RAM, Windows 11. MongoDB 8.2.6 as a one-node replica set (mongodb-memory-server, `npm run db:local`), Redis-compatible Memurai Developer 4.1.2 (reports Redis 7.2.5), Node 22.23.2, k6 1.2.3. k6, the API (one process), MongoDB and Memurai all on this one PC. 2026-11-04.

## Results

| Run | Users started by k6 | Booked (201) | Sold out (409) | Claims reaching MongoDB | Seconds with claims | Claims per second, average | Busiest second |
|---|---|---|---|---|---|---|---|
| a-noqueue | 1,500 | 1,000 | 500 | 1,005 | 8 | 125.6 | 153 |
| q1 | 1,179 (322 dropped by k6) | 1,000 | 179 | 1,002 | 21 | 47.7 | 123 |
| q2 | 1,500 | 1,000 | 500 | 1,005 | 23 | 43.7 | 120 |

Claims per second, second by second (from `verify.json`):
- a-noqueue: 153 151 150 150 150 150 98 3
- q1: 9 80 123 70 24 3 34 67 88 67 44 30 26 36 69 72 61 44 45 9 1
- q2: 15 84 120 65 19 3 34 78 80 66 30 25 39 56 76 54 44 33 43 37 1 2 1

All three runs: every invariant check passed (no seat with two live bookings, no user with two, 1,000 seats held, no live booking without its seat). No 429s and no failed requests in k6.

Sold-out shortcut: of the 500 "sold out" answers in q2 and in a-noqueue, 5 reached MongoDB (they wrote the 5 cancelled bookings); the other 495 were answered from the Redis flag.

Other measurements (q2): time from joining to being admitted, median 12.1 s, p95 21.1 s, max 24.3 s. HTTP answer time over all 7,555 requests, median 2.2 ms, p95 17.7 ms, p99 50.5 ms. API process CPU 16.5 s, mongod CPU 4.0 s, over 37.4 s of wall time. Memurai's CPU was not measured: the run script could not read it (it runs as a Windows service), and it reported 0.

## What it shows

- Without the queue, requests reached the claim at the rate they arrived: 150 a second until the seats were gone, about 7 s.
- With the queue at 50 a second, claims averaged 43.7 and 47.7 a second over 21 to 23 s, at or under the configured rate.
- **But not in every second.** In both queue runs, the third second had 120 and 123 claims, about 2.4 times the configured 50, and a few later seconds went above 50 as well. The cause: a user learns they were admitted only at their next check-in, 3 to 5 s later, so users admitted by several rounds book in the same second. With admission alone, "no more than the configured rate" is met on average, not per second.
- With the claim limit added (q3, q4, below), claims reached MongoDB at 50 a second until sold out: no second above 50 in q4, and at most 52 in q3, counted by the API's clock.

## After adding the claim limit (runs q3, q4)

What changed (owner's OK, 2026-11-04): for a rush journey, a counter per second of Redis's clock lets at most `ADMIT_PER_SECOND` bookings reach the claim each second; the rest get 429 `claim_busy` with `Retry-After: 1`, and scenario Q's users wait that long plus up to 0.5 s of jitter, then retry with the same idempotency key. Same settings as q2 otherwise (1,500 users at 150 a second, 50 a second, 1,500 pre-allocated VUs).

| Run | Users started by k6 | Booked (201) | Sold out (409) | Retries after 429 | Claims reaching MongoDB | Seconds with claims | Claims per second, average | Busiest second |
|---|---|---|---|---|---|---|---|---|
| q3 | 1,501 | 1,000 | 501 | 637 | 1,007 | 24 | 42.0 | 52 |
| q4 | 1,501 | 1,000 | 501 | 692 | 1,010 | 24 | 42.1 | 50 |

Claims per second, second by second:
- q3: 50 50 51 49 51 49 50 50 50 50 51 49 51 49 50 51 49 50 52 48 1 3 1 2
- q4: 4 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 50 1 2 3

Both runs: every invariant check passed, 1,000 seats held, no failed requests in k6. Time from joining to being admitted: median 12.3 s (q3) and 12.1 s (q4), max 24.5 s in both. HTTP answer time over all requests: p95 59.0 ms and 52.9 ms, p99 160.1 ms and 68.5 ms (q2 without the limit: p95 17.7 ms, p99 50.5 ms). k6 counted 1,501 users, one more than planned.

The seconds above 50 in q3 (51 and one 52) come in pairs with the next second (51 then 49, 52 then 48), each pair adding to 100. A likely reason, not shown by the run: the counter uses Redis's clock when the slot is taken, while `createdAt` is the API's clock a few milliseconds later, so a booking that took a slot at the very end of a second is counted in the next one.

## What it does not show

- Two queue runs before the claim limit, two after, and one comparison run; no spread beyond what is shown.
- Real users waiting for "retry in 1 s": the 429s cost each retried user a second or two, and the answer times went up (p95 17.7 ms to 53 to 59 ms), measured with everything on one PC.
- One small machine running k6, the API, MongoDB and Memurai together; no number here says what a server would do.
- 1,500 users. Not the 200,000-in-60-s rush (stage 8).
- Synthetic users with tokens signed by k6: no register or login, no browser, no payments.
- Users that behave: one join, check-ins on schedule, one booking. No bots, no closed tabs, no retries.
- Memurai, not Redis itself. Production (stage 9) uses Redis from docker-compose.
- Claims per second is counted per wall-clock second of `createdAt` on the API's clock, so a burst across a second boundary is split in two.
