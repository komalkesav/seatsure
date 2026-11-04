# Stages

One stage per session. Each stage ends with: tests passing, evidence recorded, docs/PROGRESS.md updated, docs/notes/stage-N.md written. Stages 1 and 2 are the existing harness.

Order matters: seat correctness first, then money, then the rush controls, then the screens, then extras, then the full-stack load test, then delivery.

## Stage 3: Core on MongoDB

Build:
- Repo skeleton: `api/`, `web/` (empty for now), `loadtest/`, `scripts/`; move the stage 1 and 2 files into `harness/` with `git mv`.
- TypeScript, lint, Jest, `.env.example`, `docker-compose.yml` with MongoDB replica set and Redis.
- Collections and indexes from docs/ARCHITECTURE.md.
- Seed script: one journey, 1,000 seats.
- Register and login (JWT).
- Booking-first plus atomic claim, hold expiry (lazy and sweeper), cancel. No payment yet.
- `GET` journey and seat list.
- k6 scenario A and `scripts/verify.ts`.

Done when:
- The concurrency tests in MICRO_DESIGN section 11 (claim, same user, expiry) pass against a real replica set.
- Scenario A on the owner's PC at the rates the machine could handle: held seats equal 1,000, bookings active equal 1,000, no seat with two bookings, no user with two active bookings. Recorded in `RESULTS-stage3.md` with the limits and how it differs from the Redis harness.
- The original target of 200,000 attempts in 60 seconds was not reached on the laptop (k6 could start about 30,000 of them). The owner accepted stage 3 on that basis. The full-rush target moves to stage 8, with the queue and sold-out flag in front.

Evidence: test output, verify output, k6 summary.
Resume: makes the MongoDB claim and hold true. The load test line is already true from stage 1.

## Stage 4: Payment (Razorpay test mode)

Build:
- Pay window extension, create order, client verify route, webhook route, confirm function, refund on lost hold, `webhookEvents`.
- A small interface around the Razorpay client so tests can use a fake.
- A manual test script in `docs/notes/stage-4.md`: how to run a payment with Razorpay test credentials and a tunnel.

Done when:
- Tests pass: bad signature rejected, good one accepted, duplicate webhook confirms once, amount mismatch rejected, crash between seat and booking writes repairs itself, payment after hold loss is refunded.
- One real test-mode payment confirms a booking end to end, shown in the notes with the steps and what was seen.

Resume: makes "confirming only after payment is verified" true.

## Stage 5: Queue, rate limits, bot blocking

Build:
- Redis queue, heartbeat, admission worker (Lua), admission check on booking.
- Token bucket rate limiter (Lua) on the routes listed in MICRO_DESIGN section 7.
- Config for admissions per second, with a note of where the number came from.

Done when:
- Tests pass: order, per-second cap, dead clients skipped, 429 with Retry-After, one queue entry per user.
- A run shows requests reaching the claim at no more than the configured rate, next to the stage 3 run without the queue. Recorded with limits.
- The write-up says what bot blocking does not stop.

Resume: makes "waiting queue and bot blocking" true, in the limited sense above.

## Stage 5b: fairer opening and verified accounts

Added on 2026-11-04, after stage 5 was built. Run it as its own short session.

Why:
- A plain first-come queue rewards speed, and speed favours bots. Queue-it's virtual queue randomizes everyone who arrives before a timed sale, and puts later arrivals at the back.
- IRCTC's main reported anti-bot measure is verified identity (Aadhaar OTP for Tatkal bookings, reported in December 2025), not network filtering.

Build:
- An `opensAt` time on a rush journey. Before it, joining adds the user to a pre-queue (a Redis set, one entry per user). At `opensAt`, one process shuffles the pre-queue once and gives each user a place in the normal queue in that random order. Use a proper shuffle (Fisher-Yates) with `crypto.randomInt`, not `Math.random`. After `opensAt`, arrivals join at the back in order of arrival.
- The switch must be safe against joins that arrive during the shuffle: each one either lands in the pre-queue before the shuffle takes it, or goes behind the shuffled block. Never lost, never twice. Use one Lua script or a phase flag, and test it.
- An email OTP before a user may join the queue: one code per user, short expiry, a few tries, stored hashed. Sending real email needs a new dependency or provider, so ask the owner first (CLAUDE.md rule 7). Until then, run the OTP in demo mode: the code is printed in the server log, and every write-up says the OTP step is a demo that verifies nothing.

Done when:
- Tests pass: every pre-queue user gets exactly one place; everyone who arrives after `opensAt` is behind them; a user joining twice before opening appears once; with a fixed random source the shuffle gives a known order; joining without a valid OTP is refused; a join during the switch is not lost or doubled.
- The write-up says what this does and does not do. The raffle removes the advantage of arriving first, not the advantage of having many accounts. An OTP in demo mode proves nothing about who the user is.

Resume: no new line. Keep the stage 5 wording.

## Stage 6: Frontend

Build:
- Register, login, journey page with seat map, queue screen with position, hold countdown, Razorpay Checkout, confirmation, my bookings, cancel.
- Plain, fast, readable. No UI library beyond what the owner approves.
- Component tests for the seat map and countdown. One end-to-end test of the happy path if it can be done cheaply (ask first).

Done when:
- The owner can complete a booking from the browser in test mode. Steps and a short note on what was seen are in docs/notes/stage-6.md.

## Stage 7: Live updates and waitlist

Build:
- Socket.io batches, snapshot plus delta with `seq`, reconnect reload.
- Waitlist join, `promoteNext`, notification to the promoted user (socket plus stored), pay window, next-in-line on expiry.
- Waitlist cap per class: at most 25% of the seats in that class, configurable. Once the cap is reached, new waitlist joins are refused with a clear message. The 25% comes from a reported IRCTC move (Business Today, May 2026); here it is a policy choice, not a measurement.
- Keep the waitlist count with an atomic conditional update (count below the cap), not count-then-insert, which can go over the cap when requests race. Decrease it when an entry leaves.

Done when:
- Two browser windows show a booking from one in the other. Record how long it took if a time is quoted, and say how it was measured.
- Invariant I7 test passes: cancel while fresh claims run; the freed seat goes to the waitlist.
- Cancelling a confirmed booking refunds it (test mode) and promotes the first waiting user.
- 200 simultaneous waitlist joins against a cap of 10 give exactly 10 entries. The cap only refuses new waitlist joins; it does not stop bookings, promotions or the queue.

Resume: makes "live seat availability" and "waitlist moves up after a cancellation" true.

## Stage 8: Full-stack load test and report

Build:
- k6 scenario B with the queue, rate limits and a fake payment path.
- Try the full rush again: 200,000 attempts over 60 seconds with the queue and sold-out flag in front, on the strongest machine available. Report what was reached, even if it falls short.
- Run each scenario more than once. Run `scripts/verify.ts` after each.
- `RESULTS-stage8.md`: a table comparing stage 1, stage 2, stage 3 and stage 8, plus a "what this does not show" section.

Done when:
- The report is written from the run files only, and every number in it can be found in `results/`.

## Stage 9: CI, containers and AWS

Build:
- Dockerfiles, compose for production, Nginx config.
- GitHub Actions CI and deploy workflows.
- EC2 setup notes, HTTPS if a domain exists, Razorpay webhook pointing at the deployed URL, smoke test script.
- Final README: what it is, architecture picture, how to run, results with links, honest list of limits.

Done when:
- CI is green on a pull request.
- A deploy ran from GitHub Actions and the app is reachable at a URL the owner can open.
- A real test-mode payment worked on the deployed copy.

Resume: makes "automatic tests on every change and deployment on AWS" true. If any of it is not done, say so in PROGRESS.md so the resume line can be cut.

## Optional later

- Several passengers in one booking (needs a transaction across seat updates and a release on failure).
- Socket.io Redis adapter for more than one API instance.
- Proof-of-work on queue join.
- Email or SMS notification for waitlist promotion.
