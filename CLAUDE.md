# SeatSure: build brief for Claude Code

Read this file first. Then read docs/ARCHITECTURE.md, docs/MICRO_DESIGN.md, docs/PERFORMANCE.md, docs/STAGES.md and docs/PROGRESS.md before writing code. docs/PERFORMANCE.md was added by the owner and is part of the brief.

## What this is

A train ticket booking app for the moment bookings open (Tatkal-style), when a huge crowd goes for the same few seats. It is a student portfolio project for 2027 campus placements. The owner must be able to explain every part in an interview, so clarity beats cleverness.

## The problem

1. Many users ask for the same few seats at the same instant. "Find a free seat, then book it" is two steps with a gap between them, so many users get the same seat. This was reproduced (see below).
2. Far more requests arrive than there are seats. Most of them must be turned away cheaply, and the rest let in at a rate the database can take.
3. A user who takes a seat and never pays blocks it. Seats must be held for a short time, then released.
4. A booking must be confirmed only when payment is verified. If a payment arrives for a seat the user no longer holds, it must be refunded.

## What already exists (test harness, not the app)

Files in `harness/` (moved there at the start of stage 3): server-naive.js, server-fixed.js, loadgen.js, verify.js, verify-fixed.js, run-baseline.sh, run-fixed.sh, RESULTS.md, RESULTS-stage2.md, results/.

- Stage 1 showed the naive server issuing 9,101 confirmations for 1,000 seats (778 seats sold more than once).
- Stage 2 showed an atomic claim and expiring holds issuing exactly 1,000 with no duplicates.
- Both ran on Redis as a stand-in for MongoDB, with simulated payment and assumed pay timings. Read the "does not show" sections in the RESULTS files; they still apply to those numbers.
- Do not edit their results.

## Decisions already made (do not change without asking the owner)

- Language: TypeScript everywhere (strict mode).
- API: Node.js and Express. Validation with zod. Logging with pino. Security headers with helmet.
- Database: MongoDB, official `mongodb` driver (not Mongoose). MongoDB owns all seat and booking state.
- Redis (ioredis): waiting queue, admission tokens and rate limits only. Redis never decides who owns a seat.
- Auth: email and password with bcrypt, JWT access token.
- Payment: Razorpay in test mode, real API, signed webhook.
- Realtime: Socket.io inside the API process.
- Frontend: React with Vite and TypeScript.
- Tests: Jest and supertest. Integration tests use a real MongoDB replica set (mongodb-memory-server's replica set, or the docker-compose one).
- Load test: k6 on the owner's PC, plus a verifier script that reads MongoDB.
- Delivery: Docker, docker-compose, Nginx, GitHub Actions, AWS EC2.
- Repo layout: `api/`, `web/`, `loadtest/`, `scripts/`, `harness/`, `docs/`.

## Rules (these matter more than speed)

1. **No unmeasured claims.** Never write a number, a speed-up or "handles N users" in any file unless a run produced it. Every result file states: what ran, on what machine, how many runs, and what it does not show.
2. **Tests first for anything that touches seats or money.** Write the failing concurrency or signature test, then the code.
3. **One stage per session.** Stop at the end of the stage. Do not start the next one.
4. **Update docs/PROGRESS.md at the end of every stage** with three lists: done and verified, done but not verified, not done. A feature is "verified" only if a test or a run shows it.
5. **Write docs/notes/stage-N.md at the end of every stage** for the owner's interview prep: what was built in plain words, how it works one level down, why this choice and not the alternative, what can go wrong, and five likely interview questions with short answers.
6. **No secrets in the repo.** Razorpay keys, JWT secret and database URLs go in `.env` (git-ignored). Keep `.env.example` current.
7. **Ask the owner before** adding a dependency that is not in the decisions list, changing a decision, or deleting files.
8. **Keep the code small and readable.** No framework beyond what is listed. Comments explain why, not what.
9. **Efficiency matters.** The app must not feel laggy under the rush. Follow docs/PERFORMANCE.md, measure before and after any optimisation, and never claim to be faster than another system.
10. **Environment:** the owner uses Windows. Check `docker --version` first. If Docker is missing, use mongodb-memory-server for tests and a free MongoDB Atlas cluster for development, and say so in PROGRESS.md.

## How to start a session

1. Read the docs listed at the top.
2. Read docs/PROGRESS.md and find the next stage in docs/STAGES.md.
3. State the plan for the stage in a few lines and wait for the owner's go-ahead.
4. Build, test, record evidence, update PROGRESS.md and write the stage notes.
