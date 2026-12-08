# Stage 7 notes: live updates and the waitlist

For interview prep. Everything here is shown by the tests in `api/test/waitlist.test.ts`, `api/test/live.test.ts` and `web/test/liveSeats.test.ts`, and by the two-tab browser check in `results/stage7/two-window.md`. The refund for a paid cancel was tested with a fake payment gateway only, not in Razorpay test mode.

## What was built, in plain words

**Live seat map.** When anyone books, pays for, cancels or loses a seat, every open seat map for that train changes within a fraction of a second, without reloading. In the browser check, on one laptop, the other tab showed a booking 106 to 202 ms after it was sent (10 samples).

**Waitlist.** When a class is sold out, you can join its waitlist. When a seat in that class is given up (someone cancels, or a hold runs out unpaid), it goes straight to the person who has waited longest. They get a booking with the seat held for 5 minutes and a notice on screen: "A seat from the waitlist is held for you … Pay within 4:54". If they don't pay, the next person gets it. The seat never shows as free in between, so nobody can grab it with a fresh booking.

**Waitlist cap.** At most 25% of a class's seats can have someone waiting (a 1,000-seat class: 250). After that, joining says "The waitlist for this class is full: at most 250 people can wait" (for that class). The cap only refuses joins. Booking, promotion and the queue go on as before.

**Cancel a paid booking.** The seat goes to the next waiting person (or back on sale), and the money is refunded in full. If Razorpay is down, the seat still moves on. The booking then says "refund due", and pressing cancel again retries the refund.

## How it works, one level down

### The waitlist count and the cap (`api/src/waitlist.ts`)

- Each class on the journey stores `seats` and `waiting`. The cap is `floor(seats × 25 / 100)`.
- Joining counts in with **one** update:

  ```
  journeys.updateOne(
    { _id, classes: { $elemMatch: { code, waiting: { $lt: cap } } } },
    { $inc: { 'classes.$.waiting': 1 } })
  ```

  MongoDB applies an update to one document atomically. When 200 joins race for a cap of 10, the filter is checked and the count raised in one step for each, so exactly 10 match. The 11th finds `waiting: 10` and gets "full".
- Only after counting in is the entry written. If writing it fails (the same user joined twice at once), the count goes back down.
- `waiting` goes down when an entry leaves or its promotion is done.

### Giving up a seat (`giveUpSeat`)

Cancelling a held seat, cancelling a paid one, and the sweeper finding a run-out hold all call one function. The caller passes the state it saw, for example "this seat, held by booking X". Then:

1. Take the longest-waiting entry with one `findOneAndUpdate` (sort by `joinedAt`, set `promoting`). Two promotions at once can never take the same person.
2. Write their booking first, as a normal claim does (one live booking per user per journey, enforced by a unique index).
3. One seat update: filter "this seat, still in the state the caller saw"; set `held`, held by the waiter, for their booking, ending now + 5 minutes by MongoDB's clock. The seat goes from its old state to `held` in one write and is never `free`.
4. Mark the entry `done` with the booking id. That is also the stored notice.

If nobody waits, the seat is set `free`, and then the waitlist is checked once more (see the race below).

### The race between a join and a release

Bob joins at the moment Alice's seat is freed. Bob's join looked for free seats first ("none, you may join"), and the release looked for waiters first ("nobody, set it free"). Both could miss each other, leaving a free seat while Bob waits, which breaks I7.

The fix is to **write first, then look, on both sides:**
- The join writes Bob's entry, then looks for free seats.
- The release sets the seat free, then looks for waiters.

At least one of the two looks comes after the other side's write, so at least one sees it and hands the seat to Bob. A test races a join against a cancel and checks that no seat is left free while someone waits. The sweeper also fills free seats in any class with `waiting > 0`, as a backstop.

### No takeover of run-out holds while anyone waits

Since stage 3 a fresh claim has two steps: a free seat, then a hold that has run out. Step two would let a fresh booker take a seat that should go to the waitlist. So while a class has `waiting > 0`, the claim does only step one. The sweeper (every 5 s) gives run-out holds to the waitlist.

### Cancelling a paid booking

1. Booking `confirmed` to `cancelled` (one update, so only one of two presses wins).
2. The seat moves on with `giveUpSeat`.
3. Refund the full amount with `refundOnce`, whose receipt is `refund-<paymentId>`, so Razorpay makes it at most once.
4. Booking `refunded`.

The seat goes before the refund, so Razorpay being slow or down cannot keep the seat from the next person. If step 3 fails, the booking stays `cancelled` with its payment id. The page shows "refund due", and cancelling again does steps 2 to 4; step 2 then finds nothing to move.

### Live updates (`api/src/live.ts`)

- **Where changes come from:** a MongoDB change stream on `seats`. That is MongoDB's own feed of committed writes. Every change of `status` arrives here, whichever code made it, and only after it is written.
- **Batches:** changes are collected per journey as "seat → latest status". Every 250 ms, each journey with changes gets one message: `{ journeyId, seq, seats: [{ id, status }] }`. `seq` is a counter on the journey, raised by one in MongoDB for each batch.
- **Who gets it:** a Socket.io room per journey. The socket logs in with the JWT in its handshake. The page sends `watch` with the journey id, and the server answers with the journey's current `seq`.
- **The page (`web/src/liveSeats.ts`):**
  1. Load the seat list over HTTP. It returns `{ seq, seats }`, and `seq` says which batches it already includes.
  2. Batches that arrive while loading are buffered. Afterwards, apply those with a higher `seq`, in order.
  3. Each batch must be exactly one more than the last. A gap, a reconnect, a list older than the `watch` answer, or a `resync` from the server means "reload the list" (at most 3 times in a row).
- **Only changed seats redraw:** seats whose status didn't change keep the same object, and each coach is memoised. A batch with one seat redraws one coach, not 1,000 seats.
- **Promotion notice:** a second change stream on `waitlist` sees an entry become `done` and sends `promoted` to that user's own room (`user:{id}`) at once, not in the 250 ms batch. The page also asks `GET /api/waitlist` on every screen change, so a user who was offline sees the offer later.

## Why this and not the alternative

- **Change streams, not "emit after each write" in every code path.** There are five places that change a seat: claim, pay, cancel, promotion, sweeper. Calling the live module from each is easy to forget in a sixth, and a process could emit a change and then crash before the write. The change stream sees exactly what was committed. Cost: one stream per process, and a `updateLookup` read per change to learn the journey. Not measured under load yet (stage 8).
- **Batches every 250 ms, not one message per change.** During a rush, 250 claims a second on one train would be 250 messages a second to every open map. One batch per 250 ms is at most 4 messages a second whatever the rate, and each seat appears once with its latest status. The price is up to 250 ms more delay.
- **`seq` in MongoDB, not in memory.** It survives a restart. More importantly, the seat list can return it, so the page knows exactly which batches the list already contains. A counter in memory would restart at 0 and the page couldn't tell.
- **Seat goes straight to the waiter, not "free, then notify".** If the seat were set free and the waiter told "go book it", the fastest fresh booker would take it first. In one write from the old state to `held` for the waiter, there is no moment when anyone else can claim it.
- **Conditional `$inc`, not "count, then insert".** Two hundred requests that each count "9 waiting" would all insert. The conditional update makes the check and the increment one atomic step.
- **The count on the journey, not counting entries.** Counting documents on every join is a read that grows with the list, and it's still racy. One small number on a document the join already reads is cheaper and atomic.
- **Pay window (5 minutes) for a promoted user, not the 10-minute hold.** The seat was already sold out and others wait behind them; they asked to be told. A shorter window keeps the line moving.
- **Seat first, then the refund.** If the refund ran first and Razorpay hung, the seat would sit with a cancelled booking. Moving the seat first and keeping the refund "owed" (and retryable) means an outside service can't block the seat.
- **WebSocket only.** Long-polling as a fallback needs sticky sessions once there is more than one server. Most networks allow WebSockets; on one that doesn't, the map still loads and has Refresh.

## What can go wrong

- **More than one API process:** each would send its own batches with clashing `seq`. So live updates run only with `API_WORKERS=1`. More needs the Socket.io Redis adapter and one batch sender.
- **A failed flush (found and fixed in this stage):** if the `seq` update for a batch fails, its changes must not be dropped, because `seq` didn't move and no page would see a gap. They go back into the pending changes for the next flush (a newer status for the same seat wins), and the other journeys in that flush still go. If the update did happen before the error, the next batch skips a number and pages reload, which is also correct. A test makes one `seq` update fail and checks both journeys still get batch 1.
- **A change stream error the driver can't resume from:** the streams restart after 1 s and every page gets `resync` to reload. Built, not tested.
- **A crash mid paid-cancel:** the booking is cancelled but the seat is not moved yet. The user's next cancel finishes it; the sweeper doesn't look for this case.
- **The socket outlives the token:** the JWT is checked only when the socket connects. An expired user still gets seat batches until they disconnect. They can't do anything with them.
- **No rate limit on sockets:** a script could open many sockets or send many `watch` messages.
- **Small classes:** 25% of fewer than 4 seats rounds down to 0, so such a class has no waitlist.
- **The waitlist place isn't live:** the page shows "number 3" when it loads; Refresh updates it.
- **Cost under a rush:** change streams, one `$inc` per batch and the socket sends compete with the claims. Not measured until stage 8.

## Five likely interview questions

1. **How do you make sure a cancelled seat goes to the waitlist and not to someone booking at that moment?** The seat never becomes free. One update takes it from "held by Alice" straight to "held for Bob", filtered on Alice's state, so a claim looking for `free` seats can't match it. A test cancels while 100 fresh claims run, records every status written with a change stream, and finds no `free`.
2. **200 people join a waitlist with 10 places at the same instant. How many get in?** Exactly 10. Each join does one conditional `$inc` on the class's count, filtered on "count below 10". MongoDB checks and increments atomically per document, so the 11th sees 10 and is refused. Count-then-insert would let all 200 read "9" and get in. The test does exactly this.
3. **How does the browser know it missed an update?** Each batch carries `seq`, one more than the last for that train. The seat list returns the `seq` it includes, and `watch` answers with the current one. If the next batch isn't exactly last + 1, or the socket reconnects, the page reloads the list. It can be late, but it can't silently be wrong.
4. **Why not send each seat change the moment it happens?** In a rush that's hundreds of messages a second to every open page. Batching every 250 ms caps it at 4 a second per train, and a seat that changed twice is sent once. In the browser check the other tab saw a booking 106 to 202 ms after it was sent, on one laptop; that's not a claim about a real network.
5. **A user cancels a paid booking and Razorpay is down. What happens?** The booking is cancelled and the seat goes to the next person anyway. The refund fails, so the API answers 502 `refund_pending` and the booking shows "refund due". Pressing cancel again retries only the refund. The refund's receipt is `refund-<paymentId>`, which Razorpay uses as an idempotency key, so two tries can't refund twice.
