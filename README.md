# SeatSure

Train ticket booking for the moment bookings open, when a crowd goes for the same few seats.

## State of the project

- Stages 1 and 2 (`harness/`): a load-test harness on Redis. The naive server sold the same seat many times (`harness/RESULTS.md`); an atomic claim and expiring holds fixed it (`harness/RESULTS-stage2.md`).
- Stage 3 (`api/`): the core on MongoDB. Register and login, booking first then an atomic seat claim, holds that run out, a sweeper, cancel, journey and seat-map reads. Tested against a real replica set; load-tested with k6 (`RESULTS-stage3.md`).

Not built yet: payment, waiting queue, bot blocking, waitlist, live seat updates, frontend, CI and AWS deployment. Status and what is verified: `docs/PROGRESS.md`.

## Run it

Needs Node 22 or newer. Docker is optional (not used so far).

```
npm install
cp .env.example .env      # then set JWT_SECRET
npm run db:local          # MongoDB replica set on 127.0.0.1:27017 (leave it running)
npm run seed              # one journey with 1,000 seats; prints its id
npm run api               # http://127.0.0.1:4000/api
```

- `npm test`: API tests (start their own replica set)
- `npm run typecheck`, `npm run lint`
- `npm run verify -- <journeyId>`: invariant checks straight from MongoDB
- Load test (needs k6): `powershell -File loadtest/run-scenario-a.ps1 -Label <name>` with `npm run db:local` running

## Build plan

The full build is specified for Claude Code:
- `CLAUDE.md`: brief, decisions, rules.
- `docs/ARCHITECTURE.md`: components, data model, invariants.
- `docs/MICRO_DESIGN.md`: how each part works one level down.
- `docs/STAGES.md`: stages 3 to 9 with what counts as done.
- `docs/PROGRESS.md`: status and which resume line each stage makes true.
- `docs/notes/`: per-stage notes for interview prep.

## Run the harness

From `harness/`: `npm install`, start redis-server, then
- `./run-baseline.sh raw 0`
- `./run-fixed.sh atomic atomic`
- `./run-fixed.sh holds holds`
