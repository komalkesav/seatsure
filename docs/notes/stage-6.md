# Stage 6 notes: the frontend

For interview prep. What is shown by tests: `web/test/SeatMap.test.tsx`, `web/test/Countdown.test.tsx` and `web/test/book.test.ts` (19 tests, Vitest with Testing Library and jsdom). What is shown by a run: the browser checks below (2026-12-08) and `results/stage6/page-readiness.md`. **Not shown: a payment completed from the browser.** The owner booked a seat and opened Razorpay Checkout, but did not finish a payment ("leave it for later"), so stage 6's done-when line is not met yet.

## What was built, in plain words

A website for the booking app, in `web/`: React, Vite and TypeScript, plain CSS, no UI library and no router package.

- **Log in or create an account.**
- **Verify your email** with a 6-digit code before you can join a waiting queue. In demo mode no email is sent: the code is printed in the API's log, and the page says so. It verifies nothing.
- **Trains:** the list of journeys, with a "Rush" badge on those that use a waiting queue (and the opening time, if there is one).
- **A train's page:** the fare, and a seat map of every coach (green free, striped amber held, grey crossed-out booked) with counts. You don't pick a seat: you get the next free one in the class.
  - A train without a rush has a **Book a seat** button.
  - A rush train has **Join the queue**. Before a timed opening it shows "Bookings open in m:ss" and explains the raffle. After that it shows your place ("You are number 4 in the queue"). When you are let in, the page books the class you chose straight away.
- **Your booking:** seat, fare, status and a countdown ("Pay within 9:58"). **Pay** opens Razorpay Checkout in test mode; **Cancel booking** gives the seat back. After a verified payment the page says "Booked".
- **My bookings:** every booking with its status, and Pay or Cancel where that still makes sense.

## How it works, one level down

### Talking to the API (`web/src/api.ts`)

- Every request goes through one `api()` function. It adds `Authorization: Bearer <token>`, and turns an error answer into an `ApiError` with the HTTP status, the API's `error` code (`sold_out`, `claim_busy`, ...), the body and `Retry-After`. Screens switch on the code, and `messageFor()` turns codes into plain sentences.
- A 401 logs the user out (the token ran out after an hour, or is bad).
- In development Vite passes `/api` through to the API, and in production Nginx will (stage 9). The page and the API share one origin, so the API needs no CORS rules.
- **Clock difference:** a hold ends at the server's time, and a phone's clock can be minutes off. Each answer's `Date` header gives the server's time. When it differs from the browser's by 2 s or more, the countdowns shift by the difference. Under 2 s it is ignored, because the header only has whole seconds.

### Booking (`web/src/book.ts`)

- One press of Book makes one idempotency key (16 random bytes as hex) and sends it again on every retry. The API answers a repeat with the booking it already made, so a retry can never make a second booking.
- It retries after: no answer at all (the request may still have reached the server), 429 (the claim limit's `claim_busy`, or the rate limit), and 409 `in_progress` (the first copy is still claiming). It waits `Retry-After` seconds (1 if none) plus up to half a second at random, so thousands of pages told "1 second" don't all come back in the same instant. It stops after 20 tries.
- Anything else, like `sold_out`, `already_booked` or `not_admitted`, is an answer, not a hiccup: it is shown, and nothing is retried.
- The key comes from `crypto.getRandomValues`, not `crypto.randomUUID`, because `randomUUID` only exists on HTTPS pages (and localhost), and the EC2 copy may start on plain HTTP.

### Queue screen (`web/src/components/QueuePanel.tsx`)

- `POST` joins. Joining again only answers your place, so a reload or a second press is harmless. Then `GET` checks in every 3 to 5 s, at a random point in that range, so open pages don't all ask in the same instant (PERFORMANCE rule 4).
- Every check-in also refreshes the 30 s heartbeat. A page that stops checking in loses its place. If the API answers `not_in_queue`, the page says so and joins again at the back.
- `admitted`: the loop stops and the page books at once. The admission lasts 2 minutes. If it ran out anyway (403 `not_admitted`), the page goes back into the queue.
- 403 `email_not_verified` goes to the email screen. 503 or 429 waits (`Retry-After` if given) and tries again. Any other error stops with a message.
- The pre-queue countdown is set from `opensInSeconds` and moved only when an answer differs by 2 s or more, so it doesn't jump a second on each check-in.

### Countdown (`web/src/components/Countdown.tsx`)

- It shows `until − now`, working out "now" from the clock four times a second. It doesn't count ticks, so a late or slowed timer (a background tab) never makes it drift.
- `onExpire` runs once per end time. When Pay extends the hold, `until` changes and the old end no longer counts (tested).

### Seat map (`web/src/components/SeatMap.tsx`)

- It groups the seats by coach, and sorts coaches with a numeric collator, because the API sorts names as text (S1, S10, S2). It then sorts seats by number and counts free, held and booked.
- Each seat has a label like "S1 seat 3, booked", so the map does not depend on colour. Held seats are also striped and booked ones crossed out.
- It is drawn once from `GET /api/journeys/:id/seats`, plus a Refresh link. Live changes come in stage 7.

### Payment (`web/src/razorpay.ts`, `web/src/pages/BookingPage.tsx`)

- Razorpay's script loads only when the user presses Pay (PERFORMANCE rule 8): most visitors in a rush never get a seat.
- Pay asks the API for an order (`POST /bookings/:id/pay`), which also extends the hold once. The countdown moves to the new end.
- Checkout opens with the API's order id and amount. The page never decides the amount.
- On success Checkout hands back order id, payment id and signature. The page sends them to `POST /bookings/:id/verify`. The API checks the signature with the secret key, asks Razorpay whether the money was captured, and confirms.
  - 200: the page shows "Booked".
  - 202 (not captured yet): it re-reads the booking every 3 s for about a minute, waiting for the webhook to confirm.
  - 409 `hold_lost_refunded`: it says the payment came after the hold ran out and is being refunded.
- If Checkout is closed, the hold stays and the page says you can still pay. A failed card try keeps Checkout open, so the page only notes why it failed.

### Session (`web/src/session.ts`)

The token and email live in `localStorage`, so a reload during a rush doesn't log you out. The page reads the token's claims (expiry, `emailVerified`) only to decide what to show. It doesn't check the signature: the API does that on every request. After verifying the email, the page swaps in the new token that says "verified".

### Router (`web/src/router.ts`)

A hash router in about 40 lines: `#/journeys/:id` and so on. There are six screens. Hash URLs also work from any static file server with no rewrite rules.

## Why this and not the alternative

- **No UI library, no router package.** The brief asks for plain and fast, and each package is one more thing to explain. The whole script is 76 kB gzipped (`results/stage6/page-readiness.md`); how much of it is React was not measured.
- **No seat picking.** The API gives the next free seat in one atomic update (MICRO_DESIGN 1). Letting thousands of people pick "S3 14" would turn most presses into "taken". The map shows how full the train is, which is what people need in a rush.
- **Book automatically when admitted.** The user already chose the class. In a rush, seconds decide who gets a seat, and the admission only lasts 2 minutes.
- **Polling with jitter, not a socket, for the queue.** The queue answer comes from Redis only and costs little. A socket per waiting user is held open for the whole wait. Socket.io comes in stage 7 for seat changes.
- **Idempotency key per press, not per retry.** A new key per retry would make a timed-out request and its retry two different bookings to the API. The unique index would then refuse the second one as "already booked", and the user would see an error for a booking they actually got.
- **`localStorage`, not an httpOnly cookie.** A cookie would keep the token away from page scripts, but it needs cookie auth and CSRF protection on the API, which was built for Bearer tokens (stage 3). The trade-off: any script running on the page can read the token, so the page loads no third-party script except Razorpay's, and only at payment.
- **Vitest, not Jest, for the web** (the owner's choice): it uses Vite's own transform, so the tests compile the code the same way the app does.

## What can go wrong

- **A background tab may lose its place.** Browsers slow timers in hidden tabs. If the page's check-ins come less often than every 30 s, the API gives up the place. Not tested. Keep the tab in front, or move the queue to a socket.
- **The seat list is 88 KB** for 1,000 seats, sent uncompressed by the API. Fine on a laptop; on a slow phone in a rush it is the biggest download after the script. Nginx compression (stage 9) and live deltas (stage 7) help.
- **The 202 path needs the webhook.** If Razorpay hasn't captured the money when `/verify` asks, only the webhook can confirm it. Without a tunnel (development), the page gives up after a minute and says to reload. With automatic capture (Razorpay's default) it should be rare; not seen yet.
- **Paying after the hold ran out.** The countdown ends and Pay is disabled. But a Checkout that was already open can still finish. The API then confirms if nobody took the seat, or refunds (I6), and the page shows which.
- **Two tabs.** Each tab has its own countdown and queue loop. The API keeps it correct (one queue entry, one live booking per user), but both tabs check in.
- **Demo email code.** The owner waited for an email that never comes. The page now says, after sending, where the code is. It still verifies nothing.
- **Development doubles requests.** React's StrictMode runs effects twice in development only, so the API log shows two of each first request. The production build doesn't.

## What was seen in the browser (2026-12-08)

The API (one process), `npm.cmd run db:local` and Memurai on the owner's laptop, the web dev server on 127.0.0.1:5173, and the trains seeded with `npm.cmd run seed`, `-- --rush --opens-in 600` and `-- --rush`.

**Claude, in the built-in browser:**

1. Create an account: the email screen opened, saying that no email is sent and the code is in the log.
2. Send the code. A wrong code gave "Wrong code. 4 tries left.". The code from the API log opened the train list, and the "not verified" note went away.
3. The rush train with a timed opening: Join, then "Bookings open in 8:56" with the raffle text. The API log showed check-ins 4.2 s and 4.9 s apart, and coaches came out in the order S1, S2, ..., S10.
4. The plain train: Book a seat gave "Coach S1, seat 1" and "Pay within 9:59".
5. Pay: the API made a real Razorpay test order (`/pay` 200 in 3.5 s, nearly all of it waiting for Razorpay). Checkout opened in Test Mode with ₹755 and the email filled in, and asked for a mobile number. It was closed without paying: the page said "Payment not finished…" and kept the hold.
6. Cancel booking: status "Cancelled". My bookings showed it.
7. The rush train without a timed opening: Join gave "You are number 1 in the queue". The next admission round let the user in, and the page booked by itself (S1-1, 9:58 to pay). Joining again gave "You already have a booking on this train".
8. Later, at the timed opening, the API logged "pre-queue opened, placed 1", then "admitted 0, skipped 1": the test user had left the page, so its heartbeat had run out and it was skipped.
9. At phone width (375 px) the train page fits with no sideways scrolling.

**The owner, in their own browser:**

1. Created an account and asked for a code. The owner expected an email; Claude pointed to the API log, and the code worked.
2. Booked a seat on the plain train and pressed Pay; the API made the order.
3. Scanned Checkout's UPI QR with a phone; it showed "invalid" (stage 4 saw "invalid UPI QR" too). Then the owner cancelled the booking (in the API log).
4. Asked to try the test card instead, the owner chose to leave the payment for later.

**Still to do for the done-when line.** Book the train without the Rush badge, Pay, choose **Cards** in Checkout, use `4100 2800 0000 1007` (Visa debit, listed on Razorpay's "Test Card Details" page, read 2026-12-08), any future expiry and any CVV, then **Success** on the mock bank page. The page should show "Booked" and "Payment verified". Checkout asks for a mobile number, and the docs don't say which one to use in test mode.

## Five likely interview questions

1. **Why can't the user pick a seat?** The server gives each booking the next free seat in one atomic update. If everyone picked "S3 14", most presses would fail as "taken". The map shows availability. The atomic update keeps each seat to one booking.
2. **What stops a double booking when the user's network drops and the page retries?** The idempotency key. One press makes one key and every retry sends it. The API stores the key with the booking (unique on user and key) and answers a repeat with the first booking. Separately, a unique index allows one live booking per user per journey.
3. **How does the waiting screen avoid hammering the server?** It checks in every 3 to 5 s with random jitter, and the answer comes from Redis only. 429 and 503 answers wait for `Retry-After`. The seat map loads once instead of being polled.
4. **How do you know the payment is real, given the browser says "paid"?** The browser's word counts for nothing. It sends Razorpay's signature to the API, which recomputes the HMAC with the secret key, then asks Razorpay whether the money was captured for that order. The signed webhook is the authority. Confirming twice is safe.
5. **Your countdown says 2:00, but the server thinks the hold has ended. How?** The phone's clock could be off. The page corrects using the server's `Date` header when they differ by 2 s or more. The countdown is only a display anyway: the API decides with MongoDB's clock (`$$NOW`), so a late payment for a lost seat is refunded.
