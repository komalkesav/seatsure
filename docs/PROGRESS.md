# Progress

Update this at the end of every stage. A feature goes under "verified" only when a test or a run shows it.

## Stage status

| Stage | What | Status |
|---|---|---|
| 1 | Naive server and load test (Redis stand-in) | Done and verified (harness/RESULTS.md) |
| 2 | Atomic claim and expiring holds (Redis stand-in) | Done and verified (harness/RESULTS-stage2.md) |
| 3 | Core on MongoDB | Done and accepted by the owner (2026-11-03). The 200,000-in-60-s rush moved to stage 8 (RESULTS-stage3.md) |
| 4 | Razorpay payment | In progress |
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

### Stage 4 (in progress, 2026-11-03)

Where it stands (paused 2026-11-04, owner's call: "fix later"): steps 1 to 4 done; step 5 set up and checked up to the payment itself, twice. Left: one real payment confirmed end to end (the stage's "done when"), then `docs/notes/stage-4.md`. Keys are read only from `.env`, never pasted in chat.

Second attempt (2026-11-04, about 07:15 to 07:55 UTC):
- The tunnel would not connect at first: cloudflared looked up Cloudflare's tunnel server and got the dummy 192.0.2.1, in the owner's own terminal this time, on and off (WebFetch got it too). The campus DNS server (172.20.0.77) gave real answers 6 times out of 6 when asked directly, so the dummy answer comes from somewhere on this PC; cause not found. Fixed by naming the server: `--edge 198.41.192.7:7844` (Chennai, `maa01`). An unsigned POST through the tunnel then got 400 `bad_signature`.
- The owner signed up, booked and pressed Pay; real test orders were created. Checkout's UPI test ID failed with "invalid UPI QR"; the card was not tried before the owner paused.
- A `createOrder` call to Razorpay took over 10 s: the client's timeout fired and the API answered **500** ("unhandled error", a `TimeoutError`). Presses during the wait got 409 `in_progress` and the next press after it got a new order (200), so the retry rules held.

Open problems from this attempt (not fixed):
- A Razorpay timeout or network error should answer 502 or 503 (`payment_provider_unavailable`), not 500: wrap `fetch` errors in `GatewayError` in `razorpay.ts` and map gateway errors in the pay route. Test first.
- A timed-out `createOrder` may still have made an order at Razorpay, so a retry can leave a second order for the same booking (same receipt). Only the stored one can be paid through our page, and unpaid orders lapse, so no money risk seen; worth knowing for the notes.

To resume step 5 (everything was stopped; the local database is empty again):
1. In the owner's Terminal panel (outside Claude's sandbox; `npm.cmd`, not `npm`): `npm.cmd run db:local`, then `npm.cmd run seed`, then `npm.cmd run api` and `npm.cmd run pay-test`.
2. `cloudflared tunnel --no-autoupdate --edge 198.41.192.7:7844 --url http://127.0.0.1:4002` (full path `C:\Users\komal\AppData\Local\Microsoft\WinGet\Links\cloudflared.exe`; `--edge` because of the dummy-address problem above). A quick tunnel gets a **new URL every start**, so the webhook URL in the Dashboard must be set to `https://<new>.trycloudflare.com/api/payments/webhook` each time. Earlier URLs are dead. Check it from the built-in browser (a GET gives the forwarder's empty 404, an unsigned POST gives 400 `bad_signature`).
3. Dashboard, test mode (path from Razorpay's docs, read 2026-11-04): Accounts & Settings, then Webhooks under "Website and app settings", then "+ Add New Webhook" (or select it and Edit). URL as above, the secret from `RAZORPAY_WEBHOOK_SECRET` in `.env`, events `payment.captured` and `order.paid`. Razorpay's docs give OTP 754081 for webhook changes in test mode. Automatic capture is Razorpay's default (docs), so only check it was not set to manual.
4. http://127.0.0.1:4001: sign up, book, pay with a **test card**, not UPI: Visa `4100 2800 0000 1007` (from Razorpay's test-card docs), any future expiry, any CVV, then Success on the mock bank page. Then check booking, seat and `webhookEvents` in the database, and the API log for the webhook request.

Seen in the setup run: the sweeper released both run-out test holds on its own. cloudflared's precheck found Cloudflare's region2 blocked from the campus network (QUIC and HTTP/2) and region1 open; the tunnel connected through region1, and an unsigned POST through it reached the webhook (400 `bad_signature`). If it fails to connect next time, try `--protocol http2`.

Done and verified (38 tests, 5 runs in a row; typecheck and lint clean):
- Pay window: extends the hold once, one order per booking for the booking's amount; pressing again returns the same order; 410 and no order when the hold is gone; nobody else can pay for a booking (`api/test/payment.test.ts`).
- Client callback: bad signature refused; a signature made over Checkout's order id instead of ours refused; good signature confirms only a captured payment, otherwise 202.
- Webhook: bad signature refused; `payment.captured` confirms booking and seat; one event delivered 4 times (3 at once) confirms once and is recorded once; webhook and callback together confirm once; wrong amount not confirmed; a crash between the seat and booking writes is repaired by the next delivery; a payment after the hold was lost is refunded once, also when delivered twice (I6); other events change nothing.
- The fetch-based Razorpay client sends the right URL, Basic auth and body, encodes ids into the path, and its errors never contain the secret (`api/test/razorpay-client.test.ts`, with fetch replaced).
- cloudflared 2026.10.7 installed with winget (per user).
- Test-mode keys in the root `.env` (made from the owner's key CSV by a script that prints no values; key id starts `rzp_test_`). `keys/` is git-ignored, since the CSV sat in `api/keys/` unignored.
- The fetch client against the real Razorpay test API (2026-11-04): `POST /pay` created a real test order for 75,500 paise and Checkout opened with it.
- Dev-only payment page, `npm run pay-test` (`scripts/pay-test.ts` and `.html`): page and `/api` pass-through on 127.0.0.1:4001; webhook-only forwarder on 127.0.0.1:4002, which answers 404 to anything but `POST /api/payments/webhook`. The cloudflared quick tunnel points at 4002, so the internet reaches only the signed webhook; an unsigned POST through the tunnel got 400 `bad_signature`.

Not done yet (step 5 of the plan):
- The webhook in the Dashboard (owner), one real test-mode payment end to end, `docs/notes/stage-4.md`.

Found in the real run, and fixed:
- The pay window set the hold's end to now plus 5 minutes, as MICRO_DESIGN section 4 said, but with a 10-minute hold that shortened it: a booking held until 19:38 was cut to 19:33 when Pay was pressed. Fixed with the owner's OK (2026-11-04): the hold now ends at the later of its current end and now plus the pay window. Test first (`never shortens a hold ...` in `api/test/payment.test.ts`, seen failing with 20 minutes cut to 5); 39 tests pass 3 runs in a row.

Running it on this PC:
- Claude Code's command sandbox answers every outside host name with 192.0.2.1, so anything that calls Razorpay or Cloudflare (the API, cloudflared) runs in the owner's Terminal panel, outside the sandbox. Seeding and local checks work inside it.
- The owner's PowerShell blocks `npm.ps1` (execution policy); `npm.cmd run ...` works without changing it.

Decisions changed (with the owner's OK):
- Razorpay is called with plain `fetch`, no `razorpay` package (owner, 2026-11-03).
- Pay window: the later of the hold's end and now plus 5 minutes, not always now plus 5 minutes (owner, 2026-11-04; MICRO_DESIGN section 4).

For the owner to confirm:
- The client callback asks Razorpay whether the payment was captured before confirming (one extra API call), because a signature alone does not prove capture.
- A signed webhook with the wrong amount or an unknown order is answered 200 and logged, not refunded automatically.
- New index: bookings on `razorpayOrderId` (unique, sparse).
