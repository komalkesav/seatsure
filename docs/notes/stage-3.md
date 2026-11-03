# Stage 3 notes: the core on MongoDB

For interview prep. Numbers come from `RESULTS-stage3.md`; nothing here is claimed beyond what a test or a run showed.

## What was built, in plain words

An API that lets a logged-in user ask for a seat on a train. If one is free, they get it "held" for 10 minutes (payment comes in stage 4). If none is free, they are told "sold out". A user can hold only one seat per train. A hold that runs out goes back on sale. A user can cancel their hold.

Around it: register and login, reading a train and its seat map, a script that fills the database with one train of 1,000 seats, a load test (k6) that throws thousands of users at it, and a checker that reads the database afterwards to prove no seat was given twice.

## How it works, one level down

**Booking first, then the seat.** A booking request does, in order:

1. Insert a booking row: user, train, class, price (read from the train, never from the client), `status: pending_payment`, `active: true`. A unique index on (user, train) that only covers rows with `active: true` makes the database refuse a second live booking from the same user, even when two of their requests arrive in the same millisecond.
2. Claim a seat with one `findOneAndUpdate`: "find a free seat of this class on this train, sorted by coach and number, and in the same step set it to held for this booking". MongoDB applies an update to one document atomically, so if two requests aim at the same seat, one changes it and the other no longer matches and moves on.
3. If no seat matched: mark the booking `cancelled`, `active: false`, answer 409 "sold out".

**Two claim steps.** Step one looks for a free seat. Only if there is none, step two looks for a held seat whose hold has run out. "Run out" is decided by the database's clock (`$$NOW`), not the API server's, so two servers with different clocks cannot disagree. Each step names the index it must use (a "hint").

**Holds.** A hold is just `status: held` and `holdExpiresAt` on the seat document. No timers in memory, so a restart loses nothing. Two ways a hold ends:
- Lazily: the next claim may take over a run-out hold (step two) and marks the old booking `expired`.
- The sweeper: every 5 seconds it frees run-out holds and marks their bookings `expired`. It also closes pending bookings older than a minute that no seat points to (left behind if the process died between step 1 and step 2).

**Idempotency key.** Every booking request must carry an `Idempotency-Key` header. If the client times out and retries with the same key, it gets the booking the first request made instead of a second one (unique index on user + key).

**Auth.** Passwords hashed with bcrypt (cost 10). Login returns a JWT (HS256, 1 hour) whose `sub` is the user id. The server only accepts HS256, so a token claiming another algorithm (or "none") is refused. A wrong password and an unknown email get the same answer, and the unknown email still runs a bcrypt compare, so timing does not reveal who has an account.

**Load test and checker.** k6 sends attempts at a fixed rate whatever the server does (open loop), each as a new user. Afterwards `scripts/verify.ts` reads MongoDB and counts: seats claimed by two live bookings, held seats whose booking is not live, users with two live bookings, and so on. All must be 0.

## Why this and not the alternative

- **Atomic update vs "read, then write".** Reading a free seat and then writing it leaves a gap where others read the same seat. That gap sold 778 seats twice in stage 1. One conditional update has no gap.
- **Atomic update vs a transaction or a lock.** A transaction would also work but costs more round trips and retries under contention, and a lock would make everyone queue on it. One document per seat plus one conditional update is the simplest thing that is correct.
- **Booking first vs seat first.** If the seat were claimed first, two requests from the same user could both claim seats before either wrote a booking. Writing the booking first lets the unique index stop the second one before it touches a seat. The cost: every request, even a sold-out one, writes a booking (more database work per request; see the load test).
- **Hold in the seat document vs a timer or a TTL index.** A timer dies with the process. A TTL index deletes documents; it does not reset them to free. A timestamp the claim and the sweeper both understand survives restarts.
- **Database clock vs server clock.** With several API servers, their clocks drift. `$$NOW` gives every request the same judge.
- **Hints vs trusting the planner.** Measured, not guessed: in the first full run, MongoDB reused a plan it had picked while seats were free, so every "sold out" claim read all 1,000 held seats. Splitting the claim and pinning each step's index halved mongod's CPU for the same load.
- **Native driver vs Mongoose.** The claim uses an update pipeline (`$dateAdd` on `$$NOW`). The native driver passes it through as written.

**More than one API process.** Node runs JavaScript on one core. With `API_WORKERS=3`, a primary process starts 3 workers (`node:cluster`). It hands each new connection to the next worker in turn, and the workers serve HTTP. The primary runs the sweeper, so exactly one sweeper runs. Correctness does not depend on this: MongoDB decides who gets a seat, so any number of processes can claim at once. The default stays 1, because Socket.io (stage 7) lives in the API and needs one process until it has sticky sessions and an adapter.

## The claim's query plan

From `scripts/explain-claim.ts` (full output in `results/stage3/explain-claim.txt`), on a journey of 1,000 seats. Keys and documents read per claim:

| Train state | Step 1: free seat, index (journeyId, class, status, coach, number) | Step 2: run-out hold, index (status, holdExpiresAt) | First version: one `$or` query, planner's choice |
|---|---|---|---|
| All free | 1 | 0 | 1 |
| Half held | 1 | 0 | 501 |
| All held, none run out | 0 | 0 | 0 (fresh plan; under load the cached plan read 1,000) |

Neither step scans the collection. Step 2's 0 comes from MongoDB turning `$expr: { $lte: ['$holdExpiresAt', '$$NOW'] }` into index bounds.

## What can go wrong

- **The machine runs out of CPU.** On the owner's laptop, one Node process handled 250 attempts per second cleanly and was saturated by 400 per second. Three worker processes handled 400 per second cleanly. The 3,333 per second of scenario A was far beyond either: k6 could send only about 30,000 (one process) or 34,000 (three) of the 200,000 attempts in the minute. Correctness held anyway. The database alone used 2.8 to 4.6 CPU ms per attempt, mostly because booking first writes a booking even for a sold-out attempt. At 3,333 per second that is more cores than the laptop has. The answer is the waiting queue (stage 5), which lets in only what the system can take, plus a cheap "sold out" answer that skips the database.
- **Process dies between writes.** After step 1 (booking, no seat): the sweeper closes the booking after a minute. After the claim but before the booking gets its `seatId`: the seat still points to the booking, so nothing is lost. During cancel, after freeing the seat: the sweeper closes the booking.
- **Contention on one document.** Every request in a rush aims at the same "first free seat". Only one wins each time; the others retry inside MongoDB. Not the limit yet, but it could be on a faster API.
- **A user with many accounts** can still hold many seats. One-per-user is per account.
- **Coach order.** Coaches sort as text (S1, S10, S2), so seats fill in that order. Cosmetic; the seat map should sort numerically.

## Five likely interview questions

1. **How do you stop two people getting the same seat?**
   One conditional update per seat: "set to held if it is still free". MongoDB applies it atomically, so only one request can change a given seat. In the tests, 200 simultaneous requests for 50 seats gave exactly 50 holds on 50 different seats. In the load runs, 1,000 seats gave exactly 1,000 holds every time.

2. **How do you stop one user grabbing many seats?**
   A unique index on (user, train) that only covers live bookings, and the booking is written before the seat is claimed. A second live booking from the same user fails at the index, so it never reaches a seat. Tested with 20 simultaneous requests from one user: one booking.

3. **What happens if a user holds a seat and never pays?**
   The hold has an expiry time stored on the seat. A sweeper frees run-out holds every 5 seconds, and a new claim can also take over a run-out hold directly, so a seat is never stuck. The old booking is marked expired, and that user can book again.

4. **What did the load test show?**
   Correctness held under heavy overload: 1,000 holds for 1,000 seats, no duplicates, no user with two. But on my laptop one API process managed only about 250 to 380 attempts per second, far below the 3,333 per second I offered it. Three API processes kept up at 400 per second, and then the whole laptop ran out of CPU, with the database using nearly as much as the API. The test also showed a query that looked fine in `explain` but was slow under load because of plan caching, and splitting it halved the database's CPU. The real answer to the throughput gap is the waiting queue in the next stages: let in only what the system can take.

5. **Why does the database clock decide when a hold has run out?**
   If there are several API servers and their clocks differ by a few seconds, one server could think a hold has run out while another does not, and both could act on it. Using MongoDB's `$$NOW` inside the query means every request is judged by the same clock.
