# Progress

Update this at the end of every stage. A feature goes under "verified" only when a test or a run shows it.

## Stage status

| Stage | What | Status |
|---|---|---|
| 1 | Naive server and load test (Redis stand-in) | Done and verified (harness/RESULTS.md) |
| 2 | Atomic claim and expiring holds (Redis stand-in) | Done and verified (harness/RESULTS-stage2.md) |
| 3 | Core on MongoDB | Done and accepted by the owner (2026-11-03). The 200,000-in-60-s rush moved to stage 8 (RESULTS-stage3.md) |
| 4 | Razorpay payment | Closed by the owner (2026-11-04) without the real test-mode payment; tests pass, real test orders created |
| 5 | Queue, rate limits, bot blocking | Done and verified (2026-11-04): claims held at the configured rate with the claim limit (RESULTS-stage5.md) |
| 5b | Fairer opening (shuffled pre-queue) and verified accounts (email OTP, demo mode) | Done and verified by tests (2026-12-07); the email code is a demo that verifies nothing |
| 6 | Frontend | Built and tested (2026-12-08); booking from the browser seen, **payment from the browser not done** (owner: "leave it for later"), so the done-when line is not met |
| 7 | Live updates and waitlist | Built and tested (2026-12-08). Two-window check done; the paid cancel's refund is shown with the fake gateway only, not in Razorpay test mode (results/stage7/two-window.md) |
| 8 | Full-stack load test and report | Done (2026-12-15): report written from the run files (RESULTS-stage8.md); every verify check passed in every run used; 200,000 users in 60 s not reached on the laptop; the problems the runs found are in Open gaps, not fixed |
| 9 | CI, containers, AWS | Done as a demo (2026-12-16, owner's choice "No AWS"): Docker images, Nginx, a production compose file and GitHub Actions CI; CI green on pull request #1, including the containers started and smoke-tested through Nginx. **No AWS, no deploy, no HTTPS, no payment on a deployed copy**: the "Deployment on AWS" resume line is cut |

## Open gaps (all stages, as of 2026-12-16)

This collects in one place what is still missing or unproven, so nothing is lost between stages. The details and evidence are in each stage's log below. When a gap closes, remove it here and record the evidence in the log of the stage that closed it.

Holding back a stage's done-when line:
- **Stage 6: a payment from the browser** (owner: "leave it for later"). The steps are in `docs/notes/stage-6.md`, "Still to do": in Checkout choose Cards, not the UPI QR. Doing this also unblocks the real test-mode payment (stage 4), the after-payment page states (stage 6) and the test-mode refund for a paid cancel (stage 7: cancel that booking in the browser).

Payment and money:
- Confirming from a real Razorpay webhook or Checkout callback: tested only with the fake gateway and signed test events (stage 4).
- Refunds through the real refund API: fake gateway only (stages 4 and 7).
- A Razorpay timeout or network error answers 500. It should answer 502 or 503 (stage 4; write the test first).
- No reconciliation for a captured payment that nothing confirmed (stage 4).
- If the server crashes in the middle of a paid cancel, it is repaired only when the user cancels again. The sweeper does not look for it (stage 7).

Never run, never measured, or not reached:
- **200,000 users in 60 s** (stages 3 and 8): not reached on the laptop. With k6 on the same PC, 33,647 to 53,065 users' first joins reached the API in the first 60 s (stage 8). Stage 8's own done-when line (report what was reached) is met; the target needs at least a separate machine for k6.
- The development `docker-compose.yml` (databases only) has never been run. The production `docker-compose.prod.yml` runs only in GitHub Actions, never on this PC (no Docker) or a server (stage 9).
- **No deployment** (owner, 2026-12-16: "No AWS"): no EC2, no deploy workflow, no HTTPS, no Razorpay webhook pointing at a public address, no payment on a deployed copy (stage 9).
- Cluster mode: a worker restarting, Ctrl+C shutdown and the opener in the primary have never been seen (stages 3 and 5b). Admission rounds in the primary were seen in the stage 8 rush (r5-w3, r6-w3). Live updates start only with `API_WORKERS=1`; more processes need the Socket.io Redis adapter (stage 7).
- `maxPoolSize` is the driver default (100), not sized from a measurement (stage 3). In stage 8's B runs the pool was full at some point (104 connections open after each run).
- Live updates were measured in scenario B with up to 2,000 open maps, not during the 200,000-user rush (stage 8).

Found by the stage 8 runs, not fixed (owner: complete the project first, then decide; details in RESULTS-stage8.md, "Problems the runs showed"):
- **The queue has no sold-out exit.** After the train sells out, the queue keeps admitting and answering check-ins and never says "sold out": 80% and 86% of the rush's requests came after the 1,000th seat was held (r5-w3, r6-w3). A fix touches the queue and needs tests first.
- **The sold-out flag misses under a backlog:** at 250 admissions a second, 1,397 to 1,529 of 2,000 sold-out users still went through a MongoDB claim (B).
- **MongoDB routes wait at 250 admissions a second:** bookings about 7 s, "start payment" about 4 s, API idle 60%. Pool full and 4,300 to 5,987 write conflicts per B run; which one costs the time is not measured. Next: measure the pool's wait and mongod's slow operations, then try spreading claims across coaches or sizing the pool (PERFORMANCE rule 9), with runs before and after.
- **`ADMIT_PER_SECOND=250`** came from stage 3's claim-only run (a4). With the whole flow on the laptop: 250 gave bookings of about 7 s, 100 gave 2.3 and 2.6 s, 50 gave 21 ms. The default is the owner's call.
- **JWT verification** parses the secret as a key on every request (`createPublicKey`: 2.4% of API time in B, 10.3% in the rush profile). Passing a `KeyObject` would skip it.
- **One API process is not enough for the rush** (refused connections, admission rounds every 1.97 to 2.60 s, Redis timeouts); three workers did better but cannot run live updates yet.
- **Users lose their place when check-ins are late** (more than 30 s apart under overload).
- **The opener blocks Redis for about 0.9 s** with 200,000 users in the pre-queue (one placing script).

Built, but with no test or not seen in the browser:
- API: the journey list and my bookings for a user who has bookings (stage 3), the sold-out flag after the sweeper frees a hold (stage 5), change-stream error, restart and `resync` (stage 7), the `waitlistJoin` rate rule (stage 7), and the sweeper's waitlist backstop (stage 7).
- Web: the hold running out on the booking page, the queue page joining again and waiting on 503 or 429, the clock correction from `Date`, and logout on 401 (stage 6). Also reload on reconnect, and the waitlist's Leave, Refresh and `waitlist_full` (stage 7).

Not built:
- Sending real email needs a provider and the owner's OK. Until then the email code verifies nothing (stage 5b).
- The waitlist place does not update live. It shows on load, with a Refresh link (stage 7).
- End-to-end browser tests: not asked for.

Security and polish (stage 7 open problems):
- A socket stays connected after its JWT expires, because the token is checked only at connect.
- Socket connections and `watch` messages have no rate limit.
- "Book a seat" still shows on a sold-out class, next to the waitlist panel.

For the owner to confirm: the "as built" lists under stages 5b and 7 (MICRO_DESIGN sections).

## Resume claims and what makes each one true

The SeatSure bullets on the resume, in plain words, and the evidence needed before the owner sends the resume.

| Resume bullet (meaning) | True when | Evidence |
|---|---|---|
| A booking app for the moment bookings open, when a crowd goes for the same few seats | Stage 6 done | Working app, notes (stage 6: register, verify, queue, book, cancel seen in the browser; a payment from the browser **not yet**) |
| Tested a basic version first under heavy load and found it sold the same seat to many people | Already true | harness/RESULTS.md |
| Waiting queue and bot blocking to control the rush | Stage 5 done | Stage 5 tests and runs (done): with the queue, claims held at 50 a second against 150 arriving, on the owner's laptop. Bot blocking stops floods and naive scripts only (notes, stage 5). Stage 8: about 200,000 users went through the queue and 1,000 seats were held with no double booking (three workers, one laptop); 200,000 in 60 s was not reached |
| Holding each seat while the user pays | Stage 3 and 4 done | Stage 3 tests and run |
| Confirming a booking only after payment is verified | Stage 4 done | Signature and webhook tests (done). One test-mode payment: **skipped**, so this rests on tests with a fake gateway; real test orders were created, no real payment confirmed |
| Moving the waitlist up after a cancellation | Stage 7 done | Waitlist tests (done, `api/test/waitlist.test.ts`) and the two-window check: Alice cancelled, Bob was offered her seat (done). Refund of a paid cancel: fake gateway only |
| Showing live seat availability | Stage 7 done | Two-window check (done, `results/stage7/two-window.md`): on one laptop over loopback, the other tab showed a booking 106 to 202 ms after it was sent, 10 samples. Stage 8: with 500 and 2,000 open seat maps during scenario B, every map got every batch with no gaps; first to last map, median 17 to 18 ms and 59 to 64 ms (one laptop, Node clients, not browsers) |
| Automatic tests on every change | Stage 9 done | **True** (2026-12-16): GitHub Actions runs typecheck, lint, the API and web tests, both builds, and the containers with a smoke test through Nginx on every pull request and push to `main`. Green on pull request #1: https://github.com/komalkesav/seatsure/actions/runs/49621323141 |
| ~~Deployment on AWS~~ | Stage 9 done | **Cut** (owner, 2026-12-16: "No AWS"). Nothing is deployed; do not put this line on the resume |

Skills on the resume that this project must really use: MongoDB, Redis, Express.js, React, Node.js, JWT, WebSockets, Socket.io, Razorpay API, Jest, Docker, Docker Compose, GitHub Actions, CI, Nginx. k6 was used in stages 3 and 8, so it can be added. **AWS EC2 and "CD" are cut:** nothing is deployed (stage 9). Docker and Nginx are used only in CI (the images are built and run there), not on a server.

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
- **Scenario A at 200,000 attempts in 60 s** as STAGES.md says: k6 sent only about 30,000 of them with one API process (a1, a2) and 34,089 with 3 workers (a5). The invariants held for those, but the line is not met. mongod used 2.8 to 4.6 CPU ms per attempt, so 3,333 per second would need about 9 to 15 cores for mongod alone: this laptop cannot meet the line with any number of API processes. The owner accepted stage 3 on that basis and moved the full-rush target to stage 8, with the queue and sold-out flag in front (STAGES.md).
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
- `docs/PERFORMANCE.md` was added by the owner during this stage. Against it:
  - Rule 2: the owner kept the two-step claim and reworded the rule to match (PERFORMANCE.md is now committed).
  - Rule 3 (explain the claim, output in the stage notes): done, `docs/notes/stage-3.md`.
  - Rule 6 (size `maxPoolSize` from measurement): not done; the driver default (100) was used.
  - Rejection cost (how fast a "sold out" is answered) was not measured on its own: k6 latency covers all outcomes together, though in a4 14,000 of 15,000 answers were "sold out".
- Past about 400 attempts per second this laptop runs out of CPU as a whole (k6, the API and mongod share 4 cores). For stage 5's admission rate: one process was clean at 250 per second, 3 workers at 400 per second, both measured with k6 on the same PC.
- Coach names sort as text, so seats fill S1, S10, S2, ... The seat map in stage 6 should sort coaches by number.
- The MongoDB driver (7.8) loads Node's `os` module with a dynamic `import()`, which Jest's sandbox blocks; the test helper passes `runtimeAdapters: { os }`. Any new test that makes its own `MongoClient` must do the same.
- npm 12 blocks install scripts by default. bcrypt, esbuild and mongodb-memory-server work without them (prebuilt binaries; mongod downloads on first use). If a fresh install ever fails at runtime, check `npm install-scripts ls`.

### Stage 4 (2026-11-03 to 2026-11-04)

Closed by the owner on 2026-11-04 without the real test-mode payment ("skip this payment stuff"). STAGES.md's second "done when" line, one real test-mode payment confirming a booking end to end, is **not met**; the test line is. Keys are read only from `.env`, never pasted in chat.

Done and verified (39 tests, 3 runs in a row after the last code change; typecheck and lint clean):
- Pay window: extends the hold once, to the later of its end and now plus 5 minutes; one order per booking for the booking's amount; pressing again returns the same order; 410 and no order when the hold is gone; nobody else can pay for a booking (`api/test/payment.test.ts`).
- Client callback: bad signature refused; a signature made over Checkout's order id instead of ours refused; a good signature confirms only a captured payment, otherwise 202.
- Webhook: bad signature refused; `payment.captured` confirms booking and seat; one event delivered 4 times (3 at once) confirms once and is recorded once; webhook and callback together confirm once; wrong amount not confirmed; a crash between the seat and booking writes is repaired by the next delivery; a payment after the hold was lost is refunded once, also when delivered twice (I6); other events change nothing.
- The fetch-based Razorpay client sends the right URL, Basic auth and body, encodes ids into the path, and its errors never contain the secret (`api/test/razorpay-client.test.ts`, with fetch replaced).
- Against the real Razorpay test API (2026-11-03 and 2026-11-04): `POST /pay` created real test orders for 75,500 paise and Checkout opened with them; presses while the first one waited for Razorpay got 409 `in_progress`.
- Dev-only payment page, `npm run pay-test` (`scripts/pay-test.ts` and `.html`): page and `/api` pass-through on 127.0.0.1:4001; webhook-only forwarder on 127.0.0.1:4002, which answers 404 to anything but `POST /api/payments/webhook`. Through a cloudflared quick tunnel to 4002, an unsigned POST from the internet got 400 `bad_signature` (two tunnels, both days).
- Test-mode keys in the root `.env`, made from the owner's key CSV by a script that prints no values (key id starts `rzp_test_`). `keys/` is git-ignored, because the CSV sat in `api/keys/` unignored.
- cloudflared 2026.10.7 installed with winget (per user).

Done, not verified:
- Confirming from a real Razorpay webhook or a real Checkout callback: tested only with the fake gateway and signed test events.
- Refunding through the real refund API: tested only with the fake gateway.

Not done:
- One real test-mode payment end to end (skipped by the owner). Steps, as far as they were checked: `docs/notes/stage-4.md`, "Manual test".
- A Razorpay timeout or network error answers 500; it should answer 502 or 503 (`payment_provider_unavailable`): wrap `fetch` errors in `GatewayError` in `razorpay.ts` and map gateway errors in the pay route, test first.
- Reconciliation for a captured payment that neither the webhook nor the callback confirmed.

Evidence files: `api/test/payment.test.ts`, `api/test/razorpay-client.test.ts`, `docs/notes/stage-4.md`. The real-run observations come from the API and cloudflared logs in the Terminal panel; they were not saved to files.

Decisions changed (with the owner's OK):
- Razorpay is called with plain `fetch`, no `razorpay` package (owner, 2026-11-03).
- Pay window: the later of the hold's end and now plus 5 minutes, not always now plus 5 minutes (owner, 2026-11-04; MICRO_DESIGN section 4). Found in the real run: a hold until 19:38 was cut to 19:33 when Pay was pressed; the test was seen failing (20 minutes cut to 5) before the fix.
- Stage 4 closed without the real test-mode payment (owner, 2026-11-04).

For the owner to confirm:
- The client callback asks Razorpay whether the payment was captured before confirming (one extra API call), because a signature alone does not prove capture.
- A signed webhook with the wrong amount or an unknown order is answered 200 and logged, not refunded automatically.
- New index: bookings on `razorpayOrderId` (unique, sparse).

Open problems:
- A timed-out `createOrder` may still have made an order at Razorpay, so a retry can leave a second, unused order for the same booking (same receipt). No money moves unless it is paid, and the page offers only the stored one.
- Name lookups on this PC sometimes return the dummy 192.0.2.1. **Cause found (2026-11-04):** besides the campus DNS server (172.20.0.77, which answers correctly), the campus cable hands Windows an IPv6 DNS server, `fe80::d232:c3ff:fe31:503f`, that answers every name with 192.0.2.1 (TTL 0), checked by asking it directly for three names. Windows asks both, so any lookup can come back fake: this is what broke the tunnel, slowed Razorpay calls and stopped winget. It was first blamed on Claude Code's sandbox, wrongly. Fix on the owner's side (system setting): turn off IPv6 on the "Ethernet 2" adapter, or report the device to campus IT. Until then cloudflared works with `--edge 198.41.192.7:7844`.
- From the campus network, Cloudflare's region2 tunnel servers are blocked (QUIC and HTTP/2); region1 works.
- Razorpay Checkout's UPI test ID failed with "invalid UPI QR" (2026-11-04); the test card was not tried.
- The owner's PowerShell blocks `npm.ps1` (execution policy); `npm.cmd run ...` works without changing it.

### Stage 5 (2026-11-04)

Where it stands: done. Built, tested against Redis (Memurai) and run. The first runs showed claims under the configured rate only on average; with the owner's OK a per-second claim limit was added, test first, and two more runs held 50 a second (RESULTS-stage5.md).

Environment: Memurai Developer 4.1.2 (reports Redis 7.2.5), installed by the owner with winget. The install first failed because lookups on this PC sometimes return a dummy address (stage 4 open problems: a campus IPv6 DNS server). IPv6 on "Ethernet 2" was still on after the owner's change (`Get-NetAdapterBinding` said Enabled: True), so that problem remains.

Done and verified (54 tests, 3 runs in a row against Memurai; typecheck and lint clean):
- Claim limit for rush journeys (`takeClaimSlot` in `api/src/queue.ts`), tests in `api/test/queue.test.ts`: with 3 a second, 6 admitted bookings in one second give 3 through and 3 × 429 `claim_busy` with `Retry-After: 1`, only 3 bookings written, and the 3 get through a second later; no limit without a rush. The first test was seen failing (6 through) before the code.
- Runs q3 and q4 with the limit: claims reached MongoDB at 50 a second until sold out; busiest second 50 (q4) and 52 (q3, counted by the API's clock; the limit counts by Redis's). All invariants held; 637 and 692 retries after 429.
- Waiting queue (`api/src/queue.ts`, `api/src/routes/queue.ts`), tests in `api/test/queue.test.ts`: order kept; joins at the same moment get different places; one entry per user (10 joins at once); at most N per round; the worker lets in no more than N a second (5 a second for 3.5 s); users whose heartbeat ran out are skipped without using a place; a rush booking needs an admission (403 with the queue status, no booking written); no queue without a rush; sold-out shortcut, cleared by a cancel; with Redis unreachable a rush booking gets 503 and a journey without a rush still books.
- Token-bucket rate limits (`api/src/ratelimit.ts`), tests in `api/test/ratelimit.test.ts`: 429 with `Retry-After`; a made-up `X-Forwarded-For` gets no fresh allowance when no proxy is trusted; booking limited per user while another user still books.
- Runs (RESULTS-stage5.md, `results/stage5/`): 1,500 users at 150 a second for 1,000 seats. Without the queue, claims reached MongoDB at 150 a second. With the queue at 50 a second, claims averaged 43.7 and 47.7 a second (runs q2, q1). All invariants held in all three runs; 495 of 500 "sold out" answers came from the Redis flag.
- `scripts/verify.ts` reports `claimsPerSecond`; `loadtest/run-scenario-a.ps1` takes `-Stage` for its results folder.

Done, not verified:
- Cluster mode with the admission worker in the primary: not run.
- The sold-out flag after the sweeper frees a hold (it runs out within 3 s): not tested.

Not done:
- Memurai's CPU during the runs: the run script could not read it.
- The page's side of the claim limit (wait and retry on 429 `claim_busy`): stage 6. Only k6 does it so far.

Evidence files: `RESULTS-stage5.md`, `results/stage5/q1` to `q4`, `a-noqueue`, `api/test/queue.test.ts`, `api/test/ratelimit.test.ts`, `docs/notes/stage-5.md`.

Decisions changed (with the owner's OK):
- Redis on this PC: Memurai Developer (Windows), chosen by Claude after the owner answered "id" (read as "I don't know") and said "build". Production (stage 9) still uses Redis from docker-compose.
- `ioredis` 6.0.0 added (on the decisions list).
- Claim limit before the claim for rush journeys, `ADMIT_PER_SECOND` a second (owner, 2026-11-04: "Yes, add it"), after the first runs showed bursts of 2.4 times the rate.

For the owner to confirm (MICRO_DESIGN sections 6 and 7, "As built"):
- New routes `POST` and `GET /api/journeys/:id/queue`; N per rush journey; admission not used up by booking; 5-s in-memory rush flag.
- The rate-limit table and which rules let requests through when Redis fails.
- `RATE_LIMITS` and `TRUST_PROXY` settings; scenario A now runs with `RATE_LIMITS=off`.
- ADMIT_PER_SECOND default 250, from stage 3's run a4 (one process clean at 250 a second on this laptop); the runs used 50.

Open problems:
- With Redis down, the API logs a "redis error" line on each reconnect attempt and an "admission round failed" line each second.
- k6 dropped 322 of 1,500 users in q1 for lack of ready virtual users; q2 pre-allocated 1,500 and dropped none.

### Stage 5b (2026-12-07)

Owner's go-ahead 2026-12-07, with the email code checked once per account (not on every queue join) and demo mode only. No new dependencies. No load run: nothing in this stage changes the claim rate.

Done and verified (75 tests, 3 runs in a row against Memurai after the last code change; typecheck and lint clean; the 19 new tests were seen failing against stubs before the code):
- Timed opening (`api/src/queue.ts`, tests in `api/test/opening.test.ts`):
  - Before `opensAt` (by Redis's clock) a join goes into a pre-queue set, once per user however often they press join (10 presses at once by 10 users: 30 users, 30 entries).
  - At opening, the admission loop reads the set, sorts it, shuffles it (Fisher-Yates, `crypto.randomInt`), and one Lua script gives places -n to -1 and deletes the set. It does so only if the list is exactly the set; a missing, extra, foreign or repeated user is refused and nothing changes.
  - Every pre-queue user gets exactly one place. Later arrivals are behind them, in arrival order. Nobody is let in while the pre-queue waits for its places. With a fixed random source the order is known.
  - Joins sent between the opener's read and its write, and joins racing the opener (50 pre-queue users re-joining plus 25 new), are neither lost nor doubled.
  - The admission worker lets nobody in before opening, opens the pre-queue within a second of opening, then admits.
  - Before opening, a rush booking gets 403 with the `pre_queue` status.
- Fisher-Yates itself: known order with a scripted source, each step drawing from 0 to i. 60,000 shuffles of three items give each of the 6 orders between 9,000 and 11,000 times; both classic mistakes fall outside that.
- Email code (`api/src/otp.ts`, `api/src/routes/auth.ts`, tests in `api/test/otp.test.ts`):
  - Joining a queue without a verified email: 403 `email_not_verified`, nothing written to Redis.
  - The right code verifies the account and returns a token that can join; a later login can too; the old token still cannot.
  - Only a keyed hash, expiry and tries are stored, never the code. A code works once.
  - Five wrong tries, then even the right code is refused until a new one is asked for. 20 guesses at once get exactly 5 tries. An expired code is refused. Asking again replaces the code and its tries. The code must be six digits. Both routes need a login. A verified account gets 409 on asking again.
  - Asking for codes is limited to 3 per 10 minutes per user (`api/test/ratelimit.test.ts`).
  - The demo sender prints the code in the log with "verifies nothing".
- `npm run seed -- --rush --opens-in <seconds>` against a throwaway local database (port 27018): the journey had `rush: true` and `opensAt` 120 s after seeding. Without `--rush` the script refuses.

Done, not verified:
- k6 scenario Q now signs tokens with `emailVerified: true`; not run since.
- The opener in cluster mode (it runs in the primary with the admission worker): not run.

Not done:
- Sending real email: needs a provider and the owner's OK (CLAUDE.md rule 7). Until then the code step is a demo that verifies nothing.
- How long the opener's write blocks Redis for a large pre-queue: not measured.

What this does and does not do (STAGES.md asks for it):
- The raffle removes the advantage of arriving first before the opening. It does not remove the advantage of having many accounts: each account gets its own ticket.
- In demo mode the email code proves nothing about who the user is: nobody shows they can read the inbox, and anyone who can read the server log can verify any account.

Evidence files: `api/test/opening.test.ts`, `api/test/otp.test.ts`, `api/test/ratelimit.test.ts`, `docs/notes/stage-5b.md`.

Decisions changed (with the owner's OK):
- Email code once per account, not on every queue join (owner, 2026-12-07).

For the owner to confirm (MICRO_DESIGN sections 6, 7 and 10, "as built"):
- The shuffle runs in Node, not inside the Lua script (Lua in Redis has only `math.random`); only the write is a script.
- The shuffled block gets places -n to -1 and the arrival counter keeps counting from 1, instead of moving the counter past the block.
- No phase flag: the opening time, read from Redis's clock by every script, is the switch.
- The verified flag is carried in the token (no database read on join); a token made before verifying must be swapped for the new one.
- The code is stored as HMAC-SHA256 keyed with `JWT_SECRET`; 10 minutes, 5 tries, 3 codes per 10 minutes per user. Policy choices, not measurements.
- The demo log line holds the email and the code (an exception to "never log secrets", on purpose).

Open problems:
- Jest prints "a worker process has failed to exit gracefully" at the end of the full run. It was there before this stage (seen in the first run of the session); the tests pass.
- `opensAt` is kept in each process's memory for up to 5 s, so changing it after people joined can make processes disagree for a moment. Nobody is lost or doubled, but it is meant to be set once.

### Stage 6 (2026-12-08)

Owner's go-ahead 2026-12-08 for the plan below, with Testing Library, jsdom and `@vitejs/plugin-react` approved. Where it stands: built and tested. Booking from the browser works; a payment from the browser was not finished. The owner scanned Checkout's UPI QR ("invalid") and chose "leave it for later" over trying the test card. So STAGES.md's done-when line (a booking from the browser, payment included) is **not met**.

Environment: Docker still missing (`docker --version`: not found), so mongodb-memory-server (`npm.cmd run db:local`) as before. The owner turned IPv6 off on "Ethernet 2" this session (`Enabled: False` afterwards). npm installs then worked first time, and the API reached Razorpay (`/pay` answered 200 in about 3.5 s, twice).

Done and verified:
- Web tests (`npm.cmd run test:web`, Vitest 5.1.2, Testing Library 16, jsdom 31): 19 pass. All 19 were seen failing against stubs before the code.
  - Seat map (`web/test/SeatMap.test.tsx`): coaches in number order (S2 before S10), seats in number order, each seat's state in words, counts of free, held and booked, message when empty.
  - Countdown (`web/test/Countdown.test.tsx`): m:ss and h:mm:ss, ticks each second, stops at 0:00, `onExpire` exactly once (also when already past), follows a new end time.
  - Booking client (`web/test/book.test.ts`): waits `Retry-After` on 429 `claim_busy` and retries with the same idempotency key; same key after no answer; no retry on `sold_out`; stops after the last try; a new key per press.
  - Starting payment retries on 409 `in_progress` and not on 410.
- API tests still pass: 75 (no API code changed). `npm.cmd run typecheck` (now also `web/`) and `npm.cmd run lint` (now also `web/`) clean.
- In the browser (Claude, built-in browser; `docs/notes/stage-6.md` has the steps and what was seen):
  - Register, then the email-code screen; a wrong code gives "4 tries left"; the right code swaps in the verified token.
  - Timed-opening rush train: pre-queue countdown and raffle text; check-ins 4.2 s and 4.9 s apart.
  - Plain train: Book gives a held seat with a 10-minute countdown. Pay makes a real Razorpay test order, and Checkout opens in Test Mode with ₹755. Closing Checkout keeps the hold.
  - Cancel works and shows in My bookings.
  - Rush train: "number 1 in the queue", then admitted and booked by the page itself. Joining again with a live booking shows "already have a booking".
  - At phone width (375 px) the train page has no sideways scrolling.
- The owner, in their own browser: registered, verified with the code from the API log, booked a seat, opened Checkout, cancelled.
- Page readiness on the production build: seat map drawn 58 to 70 ms after navigation start in 6 reloads on this laptop (loopback, seat list answered 304). Bundle 243 kB JS (76 kB gzip). Seat list 88,031 bytes uncompressed. `results/stage6/page-readiness.md` has the conditions and what it does not show.

Done, not verified:
- After a payment: `/verify` 200 shows "Booked", 202 waits for the webhook, 409 `hold_lost_refunded` explains the refund. Built, never seen, because no payment was completed. The API side is tested with the fake gateway (stage 4).
- The hold running out on the booking page (Pay disabled, the booking re-read after 6 s): the countdown's `onExpire` is tested, the page's handling was not seen.
- The queue page joining again after `not_in_queue`, and waiting on 503 or 429: built, not seen.
- The clock correction from the `Date` header (2 s or more): not tested.
- Logging out on a 401 (token older than an hour): not seen.

Not done:
- **A payment from the browser** (the done-when line). Steps in `docs/notes/stage-6.md`, "Still to do": in Checkout choose Cards, not the UPI QR.
- End-to-end browser test: not asked for.
- Cancelling a paid booking (needs a refund): stage 7, as in the API.
- Live seat updates: stage 7. The map has a Refresh link.

Evidence files: `web/test/*.test.ts(x)`, `results/stage6/page-readiness.md`, `docs/notes/stage-6.md`.

Decisions changed (with the owner's OK):
- Vitest for the web tests, Jest stays for the API (owner, 2026-12-08).
- New dev dependencies in `web/`: `@testing-library/react`, `jsdom`, `@vitejs/plugin-react` (owner, 2026-12-08). Also `@testing-library/dom`, which `@testing-library/react` needs installed beside it; please confirm it falls under "Testing Library".
- Runtime dependencies `react` and `react-dom`, dev `vite`, `vitest`, `@types/react`, `@types/react-dom`: React with Vite is on the decisions list.

For the owner to confirm:
- No router package: a hash router in `web/src/router.ts` (six screens).
- No seat picking: the map shows availability; the API gives the next free seat.
- On a rush train the page books the chosen class as soon as the user is let in.
- Token and email in `localStorage` (survives a reload; readable by any script on the page, so no third-party script except Razorpay's at payment).
- The page shifts its countdowns by the server's `Date` header when the clocks differ by 2 s or more.
- No CORS: Vite (development) and Nginx (stage 9) serve the page and `/api` from one origin.
- Lint now covers `web/` (`web/` removed from the ESLint ignore list); root scripts `web`, `test:web`, and `typecheck` also runs `tsc -p web`.

Open problems:
- The owner waited for an email that never comes in demo mode. After "Send the code" the page now says where the code is.
- Checkout's UPI QR can't be paid from a real UPI app in test mode. The booking page now says to choose Cards. Checkout also asks for a mobile number, and Razorpay's docs don't say which one to use in test mode.
- Hidden tabs: browsers slow timers in background tabs. If check-ins come less often than every 30 s, the place is given up. Not tested.
- The seat list is 88 KB uncompressed per page load; under a rush that matters (stage 7 deltas, stage 9 Nginx compression).
- In development React's StrictMode doubles each first request in the API log; the production build doesn't.

### Stage 7 (2026-12-08)

Owner's go-ahead 2026-12-08 ("Go ahead") for the plan, which included `socket.io-client` for `web/` and four design picks: (a) seat changes read from MongoDB change streams; (b) a fresh claim takes no run-out hold while anyone waits for the class; (c) cancelling a paid booking gives the seat on first, then refunds in full; (d) on a rush train, joining the waitlist needs a verified email. Where it stands: built and tested; every done-when line is met except that the paid cancel's refund was shown with the fake gateway, not in Razorpay test mode.

Environment: Docker still missing (`docker --version`: not found), so mongodb-memory-server as before (tests, and `npm.cmd run db:local` for the app). Memurai 4.1.2 for Redis.

Done and verified (API 97 tests and web 29 tests; final runs listed after "Evidence files"; typecheck and lint clean):
- Waitlist (`api/src/waitlist.ts`), 14 tests in `api/test/waitlist.test.ts`, all seen failing against stubs before the code:
  - **I7:** one holder cancels while 100 fresh claims run on a sold-out train with 3 users waiting. A change stream recorded every seat status written during the race: none was `free`. The seat went to the first waiting user with a new booking (`fromWaitlist`) held for the pay window, the other 100 got `sold_out`, and the other two waiters kept places 1 and 2.
  - **Cap:** 200 joins at once (`Promise.all` against one API process) for a class of 40 seats, cap 10 (25%): exactly 10 entries and 10 counted, 190 × 409 `waitlist_full` with `cap: 10`.
  - **The cap blocks only joins:** with the waitlist full, a booking still gets `sold_out`, a cancel still promotes (and frees a place), and a rush train's queue still takes people.
  - **Paid cancel:** refunds the full amount once (fake gateway), the booking ends `refunded`, the seat goes to the first waiting user. If the refund fails: 502 `refund_pending`, the seat has still moved on, `refundDue` shows, and cancelling again refunds once.
  - **Run-out holds:** a fresh claim does not take a run-out hold while someone waits; the sweeper gives it to the next user, each time a hold runs out, then frees the seat when nobody is left.
  - **Edge cases:** join only for a sold-out class and not with a live booking; one entry per user (10 joins at once by one user); leave, and join again at the back; a waiter who got a seat another way is skipped; a join racing a cancel never leaves a free seat behind a waiting user; rush train needs a verified email; a promotion cut short by a crash is put right by the sweeper.
- Live updates (`api/src/live.ts`), 8 tests in `api/test/live.test.ts` (the first 6 seen failing against a stub; the 7th was added later and not run against one; the 8th was seen failing before its fix, see Open problems): no socket without a valid token; the seat list carries `seq` and each change comes as the next batch (held, confirmed, free); the `watch` answer gives the journey's `seq`; the sweeper's free is sent; changes inside one flush come together with `seq` never skipping; one journey's watchers get nothing from another, and `unwatch` stops batches; the `promoted` notice reaches only the promoted user; a batch whose `seq` update fails is sent with the next flush, numbered with no gap, and the other journeys in that flush still go.
- Page (`web/src/liveSeats.ts`, `useLiveSeats.ts`, `WaitlistPanel.tsx`, `PromotionBanner.tsx`, `cancel.ts`): 9 tests in `web/test/liveSeats.test.ts` (8 of 9 seen failing against a stub; the ninth, "ignores a batch the seat list already includes", passed against the do-nothing stub by accident): apply the next batch, keep unchanged seat objects, ignore batches the list includes, reload on a gap, buffer while loading, reload when the list is older than the `watch` answer. One more seat-map test: a live batch changes one seat's label and leaves other coaches alone.
- In the browser, two tabs as two users (`results/stage7/two-window.md`):
  - Alice booked in her tab; the seat changed on Bob's map 112 ms after her booking request was sent (one sample).
  - Bob joined the waitlist of the sold-out 4-seat train (cap 1) as "number 1". Alice cancelled; Bob's page showed "A seat from the waitlist is held for you … Pay within 4:54" 51 ms after her request was sent, and his map never showed the seat as free. After a reload the offer was still there; his booking page said "a seat from the waitlist".
  - A script booked 10 seats on a 1,000-seat train, one a second: Bob's map changed 106 to 202 ms after each request was sent (median 159.5), 53 to 163 ms after its answer. Same PC clock in Node and the page; Vite dev server; loopback.

Done, not verified:
- **Refund through Razorpay test mode** for a paid cancel (STAGES.md says "test mode"): only the fake gateway. No browser payment has been made yet (stage 6), so there was no paid booking to cancel. `refundOnce` itself is the stage 4 code, also tested only with the fake gateway.
- Change stream error, restart and `resync` to every page: built, not tested.
- Reload on reconnect in a real browser (the logic is unit tested; the browser was never disconnected).
- The `waitlistJoin` rate rule (5, then 5 a minute per user): configured, no test.
- The Leave button and "Refresh" in the waitlist panel, and the `waitlist_full` message in the page: built, not seen in the browser (the API answers are tested).
- The sweeper's backstop (`fillFreeSeats` for every class with `waiting > 0`): runs on every pass, has no test of its own.

Not done:
- Live updates with more than one API process: the live module starts only with `API_WORKERS=1` (needs the Socket.io Redis adapter and one batch sender).
- How much the change streams and batches cost under a rush, and with many open seat maps: not measured (stage 8).
- The waitlist place is not live: the page shows the place when it loads and has a Refresh link.
- End-to-end browser test: not asked for.

Evidence files: `api/test/waitlist.test.ts`, `api/test/live.test.ts`, `web/test/liveSeats.test.ts`, `web/test/SeatMap.test.tsx`, `results/stage7/two-window.md` (with `two-window-api-run.json` and the script `book-one-a-second.mjs`), `docs/notes/stage-7.md`.

Final runs (2026-12-08, after the last change, which was the failed-flush fix): API `npm.cmd test` 97 of 97 passed in 3 full runs in a row against Memurai and mongodb-memory-server; web `npm.cmd run test:web` 29 of 29; `npm.cmd run typecheck` and `npm.cmd run lint` clean.

Decisions changed (with the owner's OK):
- New dependencies: `socket.io` in `api/` (on the decisions list), `socket.io-client` in `web/` and as an API dev dependency for the tests (owner, 2026-12-08, as part of the Socket.io decision).
- The four picks above (owner, 2026-12-08).

For the owner to confirm (MICRO_DESIGN sections 3, 7, 8 and 9, "as built"):
- The waitlist count lives on the journey's class (`classes.$.waiting`), not in a separate counter; the class also stores its `seats`.
- A promoted user gets the pay window (5 minutes), not the 10-minute hold.
- Join answers 409 `seats_available` while the class has a free seat, and 409 `already_booked` for a user with a live booking on the train.
- Joining again after leaving, or after an offer ran out unpaid, goes to the back.
- The cap is `floor(seats × 25 / 100)`, so a class with fewer than 4 seats has no waitlist.
- The `seq` counter is increased once per batch in MongoDB (one write per journey per batch). The seat list returns `{ seq, seats }` (stage 6: `{ seats }`) and now always reads the journey first (one more read by `_id`). The `watch` answer carries the current `seq`.
- WebSocket only (no long-polling fallback).
- Waitlist join rate rule: 5, then 5 a minute per user; let through when Redis fails.
- New settings `WAITLIST_CAP_PERCENT` (25) and `LIVE_FLUSH_MS` (250), in `.env.example`.

Open problems:
- **A flaky test, fixed:** in the first of three full runs, "a hold freed by the sweeper shows as free" failed once. The test booked before it started watching, so the booking's own `held` batch could arrive after watching began. The test now watches first and waits for `held` before the sweep; `api/test/live.test.ts` then passed 8 runs in a row, and the full suite 3 runs in a row (see Final runs). The code was not changed.
- **Found while writing this up, fixed (owner: "Yes, fix it", 2026-12-08):** a flush whose `seq` update failed dropped that batch's changes, and also the changes of every journey after it in the same flush. With `seq` not increased, no page saw a gap, so maps stayed wrong. Now the changes go back for the next flush (a newer status for the same seat wins) and the other journeys still go. The test (one failed `seq` update, two journeys in one flush) was seen failing against the old code (it timed out waiting for the batches), then passing; `api/test/live.test.ts` passed 5 runs in a row after.
- A crash in the middle of a paid cancel (booking cancelled, seat not yet moved on) is repaired only when the user cancels again (the booking then shows "refund due"); the sweeper does not look for it.
- A socket stays connected after its JWT expires (checked only at connect). It receives seat batches and its own notices, nothing else.
- No rate limit on socket connections or `watch` messages.
- Bundle: 291.63 kB JS (91.09 kB gzip), up from 243 kB (76 kB) in stage 6: `socket.io-client` plus the new components, not broken down.
- "Book a seat" still shows on a sold-out class next to the waitlist panel; pressing it would get "sold out" from the API (not tried).
- The seat-map redraw test passed before `Coach` was memoised too: it checks the result, not that other coaches were skipped.
- Jest prints "Jest did not exit one second after the test run" after `live.test.ts`; it exits by itself, and `--detectOpenHandles` showed nothing.
- The register rate limit (10 per address) stopped the timing script after 10 users; run 2 has 10 samples, not 20.

### Stage 8 (2026-12-09 to 2026-12-15)

Owner's go-ahead for the plan: "Go ahead" (2026-12-09). The session stopped on 2026-12-09 at about 19:22 on a Claude billing error, not a project failure; it was picked up on 2026-12-15 (owner: "complete the project first, we'll see about the rest later"). Where it stands: the report is written from the run files (`RESULTS-stage8.md`); every verify check passed after every run used; 200,000 users in 60 s was not reached on the laptop; the problems the runs showed are listed below and in Open gaps, none fixed.

Environment: Docker still missing, so `npm.cmd run db:local` (mongod 8.2.6, one-node replica set) and Memurai 4.1.2 as before. k6 1.2.3. Everything on the owner's laptop (i5-10210U, 4 cores, 8 threads, 7.8 GB RAM), with the Claude app and Chrome open.

Done and verified:
- **Fake payments for load tests** (`PAYMENTS=fake`, `api/src/payments/fake.ts`, `api/src/routes/fake-gateway.ts`): 10 tests in `api/test/fake-payments.test.ts`, 8 of them seen failing before the code. Config refuses fake mode with Razorpay keys set, without a webhook secret, or with `API_WORKERS` above 1; it is off unless asked for; book, start payment, pay on the fake gateway, signed webhook, confirmed; a payment for a lost hold is refunded once; an unknown order gets 404; the route does not exist without fake mode.
- **`LIVE_UPDATES=off`** skips Socket.io and the change stream: used in b-liveoff-1 and -2 (the listening log says `live: off`).
- **Verifier payment checks** (`scripts/verify.ts`): confirmed seats whose booking is not confirmed (I2), confirmed bookings without a payment id (I5), paid bookings in any state but confirmed or refunded (I6), and the count of paid bookings. Ran after every run; paid bookings equalled the payments k6 made in every B run.
- **Scenario Q again** with `emailVerified` tokens (q3, q4): same outcome as stage 5 (1,000 booked, 501 sold out, claims at most 50 a second).
- **Scenario B** (`loadtest/scenario-b.js`), 16 runs: b1 to b3; live off ×2; 500 seat maps ×4; 2,000 seat maps ×4; 100 admissions a second ×2; profiled ×1. Every verify check passed in all 16.
- **The cost of live updates**, measured (closes the stage 7 gap): 1.2 to 2.3 s of API CPU and 2.5 to 4.0 s of mongod CPU per B run; 2,000 open maps cost 96 to 112 MB more API memory at peak; every map got every batch, no gaps; spread from first to last map: median 17 to 18 ms (500) and 59 to 64 ms (2,000).
- **The API's CPU**, measured and profiled (closes the stage 3 gap): 1.9 ms per request in b1 to b3, 1.2 to 1.3 ms in the one-process rush and 1.9 ms with three workers (all routes together); profiles in `results/stage8/b-profile/` and `r-profile/`.
- **Memurai's CPU**, measured in every run (closes the stage 5 gap): 8.2 to 8.5 s in b1 to b3, 64.6 to 117.4 s in the rush runs.
- **The rush**: 7 runs of 200,000 users planned over 60 s (r1, r2, r7, r8 and r-profile with one process; r5-w3 and r6-w3 with three workers). No seat sold twice and every verify check passed in all 7. With three workers the 1,000 seats sold out (at 66.0 and 48.5 s after the first request) while 199,904 and 199,953 users went through the queue; mongod used 37.5 and 38.9 s of CPU (stage 3's a5, without the queue: 155.1 s for 34,089 attempts). With one process the train did not sell out before users gave up (29 to 660 seats).
- **The opener**: 10,000, 50,000 and 200,000 users in the pre-queue, 3 times each (`results/stage8/opener-bench/`): at 200,000 the opening took 1,296 to 1,353 ms in all, of which the placing script 898 to 922 ms (closes the stage 5b gap). In the B runs the opener placed 3,000 users in 20 to 22 ms.
- **Admission rounds with 3 workers** ran in the rush (r5-w3, r6-w3), with the primary doing the rounds.

Done, not verified:
- The seat-map delay "from the booking's answer to the seat changing on a map" has 4 runs (b-w500-3, -4, b-w2000-3, -4); the first two runs of each group measured from `createdAt` instead, which mostly counted the slow claim.
- `loadtest/rush-timeline.mjs` and `loadtest/summarize-stage8.mjs` are checked only by reading their output against the run files by hand.

Not done:
- **200,000 users in 60 s at the server.** With k6 on the same laptop, 33,647 to 53,065 users' first joins reached the API in the first 60 s; all of them took 305 to 382 s. k6 itself was a limit: it used about as much CPU as the API, requests waited inside it for a median of 119 to 165 s, and with 20 requests in flight per VU and three workers it crashed (r3-w3, r4-w3). STAGES.md asks to report what was reached, which `RESULTS-stage8.md` does; the 200,000-in-60-s line itself is not met.
- **The problems the runs showed were not fixed** (owner: complete the project first). Each is in Open gaps.
- Cluster mode is still not seen restarting a worker or shutting down on Ctrl+C, and the opener has not run in the primary (the rush had no timed opening).
- A front-loaded arrival curve on its own: not run. B's timed opening puts everyone at the door at the opening second, which is the burst the queue sees; arrivals into the pre-queue were evenly spread over 20 s.
- A separate machine for k6: none available.

Evidence files: `RESULTS-stage8.md`, `results/stage8/` (one folder per run, `summary.md`, `summary.json`, `opener-bench/`), `loadtest/` (scenario B, run script, watchers, profiler, summaries), `api/test/fake-payments.test.ts`, `docs/notes/stage-8.md`.

Final runs: (2026-12-15, after the last code change) API `npm.cmd test`: 107 of 107 passed (13 suites). `npm.cmd run typecheck`: clean. `npm.cmd run lint` first failed because eslint also scanned a stage 9 git worktree under `.claude/worktrees/` ("multiple candidate TSConfigRootDirs"); with `.claude/` added to the eslint ignores it is clean. Web tests not rerun: nothing in `web/` changed.

Decisions changed (with the owner's OK): none. No new dependency (`socket.io-client`, used by the watchers, was already a dev dependency since stage 7).

For the owner to confirm:
- `PAYMENTS` and `LIVE_UPDATES` are new settings (in `.env.example`). Both default to the normal behaviour (`razorpay`, `on`).
- The fake gateway moved from `api/test/fake-gateway.ts` to `api/src/payments/fake.ts` (git mv), because the API itself now uses it in fake mode.
- `POST /api/bookings/:id/pay` now needs only a gateway (Razorpay keys or fake mode); `/verify` still needs `RAZORPAY_KEY_SECRET`.
- The opener logs how long it took (`placed`, `ms`).
- Large raw run files (`*.full.log`, `*.cpuprofile`) are git-ignored; each run folder keeps small extracts.
- `.claude/worktrees/` and `.claude/settings.local.json` are git-ignored, and eslint ignores `.claude/` (Claude Code's worktrees and local settings, never project code).

Open problems: see the new entries in Open gaps (sold-out exit, sold-out flag under a backlog, waiting on MongoDB, JWT key parsing, one process refusing connections, check-ins lost under overload, the admission-rate default, the load generator's limits).

### Stage 9 (2026-12-15 to 2026-12-16)

Scope: the owner chose a demo version ("No AWS") over the full stage: Docker, Nginx, compose and GitHub Actions CI only. So STAGES.md's done-when lines on a deploy from Actions, a reachable URL and a test-mode payment on the deployed copy are **not met**, and the "Deployment on AWS" resume line is cut. The repo is now on GitHub: https://github.com/komalkesav/seatsure (public), pushed with the owner's yes after a scan of every commit found no keys (`.env`, `keys/`, `.pem` and `.csv` files were never committed; only the tests' placeholder secrets matched).

Environment: still no Docker on the owner's PC (`docker --version`: not found), so every container step ran only in GitHub Actions (ubuntu-24.04 runners). Locally only typecheck, lint and the API build ran, to keep the PC free for stage 8's runs and light on memory.

Done and verified:
- **CI green on pull request #1** (run https://github.com/komalkesav/seatsure/actions/runs/49621323141, commit d93fd07): both jobs passed.
  - `checks`: `npm ci`, typecheck, lint, the API tests (Jest against mongodb-memory-server's replica set and a Redis 7.4 service container), the web tests (Vitest), the API build and the page build.
  - `containers`: builds both images, starts `docker-compose.prod.yml` (MongoDB 8.2 as a one-node replica set set up by `deploy/mongo-init.js`, Redis 7.4, the API, Nginx), seeds a journey from inside the API container (`node dist/scripts/seed.js`), and runs `scripts/smoke.ts` through Nginx. The smoke test passed in all three runs on the pull request: the page, health, the seat list answered gzipped, register and login, a WebSocket-only Socket.io connection through Nginx answering `watch`, a booking (201, held) that arrived as a live batch, its cancel, and the webhook refusing an unsigned call (503: no Razorpay keys in CI).
- The run before the fix showed 107 API tests (106 passed). The green run's own counts are in its log, which GitHub shows only to signed-in users; every step passed.
- **A test that failed in CI, fixed** (`api/test/helpers.ts`): "200 users at once for 50 seats" counted 40 cancelled bookings instead of 150. The answers and holds were right (50 holds on 50 seats, 150 `sold_out`). Cause: tests that do not ask for Redis still got a real Redis address, and the lazy client connected on its first command part-way through the test, so the sold-out shortcut turned most losers away before they wrote a booking. That depends on the machine's speed: it never happened on this PC (stage 7: 3 runs in a row). Such tests now get an address where nothing listens. The next CI run passed. The claim code did not change.
- API image: TypeScript compiled with `tsc` (`api/tsconfig.build.json`, new `build` script), runtime packages only, user `node`. Page image: Vite build in `nginxinc/nginx-unprivileged` (runs as non-root, listens on 8080). Both multi-stage.
- Locally: `tsc -p .`, `tsc -p api/tsconfig.build.json` and `eslint .` clean after merging stage 8.

Done, not verified:
- Image sizes are printed by CI but not read (logs need a GitHub login).
- Nginx finding a replaced API container by DNS (`resolver 127.0.0.11`, 10 s): written, not tried; CI starts each container once.
- Nginx's long cache for `/assets/` and `no-cache` for `index.html`: written, not checked.
- `restart: unless-stopped` and the healthchecks after a crash: not tried.

Not done (owner's choice, 2026-12-16):
- AWS EC2, a deploy workflow, a reachable URL, HTTPS, the Razorpay webhook pointing at a public address, a test-mode payment on a deployed copy. STAGES.md's second and third done-when lines are not met.

Evidence files: `.github/workflows/ci.yml`, `docker-compose.prod.yml`, `api/Dockerfile`, `web/Dockerfile`, `web/nginx.conf`, `deploy/mongo-init.js`, `scripts/smoke.ts`, the CI runs on pull request #1 (GitHub Actions), `docs/notes/stage-9.md`.

Decisions changed (with the owner's OK):
- Stage 9 cut to a demo with no AWS (owner, 2026-12-16).

For the owner to confirm:
- MongoDB **8.2** in the production compose (MICRO_DESIGN section 1 says the 7.x image), because the tests run on 8.2.6.
- `nginxinc/nginx-unprivileged` (NGINX's own image) instead of the plain `nginx` image, for MICRO_DESIGN section 13's "non-root".
- Behind Nginx the API uses `TRUST_PROXY=1` (one hop), not `loopback`: Nginx is another container, not the same host. Nginx overwrites `X-Forwarded-For` with the address it saw.
- The production compose forces `LIVE_UPDATES=on`, `API_WORKERS=1` and its own database addresses over `.env`.
- The test helper change above (tests without the `redis` option get an unreachable Redis).
- Lint now ignores every `dist/` folder (`**/dist/`), since the API build writes `api/dist`.

Open problems:
- **No HTTPS** anywhere in the container setup.
- MongoDB and Redis run without passwords; only the compose network reaches them.
- The images use floating minor tags (`node:22-trixie-slim`, `mongo:8.2`, `redis:7.4`, `nginx-unprivileged:1.30-alpine`), so a rebuild can pick up a newer patch.
- The Claude desktop app cannot follow the pull request's checks without the `gh` CLI; CI was read through GitHub's public API.

### Next: the project is complete as built

Stopped 2026-12-16 at the end of stage 9 (the last stage). Pull request #1 (stage 9) is open with CI green; merging it is the owner's call. Then `main` on GitHub has everything.

Still open if the owner wants more: stage 6's browser payment (steps in `docs/notes/stage-6.md`, "Still to do"; in Checkout choose Cards), the stage 8 problems in Open gaps, and a deployment (the plan written at the start of stage 9 used EC2 in Mumbai, an Elastic IP, a GHCR image push and SSH from Actions).

### End of stage 8

Stopped 2026-12-15 at the end of stage 8. Everything Claude started for the runs was stopped (local database, API, k6, watchers); the local database is thrown away on stop. Committed locally on `main` with the owner's OK; not pushed.

For the owner to decide (each in Open gaps, "Found by the stage 8 runs"): the queue's sold-out exit, the sold-out flag under a backlog, finding where MongoDB routes wait (pool or write conflicts) and then spreading claims or sizing the pool, the `ADMIT_PER_SECOND` default, and passing the JWT secret as a `KeyObject`. Fixes that touch seats or the queue need tests first and runs before and after.

Still open from earlier stages, when the owner wants: stage 6's browser payment (steps in `docs/notes/stage-6.md`, "Still to do"; in Checkout choose Cards).

Stage 9 followed in its own session (above).

To run a stage 8 run again: `npm.cmd run db:local`, Memurai running as a service, then for example `powershell -File loadtest/run-stage8.ps1 -Label b4 -OpensInS 40 -HoldSeconds 30 -PayWindowSeconds 30` (scenario B) and `node loadtest/summarize-stage8.mjs`. A run folder must not exist yet. Keep other heavy work off the PC while it runs.

To try the waitlist by hand: `npm.cmd run seed -- --coaches 1 --per-coach 4` makes a 4-seat train (waitlist cap 1). Book the 4 seats with other users, join the waitlist as one more, then cancel one of the bookings.

To run things: `npm.cmd run db:local`, `npm.cmd run seed -- --rush` for a queue journey (add `--opens-in 120` for a timed opening), Memurai runs as a Windows service. Queue joins need a verified email: ask for a code, read it in the API's log, verify. IPv6 on "Ethernet 2" was turned off on 2026-12-08; if npm or Razorpay calls fail at random again, check it first.
