# Performance

Goal: stay fast and correct during the rush, and prove it with measurements.

We cannot measure IRCTC, so no file in this project may claim SeatSure is faster than IRCTC or any other system. Compare only against our own earlier runs.

## What "efficient" means here

Measured in stages 3, 5 and 8, on the same test each time:

- Claim latency: p50, p95 and p99 at the tested arrival rate.
- Correctness under load: the invariants in ARCHITECTURE.md still hold.
- Error rate: server errors and timeouts.
- Rejection cost: how fast a request that cannot succeed (sold out, over the limit, not admitted) is turned away.
- Page readiness: time until the seat map is usable, measured in the browser dev tools with the conditions written down.

Targets are set by the owner after the first stage 3 run, from what was measured. Do not invent targets before that.

## Design rules

1. **Turn away failures early and cheaply.** On the booking route, check in this order: rate limit (Redis), JWT, admission token (Redis), sold-out flag (Redis), then MongoDB.
   - Sold-out flag: when a claim finds no seat, set `soldout:{journeyId}:{class}` in Redis with a short expiry of a few seconds. While it is set, answer 409 at once without touching MongoDB. Clear it whenever a seat is freed (cancel, expiry). MongoDB stays the authority; the flag is only a shortcut, and if Redis is down the check is skipped.
   - Trade-off to record: a stale flag could show "sold out" for a moment after a seat frees. Keep the expiry short and clear it on free.
2. **As few database round trips as possible for the claim, and never a read followed by a write.** The claim is two hinted steps (a free seat first, then a run-out hold), so two round trips when nothing is free. It began as one query, but MongoDB kept reusing a cached plan after the train sold out and every sold-out attempt read all 1,000 seats. Splitting it halved MongoDB's CPU use in the stage 3 runs (RESULTS-stage3.md). The sold-out flag in rule 1 skips both steps once the train is sold out.
3. **Index every query on the hot path.** Run `explain()` on the claim query and confirm it uses the (journeyId, class, status) index and does not scan the collection. Put the output in the stage notes.
4. **No polling storms.** Queue position checks every 3 to 5 seconds with random jitter, answered from Redis only. The seat map loads once, then applies batched changes; it does not refetch.
5. **Keep the Node event loop free.** No synchronous heavy work in request handlers. bcrypt is CPU heavy, so login is rate limited and users are expected to log in before the rush; the booking route only checks the token.
6. **Size the MongoDB connection pool on purpose** (`maxPoolSize`), from measurement, and record the value and why.
7. **Small responses.** Return only the fields the screen needs. Nginx compresses text responses and caches the hashed static files.
8. **Frontend:** small bundle, load the Razorpay script only when the user goes to pay, and update only the seats that changed on each batch instead of redrawing the whole map.
9. **Measure before optimising.** An optimisation goes in when a run shows the problem, or when it is cheap and safe like the rules above. Record before and after in the results file. Candidates to test, not facts: the sold-out flag, spreading claims across coaches to reduce contention on one document, pool size.

## Known limits of our numbers

- Load generator, API, MongoDB and Redis share one PC during tests, so absolute latency is not what a deployed system would give.
- Evenly spread arrivals are gentler than a real opening-minute burst. Say so in every results file, and add a front-loaded scenario in stage 8.
