# SeatSure

[![CI](https://github.com/komalkesav/seatsure/actions/workflows/ci.yml/badge.svg)](https://github.com/komalkesav/seatsure/actions/workflows/ci.yml)

Train ticket booking for the moment bookings open (Tatkal-style), when a crowd goes for the same few seats. A student portfolio project.

The problem it solves:
1. Many users ask for the same seat at the same instant. "Find a free seat, then book it" leaves a gap, and a naive server sold the same seat many times (below).
2. Far more requests arrive than there are seats. Most must be turned away cheaply, and the rest let in at a rate the database can take.
3. A user who takes a seat and never pays blocks it, so seats are held for a short time, then released.
4. A booking is confirmed only when the payment is verified. A payment for a seat the user no longer holds is refunded.

## How it works

```mermaid
flowchart LR
  B[Browser: React page] -->|HTTP and WebSocket| N[Nginx: page, gzip, front door]
  N -->|/api| A[API: Express, one process]
  N -->|/socket.io| A
  A -->|seats, bookings, waitlist: the only owner| M[(MongoDB, one-node replica set)]
  A -->|queue, admissions, rate limits| R[(Redis)]
  M -->|change streams| A
  A -->|orders, refunds| P[Razorpay test mode]
  P -->|signed webhook| N
```

- **Atomic claim, booking first.** The booking row is written first (a unique index allows one live booking per user and train), then one `findOneAndUpdate` takes a free seat. MongoDB applies it to one document atomically, so two requests cannot get the same seat.
- **Holds that run out.** A held seat has an end time; a sweeper gives run-out holds to the waitlist or frees them. Paying extends the hold once.
- **Payment.** Razorpay Checkout in test mode. The booking is confirmed from the signed webhook or the checked browser callback, whichever comes first; confirming twice is safe. A payment that arrives after the hold was lost is refunded.
- **The rush.** A Redis waiting queue lets a set number of users per second through to the claim, with token-bucket rate limits and a short "sold out" shortcut in front. A timed opening shuffles everyone who joined early.
- **Waitlist and live seats.** A freed seat goes straight to the longest-waiting user, never showing as free in between. Seat changes are read from MongoDB change streams and pushed to open seat maps over Socket.io in batches.

Details: `docs/ARCHITECTURE.md` (parts, data model, invariants) and `docs/MICRO_DESIGN.md` (each part one level down).

Stack: TypeScript, Node.js, Express, MongoDB (native driver), Redis (ioredis), Socket.io, React with Vite, Razorpay, Jest and Vitest, k6, Docker, Nginx, GitHub Actions.

## Results

Every number here comes from a results file; each file says what ran, on what machine, how many runs and what it does not show.

| Stage | What was shown | File |
|---|---|---|
| 1 | A naive "find, then book" server on Redis issued 9,101 confirmations for 1,000 seats; 778 seats were sold more than once | `harness/RESULTS.md` |
| 2 | An atomic claim with expiring holds issued exactly 1,000 | `harness/RESULTS-stage2.md` |
| 3 | The MongoDB claim under k6 load: no seat with two bookings, no user with two; what one laptop could and could not send | `RESULTS-stage3.md` |
| 5 | With the queue, claims reached MongoDB at the configured rate instead of the arrival rate | `RESULTS-stage5.md` |
| 6 | How fast the seat map is usable on the production build (one laptop) | `results/stage6/page-readiness.md` |
| 7 | A booking in one browser tab showing on another tab's seat map (one laptop, loopback) | `results/stage7/two-window.md` |
| 8 | The full flow under load (queue, booking, a fake payment gateway, waitlist): every invariant check passed after every run. With the queue in front, mongod used 37.5 and 38.9 s of CPU while about 200,000 users went through the queue, against 155.1 s for 34,089 attempts in stage 3. The laptop could not get 200,000 users to the server within 60 s | `RESULTS-stage8.md` |

The tests (`api/test`, `web/test`) check the invariants in `docs/ARCHITECTURE.md` against a real MongoDB replica set: for example 200 users at once for 50 seats give exactly 50 holds. CI runs them on every pull request (`.github/workflows/ci.yml`).

## Run it

### With Docker

```
cp .env.example .env          # then set JWT_SECRET (and Razorpay test keys to take payments)
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml exec api node dist/scripts/seed.js
```

Open http://localhost (or the `WEB_PORT` in `.env`). `npm run smoke -- http://localhost` checks the running copy through Nginx: page, gzip, register, live socket, book, cancel, webhook signature check. CI does exactly this on every pull request.

### Without Docker (development, Windows)

Needs Node 22 and Redis on 127.0.0.1:6379 (Memurai on Windows). On Windows PowerShell use `npm.cmd`.

```
npm install
cp .env.example .env      # then set JWT_SECRET
npm run db:local          # MongoDB replica set on 127.0.0.1:27017 (leave it running; data is thrown away on stop)
npm run seed              # one journey with 1,000 seats (--rush for a queue, --opens-in 120 for a timed opening)
npm run api               # http://127.0.0.1:4000/api
npm run web               # http://127.0.0.1:5173
```

- `npm test` (API, starts its own replica set; needs Redis), `npm run test:web`
- `npm run typecheck`, `npm run lint`
- `npm run verify -- <journeyId>`: invariant checks straight from MongoDB
- Load tests (k6): `loadtest/run-scenario-a.ps1`, `loadtest/run-scenario-q.ps1`

## Limits

- **Not deployed.** There is no public copy and no AWS setup: the containers have run only inside GitHub Actions, for the CI smoke test.
- **No HTTPS** in the container setup. Nginx answers plain HTTP; a real deployment needs a certificate in front of it.
- **Payments are test mode only.** See `docs/PROGRESS.md` for which payment paths were seen with real Razorpay test calls and which only with a fake gateway.
- **One API process** when live seat updates are on. More processes would need the Socket.io Redis adapter.
- **MongoDB and Redis have no passwords** in the compose file. They are reachable only on the compose network, not from outside.
- **The email code is a demo.** It is printed in the API log and proves nothing about who the user is.
- **Bot blocking stops floods and naive scripts only**, not someone with many accounts and addresses. The shuffled opening removes the advantage of arriving first, not of having many accounts.
- **Load numbers come from one laptop** with the load generator, API and databases sharing it. They are not what a deployed system would give, and nothing here is compared with any other booking system.
- The page sends no Content-Security-Policy header.

Status of every stage, what is verified and what is still open: `docs/PROGRESS.md`. Interview notes per stage: `docs/notes/`.

## Build plan

The build was specified for Claude Code: `CLAUDE.md` (brief, decisions, rules), `docs/STAGES.md` (stages and what counts as done), `docs/PERFORMANCE.md`.
