# SeatSure

Train ticket booking for the moment bookings open, when a crowd goes for the same few seats.

## State of the project

Built so far (load-test harness only, not the full app):
- Stage 1: naive server that double-books under load (server-naive.js). Results in RESULTS.md.
- Stage 2: atomic seat claim and expiring seat holds (server-fixed.js). Results in RESULTS-stage2.md.

The harness keeps seat inventory in Redis as a stand-in for MongoDB. Payment is simulated.

Not built yet: the real app on MongoDB, payment, waiting queue, bot blocking, waitlist, live seat updates, frontend, CI and AWS deployment.

## Build plan

The full build is specified for Claude Code:
- `CLAUDE.md`: brief, decisions, rules.
- `docs/ARCHITECTURE.md`: components, data model, invariants.
- `docs/MICRO_DESIGN.md`: how each part works one level down.
- `docs/STAGES.md`: stages 3 to 9 with what counts as done.
- `docs/PROGRESS.md`: status and which resume line each stage makes true.

## Run the harness

`npm install`, start redis-server, then
- `./run-baseline.sh raw 0`
- `./run-fixed.sh atomic atomic`
- `./run-fixed.sh holds holds`
