# Progress

Update this at the end of every stage. A feature goes under "verified" only when a test or a run shows it.

## Stage status

| Stage | What | Status |
|---|---|---|
| 1 | Naive server and load test (Redis stand-in) | Done and verified (harness/RESULTS.md) |
| 2 | Atomic claim and expiring holds (Redis stand-in) | Done and verified (harness/RESULTS-stage2.md) |
| 3 | Core on MongoDB | Done, except the 200,000-in-60-s load line: this laptop handled at most about 34,000 of them, and measured MongoDB cost per attempt says it cannot reach it (RESULTS-stage3.md) |
| 4 | Razorpay payment | Not started |
| 5 | Queue, rate limits, bot blocking | Not started |
| 6 | Frontend | Not started |
| 7 | Live updates and waitlist | Not started |
| 8 | Full-stack load test and report | Not started |
| 9 | CI, containers, AWS | Not started |

## Resume claims and what makes each one true

The SeatSure bullets on the resume, in plain words, and the evidence needed before the owner sends the resume.

| Resume bullet (meaning) | True when | Evidence |
|---|---|---|
| A booking app for the moment bookings open, when a crowd goes for the same few seats | Stage 6 done | Working app, notes |
| Tested a basic version first under heavy load and found it sold the same seat to many people | Already true | harness/RESULTS.md |
| Waiting queue and bot blocking to control the rush | Stage 5 done | Stage 5 run and tests |
| Holding each seat while the user pays | Stage 3 and 4 done | Stage 3 tests and run |
| Confirming a booking only after payment is verified | Stage 4 done | Signature and webhook tests, one test-mode payment |
| Moving the waitlist up after a cancellation | Stage 7 done | Waitlist tests |
| Showing live seat availability | Stage 7 done | Two-window check |
| Automatic tests on every change | Stage 9 done | Green CI run |
| Deployment on AWS | Stage 9 done | Reachable URL |

Skills on the resume that this project must really use: MongoDB, Redis, Express.js, React, Node.js, JWT, WebSockets, Socket.io, Razorpay API, Jest, Docker, Docker Compose, GitHub Actions, CI/CD, Nginx, AWS EC2. k6 was used in stage 3 (scenario A), so it can now be added.

## Per stage log

Copy this block for each finished stage.

```
### Stage N
Done and verified:
Done, not verified:
Not done:
Evidence files:
Decisions changed (with the owner's OK):
Open problems:
```

### Stage 3 (2026-11-03)

Environment: no Docker on the owner's PC (`docker --version` not found), so tests use mongodb-memory-server's replica set and development uses `npm run db:local` (the same real mongod, 8.2.6, as a one-node replica set on 127.0.0.1:27017; data thrown away on stop). Atlas was not set up. k6 1.2.3 installed with winget. The repo is now a git repo (it was not one before this stage).

Done and verified:
- Harness moved to `harness/` with `git mv`, results untouched (plus its `package.json`, so it still runs from there).
- Atomic seat claim, booking first (MICRO_DESIGN 1 and 2): 200 users at once for 50 seats give exactly 50 holds on 50 different seats and 150 "sold out" (`api/test/claim.test.ts`).
- One live booking per user per journey (I4): one user sending 20 at once gets one booking; 20 repeats with one idempotency key make one booking (`api/test/same-user.test.ts`).
- Hold expiry: a new claim takes a run-out hold and marks the old booking expired; free seats go before run-out holds; a live hold is never taken. Sweeper frees run-out holds and closes pending bookings that no seat points to. Cancel frees the seat; another user's booking cannot be cancelled (`api/test/expiry.test.ts`).
- Register and login (bcrypt cost 10, JWT HS256, 1 h), same answer for a wrong password and an unknown email; journey and seat-map reads, without who holds what (`api/test/auth.test.ts`).
- 19 tests pass against a real replica set: 4 runs in a row after the claim split (before it, the first 18 passed 6 runs in a row). `npm run typecheck` and `npm run lint` clean.
- Scenario A end state, in four runs: 1,000 held seats, 1,000 live bookings, no seat with two live bookings, no user with two (RESULTS-stage3.md).
- On this laptop, one API process answers 250 attempts per second cleanly and is saturated by 400 per second (RESULTS-stage3.md, runs a3 and a4). With `API_WORKERS=3` (a primary that sweeps, 3 workers that serve HTTP), 400 per second runs clean (a6), and the end state is still correct at 3,333 per second (a5).

Done, not verified:
- `docker-compose.yml` (MongoDB replica set and Redis): written, never run (no Docker).
- Cluster mode: the primary starts a new worker when one dies. Never seen happen; no test. Shutdown by Ctrl+C in cluster mode was not tried either (the run script force-stops the processes).
- `GET /api/journeys` (the list): built, no test. `GET /api/bookings` (my bookings): tested only for a user with no bookings.
- The `waitlist` and `webhookEvents` indexes exist but nothing uses them yet.

Not done:
- **Scenario A at 200,000 attempts in 60 s** as STAGES.md says: k6 sent only about 30,000 of them with one API process (a1, a2) and 34,089 with 3 workers (a5). The invariants held for those, but the line is not met. mongod used 2.8 to 4.6 CPU ms per attempt, so 3,333 per second would need about 9 to 15 cores for mongod alone: this laptop cannot meet the line with any number of API processes. It needs a bigger machine (stage 9's EC2 is small too), or a cheaper path for sold-out attempts (stage 5's sold-out flag skips MongoDB), or the line reworded to what was measured. Owner to decide.
- Where the API's CPU goes per request (about 2.8 ms at 250 per second with one process): not profiled.
- Only 3 workers were measured; 2 and 4 were not.

Evidence files: `RESULTS-stage3.md`, `results/stage3/` (runs a1 to a4, smoke, `explain-claim.txt`), `api/test/*.test.ts`.

Decisions changed (with the owner's OK):
- The API can run as several processes (`API_WORKERS`, `node:cluster`, no new dependency): the owner chose "add API processes" on 2026-11-03 and left the details to Claude. The default stays 1, so "Socket.io inside the API process" still holds; running more than 1 with Socket.io (stage 7) needs sticky sessions and the Socket.io adapter first. With more than 1, only the primary runs the sweeper.
- The claim is two hinted steps (free seat, then run-out hold) instead of one `$or` query, kept by the owner on 2026-11-03 although it makes two round trips when nothing is free (PERFORMANCE.md rule 2 asks for one). Measured reason in RESULTS-stage3.md.

For the owner to confirm, other changes to MICRO_DESIGN made in this stage:
- `Idempotency-Key` is required on `POST /api/bookings`.
- Scenario A uses a 10-minute hold, not 10 s, so the end state can be checked.
- Extra indexes: seats on `bookingId`; bookings on `createdAt` where pending (both for the sweeper and cancel).
- Dev and test MongoDB is 8.2.6 (mongodb-memory-server's default); docker-compose says 7.0.

Open problems:
- `docs/PERFORMANCE.md` appeared during this stage (not written in this session; left uncommitted for the owner). Against it:
  - Rule 2 ("one database round trip for the claim"): the owner chose to keep the two-step claim (two round trips when nothing is free). Rule 2's text still says one; update it when PERFORMANCE.md is committed. The stage 5 sold-out flag (rule 1) would skip both steps once a train is sold out.
  - Rule 3 (explain the claim, output in the stage notes): done, `docs/notes/stage-3.md`.
  - Rule 6 (size `maxPoolSize` from measurement): not done; the driver default (100) was used.
  - Rejection cost (how fast a "sold out" is answered) was not measured on its own: k6 latency covers all outcomes together, though in a4 14,000 of 15,000 answers were "sold out".
- Past about 400 attempts per second this laptop runs out of CPU as a whole (k6, the API and mongod share 4 cores). For stage 5's admission rate: one process was clean at 250 per second, 3 workers at 400 per second, both measured with k6 on the same PC.
- Coach names sort as text, so seats fill S1, S10, S2, ... The seat map in stage 6 should sort coaches by number.
- The MongoDB driver (7.8) loads Node's `os` module with a dynamic `import()`, which Jest's sandbox blocks; the test helper passes `runtimeAdapters: { os }`. Any new test that makes its own `MongoClient` must do the same.
- npm 12 blocks install scripts by default. bcrypt, esbuild and mongodb-memory-server work without them (prebuilt binaries; mongod downloads on first use). If a fresh install ever fails at runtime, check `npm install-scripts ls`.
