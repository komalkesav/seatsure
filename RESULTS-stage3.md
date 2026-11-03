# SeatSure stage 3: the core on MongoDB, scenario A

One run of each configuration, on the owner's laptop. Numbers vary from run to run.

## What ran

- **App:** the stage 3 API (Node 22.23.2, Express 5, MongoDB driver 7.8.0): JWT check, booking written first, then an atomic seat claim (MICRO_DESIGN sections 1 and 2). Sweeper on, every 5 s. `LOG_LEVEL=warn`, so no per-request log lines.
- **Database:** MongoDB 8.2.6 as a one-node replica set (WiredTiger), on the same PC. It is the real `mongod` that mongodb-memory-server downloads, started by `npm run db:local`, with data in a temp folder. Docker is not installed, so the docker-compose `mongo:7.0` was not used.
- **Load:** k6 1.2.3, `loadtest/scenario-a.js`. One journey, 1,000 seats in one class. Each attempt is a new user (k6 signs a token for a made-up user id with the run's secret) sending one `POST /api/bookings` with its own idempotency key. Open loop (`constant-arrival-rate`): k6 starts attempts on schedule; when all its VUs are busy waiting for answers, it cannot start the next one and counts it as dropped.
- **Hold length 600 s,** longer than the run, so every seat granted is still held when the verifier reads the database. The 10 s hold that MICRO_DESIGN gives for load tests would let holds run out and be re-sold during the run, which tests something else.
- **Machine:** Intel Core i5-10210U (4 cores, 8 threads), 7.8 GB RAM with about 1 GB available before the runs, Windows 11 Home 10.0.26200, on AC power, Balanced plan. k6, the API, mongod and the owner's open apps share it.

| Run | Attempts over 60 s | Claim version |
|---|---|---|
| a1 | 200,000 (3,333 per s) | first version: one query with `$or` |
| a2 | 200,000 (3,333 per s) | split into two hinted steps (commit db45efc) |
| a3 | 24,000 (400 per s) | split |
| a4 | 15,000 (250 per s) | split |
| a5 | 200,000 (3,333 per s) | split, API as 3 worker processes (see "More API processes") |
| a6 | 24,000 (400 per s) | split, 3 worker processes |

## Results

Runs a1 to a4, one API process:

| | a1 | a2 | a3 | a4 |
|---|---|---|---|---|
| Attempts k6 started | 28,683 | 29,686 | 23,125 | 15,000 |
| Attempts k6 could not start (dropped) | 171,332 | 170,316 | 876 | 0 |
| Seat held (201) | 1,000 | 1,000 | 1,000 | 1,000 |
| Sold out (409) | 21,142 | 22,272 | 22,125 | 14,000 |
| Connection refused by the API's PC | 6,541 | 6,414 | 0 | 0 |
| Latency (k6 `http_req_duration`), median / p95 / p99 / max, ms | 4,996 / 8,210 / 9,580 / 10,032 | 5,073 / 6,435 / 6,733 / 6,892 | 2,404 / 2,842 / 2,956 / 3,013 | 13 / 17 / 220 / 312 |
| Most k6 VUs in use | 2,000 (the cap) | 2,000 (the cap) | 1,139 | 300 |
| API process: CPU seconds / peak memory | 65.1 / 374 MB | 69.8 / 380 MB | 68.7 / 289 MB | 42.4 / 175 MB |
| mongod: CPU seconds / peak memory | 168.5 / 221 MB | 84.1 / 221 MB | 83.2 / 221 MB | 55.0 / 226 MB |
| Length of the k6 run, s | 65.9 | 65.8 | 64.5 | 63.1 |

The verifier (`scripts/verify.ts`, reading MongoDB after each run) found the same end state every time:

| | a1 | a2 | a3 | a4 |
|---|---|---|---|---|
| Seats held / seats in the journey | 1,000 / 1,000 | 1,000 / 1,000 | 1,000 / 1,000 | 1,000 / 1,000 |
| Live bookings | 1,000 | 1,000 | 1,000 | 1,000 |
| Bookings closed as sold out | 21,142 | 22,272 | 22,125 | 14,000 |
| I1: seats claimed by more than one live booking | 0 | 0 | 0 | 0 |
| I1: held seats whose booking is not live, or not the holder's | 0 | 0 | 0 | 0 |
| I3: held seats beyond the seats in the journey | 0 | 0 | 0 | 0 |
| I4: users with more than one live booking | 0 | 0 | 0 | 0 |
| Live bookings that no seat points to | 0 | 0 | 0 | 0 |

(I2, confirmed bookings, also 0: nothing is confirmed before payments exist.)

Checks:
- Started attempts add up: a1 1,000 + 21,142 + 6,541 = 28,683; a2 1,000 + 22,272 + 6,414 = 29,686; a3 1,000 + 22,125 = 23,125; a4 1,000 + 14,000 = 15,000.
- Every "sold out" answer left exactly one closed booking (the verifier's count equals the 409 count). Refused connections never reached the API and left nothing behind.
- Started plus dropped is 200,015 (a1), 200,002 (a2) and 24,001 (a3): k6's own counts, a few more than planned.
- All 6,541 (a1) and 6,414 (a2) failed requests in `k6.log` are "connection actively refused"; none timed out. In those two runs k6 counts them at 0 ms in the latency figures.

## Why the claim changed between a1 and a2

`$indexStats` after a1: the seats index `(journeyId, coach, number)` was used 22,144 times, `(status, holdExpiresAt)` 8 times. After a2: the claim index `(journeyId, class, status, coach, number)` 23,273 times, `(status, holdExpiresAt)` 22,281 times.

The first claim was one query: free, or held with a run-out hold. MongoDB picked its plan while seats were free (walk the seats in order, stop at the first free one) and kept reusing it from its plan cache after the train sold out. Every "sold out" claim then read all 1,000 held seats to find nothing. The split claim asks for a free seat first and only then for a run-out hold, each with an index hint. From `results/stage3/explain-claim.txt` (keys and documents read per claim, 1,000 seats):

| Train state | First version (fresh plan) | Split, step 1: free seat | Split, step 2: run-out hold |
|---|---|---|---|
| All free | 1 | 1 | 0 |
| Half held | 501 | 1 | 0 |
| All held, none run out | 0 | 0 | 0 |

The explain shows the first version's sold-out case at 0 only because explain plans afresh; under load the cached plan was used instead (index counts above). With the split, mongod used half the CPU for about the same number of attempts (168.5 to 84.1 s). Throughput did not change, because the API process, not the database, was the limit.

## More API processes (a5, a6)

`API_WORKERS=3`: a primary process runs the sweeper and hands each new connection to one of 3 worker processes in turn (`node:cluster`, round robin); the workers serve HTTP. The default stays 1, because Socket.io (stage 7) runs inside the API and needs one process until it has sticky sessions and an adapter.

| | a2 (1 process) | a5 (3 workers) | a3 (1 process) | a6 (3 workers) |
|---|---|---|---|---|
| Planned | 200,000 / 3,333 per s | 200,000 / 3,333 per s | 24,000 / 400 per s | 24,000 / 400 per s |
| Attempts k6 started | 29,686 | 34,089 | 23,125 | 24,001 |
| Dropped | 170,316 | 165,913 | 876 | 0 |
| Seat held (201) / sold out (409) | 1,000 / 22,272 | 1,000 / 32,023 | 1,000 / 22,125 | 1,000 / 23,001 |
| Failed | 6,414 refused | 1,066 timed out (k6's 30 s limit) | 0 | 0 |
| Latency median / p95 / p99 / max, ms | 5,073 / 6,435 / 6,733 / 6,892 | 1,628 / 29,124 / 30,000 / 30,015 | 2,404 / 2,842 / 2,956 / 3,013 | 13 / 207 / 572 / 1,516 |
| Most k6 VUs in use | 2,000 (cap) | 2,000 (cap) | 1,139 | 300 |
| API CPU seconds (primary; each worker) | 69.8 | 184.7 (1.8; 61.5, 60.8, 60.6) | 68.7 | 103.1 (0.4; 35.4, 33.5, 33.8) |
| API peak memory, all processes | 380 MB | 764 MB | 289 MB | 490 MB |
| mongod CPU seconds / peak memory | 84.1 / 221 MB | 155.1 / 313 MB | 83.2 / 221 MB | 97.8 / 313 MB |

Verifier after a5 and a6: 1,000 held seats, 1,000 live bookings, every invariant check 0. After a5, 33,089 bookings were closed as sold out: the 32,023 answered plus the 1,066 that k6 gave up on, which the API still processed.

What the extra processes did:
- At 400 per second, 3 workers kept up where one process could not: nothing dropped, median 13 ms (one process: 876 dropped, median 2.4 s). The tail is longer than one process at 250 per second (p99 572 ms against 220 ms).
- At 3,333 per second they started 15% more attempts than one process (34,089 against 29,686) and none were refused, but the laptop as a whole ran out of CPU: the 3 workers used about one core each and mongod about 2.4, on 4 cores shared with k6. API CPU per attempt rose from 2.4 ms (a2) to 5.4 ms (a5), which fits processes slowing each other down on shared cores; this was not profiled.
- mongod used 2.8 to 4.6 CPU ms per attempt across a2 to a6 (84.1 s / 29,686 in a2; 155.1 s / 34,089 in a5). At 3,333 attempts per second that would be about 9 to 15 cores for mongod alone, more than this laptop has. So on this laptop, no number of API processes reaches the 200,000-in-60-s line. Most of that cost is booking first: every attempt writes a booking, and a sold-out attempt closes it again.

## What this shows

- On MongoDB, with booking-first and an atomic claim, 1,000 seats gave exactly 1,000 holds in each of six runs. No seat had two live bookings, no user had two, and every held seat pointed back at its booking. In a1, a2 and a5 the attempts arrived far faster than the API could answer.
- One API process on this laptop, with k6 on the same CPU, answered 250 attempts per second cleanly (median 13 ms, nothing dropped), and was saturated by 400 per second (377 per second completed, median 2.4 s). At saturation the API process used about one full core. Three worker processes answered 400 per second without dropping any.
- A claim written as one `$or` query can be badly slow under load through plan caching, even when `explain` looks fine. Splitting it and pinning each step's index fixed that.
- Past about 400 per second on this laptop the limit is the whole machine's CPU, shared by k6, the API and mongod, not one process.

## What this does not show

- **It does not show 200,000 attempts in 60 s being handled.** The API could not keep up, so k6 sent only 28,683 (a1), 29,686 (a2) and 34,089 (a5, 3 workers) of them. The rest were never sent; of those sent, 6,541 (a1) and 6,414 (a2) were refused at the door and 1,066 (a5) timed out. The invariants hold for the attempts that ran. STAGES.md names 200,000 in 60 s for stage 3; this falls short of it, and the mongod cost per attempt says this laptop cannot reach it.
- 3 workers were the only multi-process setting tried; 2 or 4 were not measured.
- The capacity figures are for this laptop with k6, the API, mongod and other apps sharing 4 cores and about 1 GB of free memory. k6's own CPU use was not measured. They are not server figures, and they are not comparable with the harness, which ran in a 2-CPU sandbox with a much simpler server.
- Where the API's CPU goes was not profiled: about 2.8 CPU ms per attempt at 250 per second (42.4 s / 15,000).
- Latency here is k6's `http_req_duration`, measured from sending. The harness measured from the scheduled send time. When k6 has no free VU, an attempt is dropped rather than delayed, so the overload shows up in the dropped counts, not in the latency.
- One run per configuration.
- MongoDB was a single-node replica set on the same PC, not docker-compose, Atlas, or a separate server.
- Not in this test: payment, holds running out during the load (600 s hold), the queue, rate limits, the waitlist. Expiry, the sweeper and cancel are covered by tests only (`api/test/expiry.test.ts`).
- Each user tried once. One user sending many requests is covered by a test (20 at once give one booking), not by load.
- Arrivals were evenly spread. A real opening-minute burst is front-loaded and spikier.

## How it differs from the Redis harness (stage 2)

- Seat state is in MongoDB, and a claim is a `findOneAndUpdate` (two steps at most), instead of one Lua script in Redis.
- Booking first: every attempt writes a booking, and a sold-out attempt then closes it. That makes 4 to 5 database round trips per attempt, against 1 in the harness.
- A real API in front: JWT check, input validation, idempotency keys.
- k6 instead of the harness's `loadgen.js`, with the same open-loop idea.
- The harness handled all 200,000 attempts at 3,333 per second in its sandbox. This stack, on this laptop, handled at most about 30,000 of them in the 60 s.

## Files

- `results/stage3/<run>/`: `k6-summary.json` (k6's full summary), `k6.log`, `verify.json`, `processes.json` (CPU and memory), `seed.log`, API logs. `results/stage3/<run>-console.txt` holds the run script's output for a2 to a4.
- `results/stage3/smoke/`: a 2,000-attempt, 10 s check of the plumbing, first claim version (1,000 held, 1,000 sold out, nothing dropped). `results/stage3/smoke-w3/`: the same check with 3 workers.
- `results/stage3/explain-claim.txt`: claim plans, from `scripts/explain-claim.ts`.
- `loadtest/scenario-a.js`, `loadtest/run-scenario-a.ps1`, `scripts/verify.ts`.
- To run: `npm run db:local` in one terminal, then `powershell -File loadtest/run-scenario-a.ps1 -Label <name>` (optional `-Attempts`, `-DurationS`, `-Workers`).
