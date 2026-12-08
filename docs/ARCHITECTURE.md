# Architecture

## Components

| Part | Job |
|---|---|
| web (React) | Search, seat map, waiting screen, payment, bookings |
| api (Express) | All rules: auth, queue, booking, payment, waitlist. One process by default; `API_WORKERS` above 1 runs a primary (sweeper only) and that many HTTP workers (`node:cluster`) |
| MongoDB | The only owner of seat and booking state |
| Redis | Waiting queue, admission tokens, rate limit counters |
| Razorpay (test mode) | Takes payment, tells the API by signed webhook |
| Socket.io (in api) | Pushes seat changes to open seat maps, read from MongoDB change streams, one batch per journey every 250 ms; tells a user when the waitlist gives them a seat. Runs only with `API_WORKERS=1` |
| Sweeper (in api) | Every few seconds gives run-out holds to the waitlist or frees them, closes dead bookings, settles promotions a crash left half done, and fills free seats where someone waits. Exactly one runs: in the single process, or in the primary |
| Nginx | Serves the web build and forwards `/api` and `/socket.io` to the API |

## Data model (MongoDB)

- `users`: email (unique), passwordHash, createdAt, emailVerifiedAt (once the email code was confirmed), otp (the current code's keyed hash, expiry and tries; removed once used).
- `journeys`: trainNumber, trainName, from, to, departure, classes (code, name, price in paise, `seats` in the class, `waiting`: users on its waitlist, kept by conditional updates against the cap), `rush` flag (queue on or off), optional `opensAt` (a timed opening for a rush journey), `seq`: number of the last live batch sent for the journey (one more per batch).
- `seats`: journeyId, class, coach, number, `status` (`free`, `held`, `confirmed`), heldBy, bookingId, holdExpiresAt, payStarted.
  - Unique index on (journeyId, coach, number).
  - Index on (journeyId, class, status, coach, number) for the claim's first step (the sort fields are in the index, so the first free seat in order is its first entry).
  - Index on (status, holdExpiresAt) for the claim's second step and the sweeper.
  - Index on bookingId, to find a booking's seat (cancel, sweeper, my bookings).
- `bookings`: userId, journeyId, seatId, `status` (`pending_payment`, `confirmed`, `expired`, `cancelled`, `refunded`), `active` (true while pending_payment or confirmed), razorpayOrderId, razorpayPaymentId, amount, idempotencyKey, createdAt.
  - Unique partial index on (userId, journeyId) where `active` is true. This is what stops one user taking several seats.
  - Unique index on (userId, idempotencyKey).
  - Unique sparse index on razorpayPaymentId.
  - Unique sparse index on razorpayOrderId (the webhook finds the booking by its order).
  - Index on createdAt where status is `pending_payment`, for the sweeper's look for dead bookings.
  - Also stores `class`. `seatId` is null until the claim succeeds. `fromWaitlist` is true on a booking a promotion made.
  - A `cancelled` booking that still has `razorpayPaymentId` was paid and is waiting for its refund; once the refund is made it is `refunded`.
- `waitlist`: journeyId, class, userId, joinedAt, `status` (`waiting`, `promoting`, `done`, `left`), promotingAt (while a promotion is under way), bookingId and promotedAt (once done: the booking it made, which is also the stored notice).
  - Unique on (journeyId, class, userId): one entry per user and class, reused if they join again.
  - Index on (journeyId, class, status, joinedAt, _id): the longest-waiting user first, and a user's place in line.
  - Index on userId (my waitlist), and on (status, promotingAt) where status is `promoting` (the sweeper's look for stale promotions).
- `webhookEvents`: eventId (unique), type, receivedAt. Used to ignore repeated deliveries.

## Keys in Redis

All start with `REDIS_PREFIX` (`seatsure:` by default). Redis never decides who owns a seat.

- `queues`: set of journeys whose queue is not empty (what the admission worker visits).
- `queue:{journey}`: sorted set, user id by arrival number; `queue:{journey}:seq` hands out the numbers.
- `queue:{journey}:alive:{user}`: heartbeat, 30 s.
- `admit:{journey}:{user}`: admission, 120 s.
- `rl:{rule}:{address or user}`: token bucket (tokens, last refill).
- `soldout:{journey}:{class}`: sold-out shortcut, 3 s.
- `claims:{journey}:{second}`: claim limit, bookings let through to the claim in that second of Redis's clock, 2 s.
- `prequeue:{journey}`: set of users who joined before `opensAt`; deleted when their shuffled places are written.
- `prequeues`: set of journeys with a pre-queue still to open (what the opener visits).

## Seat states

```
free --claim--> held --payment verified--> confirmed
held --cancel--> (waitlist not empty ? held for next waiting user : free)
held (expired) --sweeper--> (waitlist not empty ? held for next waiting user : free)
confirmed --cancel--> (waitlist not empty ? held for next waiting user : free), then the payment is refunded
```

A failed payment changes nothing by itself: the hold runs out. A fresh claim takes a run-out hold only while nobody waits for the class; otherwise the sweeper gives it to the waitlist.

A seat must never appear as `free` while its class has someone waiting (invariant I7 below). Cancelling a held or a paid seat, and a hold running out, all go through one function (`giveUpSeat` in `api/src/waitlist.ts`). A paid cancel also refunds the payment, after the seat has moved on.

## Main flow (rush)

1. User logs in and opens the journey. If `rush` is on, they join the queue and get a position (only with a verified email). If the journey has a timed opening and it has not come yet, they wait in a pre-queue; at opening everyone in it gets a place in a random order, ahead of anyone who comes later.
2. The admission worker lets a fixed number of users per second through by giving each an admission token.
3. User with a token calls `POST /bookings`. The API creates the booking row first, then claims a seat atomically. No seat left: booking is cancelled, 409 returned.
4. User calls `POST /bookings/:id/pay`. The API creates a Razorpay order and extends the hold once.
5. User pays in Razorpay Checkout. The API confirms from the webhook (and from the client callback, whichever comes first). Confirming is safe to run twice.
6. The seat map updates for everyone through Socket.io: each seat change is read from MongoDB's change stream and sent in the next batch for the journey.

## Waitlist flow

1. A class is sold out. The user joins its waitlist (rush journey: only with a verified email). The join counts in with one conditional update against the cap, then writes the entry.
2. A seat in that class is given up (cancel, or a hold running out). It goes straight to the user who has waited longest: a new booking, the seat held for them for the pay window (5 minutes). It is never `free` in between.
3. The user is told through Socket.io (their own room), and the notice is stored, so a page loaded later shows it too. They pay as usual; if they do not, the hold runs out and the next user gets the seat.

## Invariants (tests must check these; the load test verifier checks them again)

- I1: a seat belongs to at most one booking.
- I2: a confirmed booking has exactly one confirmed seat, and that seat points back to it.
- I3: confirmed seats never exceed seats in the journey.
- I4: a user has at most one active booking per journey.
- I5: a booking becomes confirmed only after a verified payment for the right amount.
- I6: a captured payment whose booking lost its seat is refunded.
- I7: a seat never shows as free while the waitlist for its class is non-empty.

## Failure cases to handle on purpose

- Two requests claim at once: the atomic update lets one win; the other moves to the next seat or gets 409.
- User pays after the hold ran out: payment is refunded (I6).
- Razorpay sends the same webhook twice, or in a different order: ignored by event id and by idempotent confirm.
- Client closes the browser mid-queue: queue entry stops counting after its heartbeat expires.
- API restarts with holds in flight: nothing is lost, holds live in MongoDB; the sweeper picks up where it left off.
- Redis is down: queue and rate limits fail closed during a rush (reject with 503), booking by direct claim stays correct because MongoDB alone guarantees it.
