# Stage 5 notes: waiting queue, rate limits, bot blocking

For interview prep. Numbers come from `RESULTS-stage5.md` and `results/stage5/`; nothing here is claimed beyond what a test or a run showed.

## What was built, in plain words

When a train has the rush flag on, nobody books straight away. You join a queue and the page checks your place every few seconds. Once a second the server lets the next group in, in the order people arrived, up to a set number. Being let in gives you two minutes to send your booking. Anyone whose page stopped checking in (closed tab) is skipped, so they don't waste a place.

Around it:
- **Rate limits:** each address and each user gets a small allowance per route. Floods get "429, try again in N seconds".
- **Sold-out shortcut:** once a train is sold out, the next requests get "sold out" from Redis without touching the database.
- **Redis down:** rush routes say "try later" (503) instead of letting everyone through. Trains without a rush keep working.

## How it works, one level down

All of it lives in Redis, each step as one Lua script. Redis runs a script without letting other commands in between, so every check-and-update is atomic.

- **Join:** if you are not in the queue yet, take the next arrival number (`INCR`) and add yourself to a sorted set scored by that number (`ZADD`). Joining twice just returns your place, so one user is in the queue once.
- **Status check (heartbeat):** your place is your rank in the sorted set. Each check also sets an "alive" key with a 30-second expiry.
- **Admission round** (once a second, one process only): pop users from the front (`ZPOPMIN`). For each one whose alive key still exists, set an admission key with a 120-second expiry; skip the rest. Stop after N admitted. Popping and admitting in one script means a crash can never pop someone without admitting them.
- **Booking on a rush train:** the route checks the admission key before anything else touches MongoDB. Without one, 403 plus your queue status.
- **Claim limit:** a counter per second of Redis's clock (`INCR` on a key named after the second, expiring after 2 s). The first N bookings in a second go through to the claim; the rest get 429 with "retry after 1 s". Added after the first runs showed bursts (below).
- **Order of checks on booking** (PERFORMANCE rule 1): address limit, token, per-user limit, admission, sold-out flag, claim limit, and only then the MongoDB claim.
- **Token bucket:** each bucket stores tokens and a time. A request refills it for the time passed (capped at the burst size), then takes a token or gets told how long until one is back. The time comes from Redis, so API processes with different clocks agree.
- **Which address:** `req.ip`. It is the forwarded one only when `TRUST_PROXY` names the proxy (Nginx on the same host: `loopback`); otherwise a client could invent a new address per request.

## Why this and not the alternative

- **Queue in Redis, not MongoDB.** The queue is hit by everyone, every few seconds, during the rush. It is short-lived data where losing it is tolerable, and Redis answers from memory. MongoDB stays the only owner of seats.
- **Admit a fixed number per second, not "first N win".** The claim rate the database can take was measured in stage 3; the queue turns an unbounded arrival rate into that rate.
- **Lua scripts, not several commands.** Join (number plus add) and admit (pop plus admit) must not be interleaved by other clients. `MULTI` cannot branch on a value it just read; a script can.
- **Heartbeat, not trusting everyone who joined.** Closed tabs would otherwise use up admissions while real users wait.
- **Token bucket, not a fixed window.** A fixed window lets a client send twice the limit across a window boundary; a bucket gives a steady rate with a bounded burst.
- **Fail closed for the queue, open for the rest.** Without Redis nobody can be let in fairly, so a rush says "try later". Outside a rush, bookings are still correct, because MongoDB alone guarantees them.
- **Sold-out flag with a short expiry.** Most requests in a rush end in "sold out"; answering them from Redis spares the database. The expiry (3 s) bounds how long a freed seat can be hidden if nothing clears the flag.

## What can go wrong

- **Admitted but held back.** Users over the claim limit wait a second or two and retry; the answer times went up with it (p95 from 18 ms to 53–59 ms on the laptop).
- **Counting by two clocks.** The limit counts by Redis's clock, the bookings' times are the API's, so a slot taken at the very end of a second can show up in the next one (one run had a 52).
- **N is per rush journey.** Two rush trains at once let in 2N a second in total.
- **One person with many accounts gets many places.** The queue is fair per account, not per person.
- **Many addresses.** Address limits only stop floods from one place; a botnet or many proxies get many allowances.
- **The admission worker stops.** If its process dies, nobody is let in until it restarts. In cluster mode the primary runs it; a dead primary stops the API anyway.
- **Redis restarts.** The queue is lost and everyone must join again; seats are safe in MongoDB.
- **Sold-out flag and the sweeper.** When the sweeper frees an expired hold it does not clear the flag, so that seat can look sold out for up to 3 s.

## What bot blocking does not stop

- A determined operator with many accounts and many IP addresses: each account gets one queue place and one live booking, and each address its own allowance.
- Scripts that behave like a person: join once, check in every few seconds, book once.
- Being first in the queue: joining earlier is what a fast script does best. A proof-of-work on joining (MICRO_DESIGN section 7, optional) would slow mass joining, not one fast client.
- Captcha, device fingerprints and payment-time checks: not built.

## Five likely interview questions

1. **Why do you need a queue if the claim is already atomic?** Atomic means correct, not cheap. In stage 3 the laptop's database ran out of CPU around 400 attempts a second while staying correct. The queue lets people in at a rate it can take, and tells everyone else their place instead of failing them.
2. **You let in 50 a second. Why did more than 50 bookings arrive in one second, and what did you do?** Users only learn they're admitted at their next check-in, every 3 to 5 s, so several seconds of admissions book together; the run showed 120 in one second. I added a per-second counter right before the claim, and the next runs held 50.
3. **How do you make sure a user isn't popped from the queue and then lost?** Popping and admitting happen in one Lua script, which Redis runs without anything in between. If the process dies, the script either ran completely or not at all.
4. **What happens when Redis goes down during a rush?** Rush routes answer 503 instead of letting everyone through, because without the queue there is no fair order. A test with Redis unreachable shows a rush booking gets 503 while a normal train still books.
5. **How do you rate-limit without trusting the client's IP header?** (And joining many times: join adds a user only if absent, inside one script; a test joins one user 10 times at once and finds one entry.) Express takes the forwarded address only from a proxy named in `TRUST_PROXY`. A test sends 12 logins, each with a different made-up `X-Forwarded-For`, and the last 2 still get 429.

## What the run showed

From `RESULTS-stage5.md`, all on the owner's laptop, 1,500 users arriving at 150 a second for 1,000 seats:
- Without the queue, claims reached MongoDB at 150 a second, the arrival rate, until sold out.
- With the queue let in at 50 a second, claims averaged 43.7 and 47.7 a second over two runs.
- But the busiest second had 120 and 123 claims. Users learn they were admitted only at their next check-in, 3 to 5 s later, so several rounds' worth book in the same second. Admission alone caps the average, not each second.
- With the claim limit added, two more runs reached the claim at 50 a second until sold out: no second above 50 in one, at most 52 in the other (counted by the API's clock).
- Every invariant held in all five runs, and 495 of 500 "sold out" answers (before the limit) came from the Redis flag without touching MongoDB.

Interview angle: a measurement disagreed with the design. The design said "N a second"; the run showed "N a second on average, with bursts", the reason, and the fix, which the next run confirmed.
