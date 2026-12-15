# Micro design: one level down

Each section says what to build and why. Anything marked "to verify" must be checked against current docs or measured before it is relied on.

## 1. Atomic seat claim

A `findOneAndUpdate` on the `seats` collection. MongoDB applies a single-document update atomically, so two requests cannot both take the same seat.

- Two steps, each one atomic `findOneAndUpdate` (changed in stage 3, see below):
  1. Filter: same `journeyId` and `class`, `status: 'free'`. Hint the index `(journeyId, class, status, coach, number)`: the first free seat in order is its first entry.
  2. Only if step 1 found nothing: same `journeyId` and `class`, `status: 'held'` with a run-out hold, written as `$expr: { $lte: ['$holdExpiresAt', '$$NOW'] }` so the database clock decides, not the API server's clock. Hint the index `(status, holdExpiresAt)`; MongoDB turns the `$expr` into index bounds, so this reads nothing when no hold has run out.
- Update: an update pipeline (array form) that sets `status: 'held'`, `heldBy`, `bookingId`, `payStarted: false` and `holdExpiresAt` to `$$NOW` plus the hold length (`$dateAdd`).
- Sort: by coach and seat number so seats fill in order. Returns the document as it was before the update (to see whether a run-out hold was taken over, whose booking must then be marked expired), or null when none match.
- Null from both steps means sold out. Return 409.
- Needs MongoDB 5.0 or newer (`$dateAdd`). Use the 7.x image. Using the native driver avoids the casting surprises Mongoose has with pipeline updates.
- Why two steps (measured, RESULTS-stage3.md): the first version was one query with `$or` (free, or held and run out). Under load MongoDB reused a plan it had cached while seats were free, so every "sold out" claim read all 1,000 held seats; mongod's CPU halved after the split. The hints stop a plan cached in one phase of the rush from being reused in another.
- Contention note (still to measure): when thousands of requests chase the "first free seat", they fight over one document. In stage 3 the API process, not this, was the limit. If a later run shows it, try starting each request at a different coach (for example by user id) so they hit different documents.

## 2. One seat per user per journey (booking first)

Create the booking before claiming the seat.

1. Insert the booking with `active: true`. The unique partial index on (userId, journeyId) where `active` is true rejects a second active booking from the same user, even when two requests race. Return 409 "already have a booking".
2. Claim the seat (section 1), storing the booking id on it.
3. If no seat: set the booking `active: false`, status `cancelled`, return 409.
4. If the process dies between steps 1 and 2, the booking has no seat. The sweeper cancels `pending_payment` bookings that have no seat after one minute.

Idempotency: the client must send an `Idempotency-Key` header (8 to 100 characters; 400 without one). A repeat with the same key returns the booking it made (200) instead of creating a second one (unique index on userId and key). A repeat that arrives while the first is still claiming gets 409 `in_progress`; a repeat of a request that found the train sold out gets 409 `sold_out` again; the same key for a different journey or class gets 422.

## 3. Hold expiry

- A hold is `status: 'held'` plus `holdExpiresAt`. There is no timer in memory.
- Lazy release: an expired hold already counts as claimable in the claim filter, so a seat is never stuck.
- Sweeper: every 5 seconds, find seats with `status: 'held'` and `holdExpiresAt <= now`, release them (or promote the waitlist, section 8), mark their booking `expired` and `active: false`, and emit live updates. The sweeper exists so the seat counts and the seat map stay correct when nobody is claiming.
- Do not use a MongoDB TTL index for this. A TTL index deletes documents; it does not reset them.
- Hold length: 10 minutes in config for the real app, 10 seconds in tests (config, not hard-coded). Scenario A uses 10 minutes, so every seat granted is still held when the verifier reads the database; a load test of holds running out needs the short hold.
- The sweeper also closes a `pending_payment` booking older than one minute that no seat points to (a crash between the booking write and the claim, or a run-out seat taken over before its old booking was marked). It is marked `cancelled` if it never had a seat, `expired` if it had one.
- As built (stage 7, for the owner to confirm):
  - The sweeper hands each run-out hold to `giveUpSeat` (section 8): to the longest-waiting user if anyone waits for the class, otherwise free. Then the old booking is marked `expired`.
  - A fresh claim skips its second step (taking over a run-out hold) while the class has anyone on its waitlist (owner's pick b, 2026-12-08). Otherwise a fresh claim could take a seat that a waiting user should get. Free seats are still claimed as before, so the waitlist never blocks bookings.

## 4. Payment window

When the user starts payment, extend the hold once so a payment in progress cannot lose its seat.

- Atomic update: filter `{ bookingId, status: 'held', heldBy: userId, payStarted: false, holdExpiresAt > $$NOW }`, set `payStarted: true` and `holdExpiresAt` to the later of its current value and now plus the pay window (5 minutes in config). The later one, because a hold with more than 5 minutes left must not be cut short by pressing "pay" early (owner's OK, 2026-11-04, after the real test-mode run showed a 10-minute hold cut to 5).
- Only once, so a user cannot hold a seat forever. Pressing "pay" again returns the order already made, without extending; if the first press is still creating it, 409 `in_progress`.
- If the filter matches nothing and no payment is under way, the hold has already gone: return 410 and do not create a Razorpay order.
- If Razorpay fails to create the order, `payStarted` goes back to false so the next press can try again (the hold keeps its new end).

## 5. Razorpay (test mode)

Create order:
- Server calls the Orders API with amount in paise, currency INR, receipt = booking id, notes with the booking id. Store `razorpayOrderId` on the booking.
- Never take the amount from the client. Read the price from the journey.

Client:
- Razorpay Checkout opens with the order id. On success it returns order id, payment id and signature to the client, which sends them to `POST /bookings/:id/verify`.

Verify (client callback):
- Compute HMAC SHA256 (hex) of `orderId|paymentId` with the key secret, where `orderId` is the one stored on the booking, not the one Checkout returns (Razorpay's docs say so). Compare with the signature using a constant-time compare. Reject on mismatch (400).
- A good signature proves the payment belongs to the order, not that the money was captured. So fetch the payment from Razorpay: confirm only if it is `captured` for this order; otherwise answer 202 and leave it to the webhook.

Webhook (the authority):
- Route uses `express.raw`, mounted before `express.json`, because the signature is over the exact raw body. Compute HMAC SHA256 (hex) of the raw body with the webhook secret and compare with the `X-Razorpay-Signature` header. Reject on mismatch (400).
- Deduplicate on the `x-razorpay-event-id` header (unique per event). Run the confirm below first, then insert the event id into `webhookEvents`. A repeat delivery finds the id and returns 200. If the process died before the insert, the repeat just runs the confirm again, which is safe because confirm is idempotent. Do not insert first: a crash after the insert would make the retry skip the confirm and lose the booking. Two deliveries at once both confirm (safely); the second insert hits the unique index and is ignored.
- Handle `payment.captured` and `order.paid`; the payment is at `payload.payment.entity` (`id`, `order_id`, `amount`, `currency`). Look up the booking by order id (unique sparse index). Other events: 200, nothing done.
- A signed payment with the wrong amount, or for no known order, is not confirmed. It gets 200 (a retry would not change it) and an error log line, and the money is left for a person to look at.
- Checked against Razorpay's docs on 2026-11-03: the event names, both header names, both signature formats, the payload paths. Capture is a Dashboard setting (there is no API flag for it on orders), and uncaptured payments are refunded by Razorpay after a while: test mode needs auto-capture turned on. Not stated on the pages read: how Razorpay retries failed webhook deliveries.

Confirm (one function used by both callback and webhook, safe to run any number of times, also at once):
- Check the payment amount equals the booking amount, in INR (I5).
- Atomic update on the seat: filter `{ bookingId, status: 'held' }`, set `confirmed` (and `holdExpiresAt: null`). Then set the booking `confirmed` with the payment id.
- If the booking is already confirmed with the same payment id, return success without changes. A different payment for an already paid order is refunded.
- If the seat is already `confirmed` for this booking but the booking is still `pending_payment` (a crash between the two writes), finish the booking update and return success.
- If neither matches (the hold was lost), call the Razorpay refund API for that payment, set the booking `refunded` and `active: false`. This is invariant I6.
- Refunds are made at most once: the refund's `receipt` is `refund-<paymentId>`, which Razorpay treats as an idempotency key. When Razorpay refuses a retry, fetch the payment: if `amount_refunded` already covers it, the first refund went through.
- A captured payment for a hold that ran out but that nobody took yet still confirms: the seat was never anyone else's.

Local webhook testing needs a public HTTPS address (a tunnel such as ngrok or cloudflared in development, the EC2 address in deployment).

## 6. Waiting queue (Redis)

Purpose: let users in at a rate the database can take, in the order they arrived.

- Join: `INCR queue:{journeyId}:seq` for an arrival number, then `ZADD queue:{journeyId} NX <number> <userId>`. NX means a user cannot join twice. Position is `ZRANK`.
- Heartbeat: each position check sets `queue:{journeyId}:alive:{userId}` with a 30 second expiry. The admission worker skips users whose key is gone, so closed browsers do not use up slots.
- Admission worker: every second, one Lua script pops up to N users from the front, skips dead ones, and for each live one sets `admit:{journeyId}:{userId}` with a 120 second expiry. One script so a crash cannot pop a user without admitting them.
- N (admissions per second) is config. Set it from a measured claim rate, not a guess. Record where the number came from.
- `POST /bookings` for a journey with `rush` on requires a valid admission key; otherwise 403 with the user's queue status.
- Position updates: the client polls every 3 to 5 seconds with random jitter. Later this can move to Socket.io.
- Fairness limit: the queue is first come, first served per account. It does not stop one person with many accounts.
- As built (stage 5, for the owner to confirm):
  - Join, status and admit are each one Lua script (`api/src/queue.ts`). Join is idempotent: joining again returns your place. Status with heartbeat is the page's check; the booking route looks without refreshing the heartbeat.
  - Routes: `POST /api/journeys/:id/queue` (join) and `GET /api/journeys/:id/queue` (status), both need login. A journey without `rush` answers 409 `no_queue`.
  - N is per rush journey: two rush journeys at once let in N each.
  - One admission round a second; the next is scheduled when the last ends, so rounds never overlap or come faster. It runs once: in the single process, or in the cluster primary next to the sweeper.
  - Booking does not use up the admission: within its 120 s a user can retry after a timeout; one live booking per user (section 2) still holds.
  - Admission alone kept claims at or under N only on average: users let in by different rounds sent their bookings in the same second (busiest second 2.4 times N, RESULTS-stage5.md).
  - So a claim limit sits just before the claim for rush journeys (owner's OK, 2026-11-04): a counter per second of Redis's clock lets N bookings through each second; the rest get 429 `claim_busy` with `Retry-After: 1` and retry with the same idempotency key. It comes after the sold-out check, so sold-out answers never use a slot. With it, claims stayed at 50 a second in the runs (at most 52 counted by the API's clock).
  - The rush flag is read from MongoDB at most every 5 s per journey and kept in memory, so a request that will be turned away costs no database read.
  - Without Redis, rush routes answer 503 `queue_unavailable`; bookings for journeys without a rush still work.
- Timed opening (stage 5b). The owner's plan: before `opensAt`, joins go into a pre-queue set. At `opensAt` one script shuffles it once (Fisher-Yates, `crypto.randomInt`) and writes the places into the normal queue in that order, starting the arrival counter after the shuffled block so later arrivals land behind. A join during the switch must land on exactly one side. An email OTP is required before joining; demo mode prints the code and proves nothing.
- Timed opening as built (stage 5b, `api/src/queue.ts`; two differences from the plan above, for the owner to confirm):
  - `opensAt` is an optional date on a rush journey (seed: `--rush --opens-in <seconds>`), shown by `GET /api/journeys/:id`, and kept in memory with the rush flag (5 s). It is meant to be set once, before anyone joins.
  - Join: before `opensAt` by Redis's clock, the user goes into `prequeue:{journey}` (a set, so once however often they press) and the journey into `prequeues`. The answer is `{ state: 'pre_queue', opensInSeconds }`. The check-in keeps the heartbeat as before.
  - From `opensAt` on, the join script never adds to the pre-queue again. So the set is frozen, and there is no phase flag to keep in step: the time itself is the switch, read from one clock.
  - Opening: the admission loop (one process) first visits `prequeues`. Once Redis's clock is past `opensAt`, it reads the set, sorts it (Redis returns a set in no fixed order), shuffles it in Node and calls one Lua script with the order.
  - **Difference 1:** the shuffle runs in Node, not in the script, because Lua inside Redis has only `math.random`. Reading, shuffling and writing are three steps, but only the write changes anything, and it is one script.
  - The write gives the drawn users places -n to -1 in that order and deletes the pre-queue, in one script, only if the list is exactly the set (same size, all members, nobody twice). Otherwise it answers -1, changes nothing, and the next round reads again. A crash before the write also changes nothing.
  - **Difference 2:** instead of moving the arrival counter past the block, the block gets negative places and the counter keeps counting from 1. The block's size is only known when the opener reads it, and people who join in the second between opening and the write already hold numbers from 1. Negative places sort before all of them without reserving anything.
  - During the switch, a pre-queue user who joins or checks in is told `{ state: 'opening' }` and is not added again. Anyone else joins at the back as usual.
  - Admission skips a journey while its pre-queue exists, so nobody who came after opening gets in before the block has its places.
  - Script arguments go to Redis as one array, so a big pre-queue is not spread into one function call (V8 limits the number of arguments a call can take).
  - Not measured: how long the write blocks Redis for a large pre-queue (one script, one `SISMEMBER` and one `ZADD` per user).

## 7. Rate limiting and bot blocking

- Token bucket in Redis, one Lua script so the check and the update are atomic. Keys per IP and per user. Over the limit returns 429 with `Retry-After`.
- Stricter limits on register, login, queue join and booking than on reads.
- One queue entry per user (section 6) and one active booking per user (section 2).
- Behind Nginx, read the client IP from a trusted forwarded header only. Trusting it blindly lets anyone fake an IP.
- Optional, only if the owner asks: a small proof-of-work on queue join (the client must find a hash with a set number of leading zeros, the server checks it cheaply). It slows scripts that mass-join.
- Be honest in all docs: this stops floods and naive scripts. It does not stop a determined operator with many IPs and accounts.
- As built (stage 5, for the owner to confirm; `api/src/ratelimit.ts`). The numbers are policy choices, not measurements:

  | Rule | Per | Burst | Refill | When Redis fails |
  |---|---|---|---|---|
  | every request (except the Razorpay webhook) | address | 60 | 30/s | let through |
  | register and login | address | 10 | 10/min | let through |
  | queue join | user | 5 | 5/min | 503 |
  | queue status | user | 5 | 1/s | 503 |
  | booking | user | 5 | 1/s | let through (the admission check still guards a rush) |
  | email code request (stage 5b) | user | 3 | 3 per 10 min | let through |
  | waitlist join (stage 7) | user | 5 | 5/min | let through (the join is checked in MongoDB) |

  - The time inside the script comes from Redis, so API processes with drifting clocks agree.
  - `TRUST_PROXY` (empty by default) decides whether `X-Forwarded-For` counts; behind Nginx on the same host it is `loopback`. A test checks that a made-up header gets no fresh allowance when no proxy is trusted.
  - `RATE_LIMITS=off` exists only for scenario A, which measures the claim alone from one address.
- Sold-out shortcut (PERFORMANCE rule 1): a "sold out" answer sets `soldout:{journey}:{class}` for 3 s, and requests in that time get 409 without touching MongoDB. A cancel clears it; a hold freed by the sweeper does not, so then the flag runs out within 3 s. Without Redis the check is skipped.

## 8. Waitlist

- A user can join the waitlist for a class when it is sold out. Unique on (journeyId, class, userId).
- When a seat frees (cancel, or expired hold), run `promoteNext` before the seat is ever shown as free:
  1. Atomically take the oldest `waiting` entry (`findOneAndUpdate`, sort by `joinedAt`, set `promoting`).
  2. If there is one: update the seat in place from its current state straight to `held` for that user, with a new booking and hold. The seat never passes through `free` (invariant I7). Notify the user. They have the pay window to pay; if they do not, the hold expires and the next person is promoted.
  3. If there is none: set the seat `free`.
- Cancelling a confirmed booking: cancel the booking, start a Razorpay refund, then promote.
- To test: cancel a seat while many fresh claims are running; the freed seat must go to the waitlist, not to a fresh claim.
- Waitlist cap (stage 7, as planned): at most 25% of a class's seats can be waiting. Keep a `waitlistCount` per journey and class and join with a conditional update (`waitlistCount` below the cap, then increase it), then insert the entry; decrease it when an entry leaves. A plain count-then-insert can overshoot when requests race. The cap only refuses new joins; it never blocks bookings, promotion or the queue.
- As built (stage 7, `api/src/waitlist.ts`; for the owner to confirm where it differs):
  - **The count:** each class on the journey carries `seats` and `waiting`. The cap is `floor(seats × WAITLIST_CAP_PERCENT / 100)` (25 by default; a class with fewer than 4 seats has no waitlist). A join counts itself in with one update, `$inc: { 'classes.$.waiting': 1 }` filtered by `classes: { $elemMatch: { code, waiting: { $lt: cap } } }`. MongoDB applies it to one document atomically, so of 200 joins at once exactly `cap` match. `waiting` goes down when an entry leaves or its promotion is done. It counts entries that are `waiting` or `promoting`.
  - **Join, in order:** already waiting or being promoted: 200 with the entry. A free seat in the class: 409 `seats_available` (booking is the way in). A live booking on the journey: 409 `already_booked` (one per user, I4). Count in, else 409 `waitlist_full` with the cap. Write the entry (reusing a `done` or `left` one, at the back of the line). Then look for free seats again (below). 201 with the entry and place in line.
  - **Difference:** the class count lives in the journey document (`classes.$.waiting`), not in a separate `waitlistCount` collection, so the class's seat total and its count sit together.
  - **In a burst the cap can refuse a moment early, never go over.** A join that counted in and then lost a race on the entry (the same user twice at once) gives its place back after the insert fails; until then the count is one high.
  - **Rush trains:** joining needs a verified email, like the queue (owner's pick d). A promotion does not go through the queue: the seat is already theirs.
  - **Giving up a seat (`giveUpSeat`):** every path comes here: cancelling a held seat, cancelling a paid one, the sweeper. The caller passes the state it saw (its booking, its status); if the seat moved on, nothing changes. (1) Take the longest-waiting entry (`findOneAndUpdate`, sort `joinedAt` then `_id`, set `promoting`). (2) Booking first, as in a claim (section 2), with `fromWaitlist: true`. (3) One seat update from the caller's state straight to `held` for that user, with `holdExpiresAt` = now + `PAY_WINDOW_SECONDS` (5 minutes) by MongoDB's clock. (4) Mark the entry `done` with the booking id: that is the stored notice. If nobody waits, set the seat `free`, then look for a waiting user again.
  - **The race between a join and a release:** a join writes its entry, then looks for free seats; a release frees the seat, then looks for waiting users. Each writes before it looks, so at least one sees the other's write, and the seat cannot be left free behind a waiting user. The sweeper also fills free seats in any class with `waiting > 0`, as a backstop.
  - **Promotion edge cases:** a waiter who got a live booking on the train some other way since joining is marked `left` and the next one is asked. If the seat moved on during the promotion, the booking is cancelled and the entry goes back to `waiting` at its old place. A `promoting` entry older than twice `ORPHAN_AFTER_SECONDS` (a crash mid-way) is settled by the sweeper: done if the user now holds a seat on the journey, otherwise back in line.
  - **Hold for the promoted user:** the pay window (5 minutes), not the 10-minute hold, because they asked to be told; if they do not pay, the sweeper gives the seat to the next user.
  - **Cancelling a paid booking (owner's pick c):** the booking goes `confirmed` to `cancelled` (one request wins), the seat moves on (waiter or free), then the full amount is refunded (`refundOnce`, receipt `refund-<paymentId>`), then the booking is `refunded`. The seat goes before the refund so Razorpay being down cannot keep the seat from the next user. If the refund fails, the answer is 502 `refund_pending`, the booking shows `refundDue`, and cancelling again retries only the refund.
  - **Routes:** `POST /api/journeys/:id/waitlist` `{ class }` (join), `POST /api/journeys/:id/waitlist/leave` `{ class }` (409 `not_waiting` unless waiting; an entry being promoted cannot leave), `GET /api/waitlist` (the user's entries: place in line while waiting, the booking once promoted). The class list (`GET /api/journeys/:id`) shows `seats`, `waiting` and `waitlistCap`.
  - **Notice:** the promoted user is told through Socket.io (section 9). The page also reads `GET /api/waitlist` on every screen change, so a user who was offline sees the offer when they come back.

## 9. Live updates (Socket.io)

- Room per journey: `journey:{id}`. Socket authenticates with the JWT in the handshake.
- On any seat change, queue `{ seatId, status }` and flush to the room every 250 ms as one batch with the journey's `seq` number.
- Client loads the full seat map over HTTP first, then applies batches. If a batch's `seq` skips a number, or the socket reconnects, reload the full map.
- One instance only for now. More than one would need the Socket.io Redis adapter (optional later).
- As built (stage 7, `api/src/live.ts`, `web/src/liveSeats.ts`, `web/src/useLiveSeats.ts`; for the owner to confirm):
  - **Where changes come from: MongoDB change streams** (owner's pick a), not calls from each code path. One stream on `seats` (updates that set `status`, with `fullDocument: 'updateLookup'` to learn the journey) and one on `waitlist` (entries set to `done`). So every path that changes a seat (claim, pay, cancel, promotion, sweeper) is covered without calling the live module, and nothing is sent before it is written. Change streams need a replica set, which every environment here already has.
  - **Batches:** changes are kept per journey as seat id to latest status, and every `LIVE_FLUSH_MS` (250) each journey with changes gets one message `{ journeyId, seq, seats: [{ id, status }] }` in its room. `seq` is the journey's own counter, increased in MongoDB once per batch (`$inc`, returning the new value), so it survives a restart and the seat list can say which batches it already includes. The next flush is scheduled when the last ends, so batches never overtake each other.
  - **Seat list carries seq:** `GET /api/journeys/:id/seats` reads the journey's `seq` first, then the seats, and returns `{ seq, seats }`. A batch with that number or lower is already in the list (or older than it).
  - **Watching:** the socket's handshake carries the JWT (`auth.token`; refused without a valid one). The page emits `watch` with the journey id; the server joins the room and then answers with the journey's current `seq` (or `no_such_journey`). Every batch after that answer reaches the socket. `unwatch` leaves the room. A socket watches one journey at a time.
  - **Client rules:** the page asks for the seat list and buffers batches that arrive meanwhile. After the list loads it applies buffered batches with a higher `seq`, in order. A batch must be exactly one more than the last applied; a gap, a reconnect, a list older than the `watch` answer, or a `resync` from the server reloads the list. At most 3 reloads in a row, then it shows an error with a Refresh link. Seats whose status did not change keep the same object, so React redraws only the coaches that changed.
  - **Promotion notice:** each socket also joins `user:{id}`. When the waitlist stream sees an entry set to `done`, the server emits `promoted` `{ journeyId, class, bookingId }` to that room at once, not in the 250 ms batch.
  - **A batch that cannot be numbered** (the `seq` update fails) is not dropped: its changes go back for the next flush, a newer status for the same seat winning, and the other journeys in that flush still go. Had the `$inc` happened before the error, the next batch skips a number and pages reload.
  - **Stream errors:** the driver resumes on its own after errors it can resume from. On any other error the streams are closed, started again after 1 s, and every page is sent `resync` to reload, since changes in between were missed.
  - **WebSocket only** (`transports: ['websocket']`), no long-polling: one connection, and no sticky sessions needed later. A network that blocks WebSockets gets no live updates (the map still loads and has Refresh).
  - **One process only:** with `API_WORKERS` above 1 the live module does not start and the primary logs a warning.
  - New dependency for the page: `socket.io-client` (owner's OK, 2026-12-08, under the Socket.io decision).

## 10. Auth and security basics

- bcrypt (cost 10) for passwords. JWT (HS256) access token, 1 hour, `sub` is the user id. Secret from the environment.
- zod validates every request body and param. helmet for headers. CORS allow-list of the web origin.
- Webhook route is the only one without JWT; it relies on the signature.
- Log request id, user id, journey id. Never log passwords, tokens or Razorpay secrets. One exception, on purpose: in demo mode the email code is logged (below).
- Verified email (stage 5b, as built, `api/src/otp.ts` and `api/src/routes/auth.ts`). Owner's choice, 2026-12-07: checked once per account, not on every queue join; demo mode only.
  - `POST /api/auth/otp` (logged in): a new 6-digit code from `crypto.randomInt`, replacing any earlier code and its tries, so one code per user. 202 with `{ expiresInSeconds: 600, demo }`. 409 `already_verified` for a verified account. Limited to 3 per 10 minutes per user (section 7), because a real email provider charges per message.
  - Stored on the user as `otp: { hash, expiresAt, tries }`. The hash is HMAC-SHA256 of the user id and code, keyed with `JWT_SECRET`. A plain hash of a 6-digit code is reversed by trying all million codes, so a copy of the database alone would give the codes away. bcrypt is not used: it costs CPU on every try and is no harder to brute-force over a million codes once the attacker has the hash.
  - `POST /api/auth/otp/verify` with `{ code }`: one atomic `findOneAndUpdate` takes a try first, only if fewer than 5 have been used and the code has not expired. Then the hash is compared in constant time. So 20 guesses sent at once still get 5 tries between them.
  - Wrong code: 400 `wrong_code` with `triesLeft`. No code, expired, tries used up or already used: 400 `no_valid_code`. Right code: sets `emailVerifiedAt`, removes the code, and answers a new token.
  - The token carries `emailVerified: true` (login sets it for verified accounts), so the queue checks it without a database read. A token made before verifying keeps saying false until the page swaps in the new one.
  - Queue join without it: 403 `email_not_verified`. Only joining needs it; bookings for journeys without a rush do not.
  - Sending sits behind a small interface (`OtpSender`), like the payment gateway. Only the demo sender exists: it logs the email and code with "verifies nothing", and the answer says `demo: true`. A real provider is a new dependency and needs the owner's OK (CLAUDE.md rule 7).
  - In demo mode this proves nothing about who the user is: nobody shows they can read the inbox, and anyone who can read the server log can verify any account.

## 11. Tests

- Concurrency: fire 200 simultaneous claims at 50 free seats. Exactly 50 succeed, all on different seats, and 150 get 409.
- Same user, 20 simultaneous bookings: exactly one succeeds (invariant I4).
- Expiry: set `holdExpiresAt` into the past directly in the database, then check that a new claim gets the seat and the old booking is marked expired.
- Payment: bad signature rejected; good signature accepted; duplicate webhook confirms once; amount mismatch rejected; payment after hold lost is refunded (use a fake Razorpay client behind an interface in tests).
- Queue: order is first come first served; admission never exceeds N per second; dead clients are skipped.
- Waitlist: invariant I7 test from section 8.
- Use a real MongoDB replica set for these. A mocked database cannot show a race.

## 12. Load tests and the verifier

- k6 with the `constant-arrival-rate` executor, so requests arrive on schedule whatever the server does (the same open-loop idea as the harness).
- Scenario A (stage 3): direct claim, no queue. 200,000 attempts over 60 seconds for 1,000 seats, one attempt per user. Compare with RESULTS-stage2.md.
- Scenario B (stage 8): full flow with queue, rate limits and simulated payment through a fake Razorpay client. Record how many requests reach the claim and at what rate.
- `scripts/verify.ts` reads MongoDB after each run and checks invariants I1 to I4: seats per booking, confirmed or held seats against inventory, users with more than one active booking. It prints a table.
- Report format: same as RESULTS-stage2.md, including what ran, the machine, how many runs, and what it does not show. The k6 and the app share one PC, so latency numbers are not comparable with the harness.
- If k6 ends up in the project, add it back to the Skills section of the resume.

## 13. Delivery

- `api/Dockerfile` and `web/Dockerfile`: multi-stage, run as a non-root user.
- `docker-compose.yml`: api, web (Nginx), MongoDB as a single-node replica set (needed for transactions and for realistic behaviour), Redis. Replica set is initialised by a small init script.
- GitHub Actions `ci.yml`: install, lint, typecheck, test (with MongoDB replica set and Redis services). `deploy.yml`: build images, push, then SSH to EC2 and run `docker compose pull && docker compose up -d`.
- EC2: one small instance, security group open on 80 and 443 only, HTTPS if a domain is available. Check the current AWS free-tier terms before creating it, and stop the instance when not in use.
- Razorpay webhook URL points to the deployed HTTPS address.
- A smoke test script that registers, logs in, books and checks health, run after each deploy.
- As built (stage 9, a demo by the owner's choice on 2026-12-16: no AWS; for the owner to confirm where it differs):
  - **No deployment:** no EC2, no `deploy.yml`, no HTTPS, no webhook at a public address.
  - The whole app is `docker-compose.prod.yml` (`docker-compose.yml` stays the development databases): `mongo` (8.2, not 7.x, because the tests run on 8.2.6), a one-shot `mongo-init` (`deploy/mongo-init.js`, member address `mongo:27017`), `redis` (7.4, no saving to disk), `api`, `web`. Only `web` has a host port (`WEB_PORT`, 80 by default).
  - The API image runs compiled JavaScript (`npm run build -w api`, `node dist/api/src/server.js`) as user `node`; the seed script is compiled with it. The page image is `nginxinc/nginx-unprivileged` with `web/nginx.conf`.
  - Nginx: gzip for JSON, JS and CSS; WebSocket upgrade on `/socket.io/`; overwrites `X-Forwarded-For` (the API trusts one hop, `TRUST_PROXY=1`); looks the API up through Docker's DNS every 10 s.
  - CI has two jobs: `checks` (as planned, Redis as a service container, MongoDB from mongodb-memory-server) and `containers` (builds the images, starts the compose file, seeds, runs `scripts/smoke.ts` through Nginx). The smoke test also opens a live socket and cancels its booking.
