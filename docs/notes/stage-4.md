# Stage 4 notes: payment with Razorpay (test mode)

For interview prep. Everything here was shown by a test or seen in a run, except where it says otherwise. **The real test-mode payment was skipped** (the owner's call, 2026-11-04): real test orders were created at Razorpay, but no real payment has been confirmed by this code yet.

## What was built, in plain words

A user who holds a seat presses Pay. The API creates a Razorpay order for the booking's price and makes sure the seat stays held for at least 5 more minutes. Razorpay's Checkout takes the payment in the browser. The booking is confirmed only when the API has proof from Razorpay: a signed webhook from Razorpay's servers, or the browser's report checked with Razorpay. If the money arrives after the seat was lost, the API refunds it, once.

Around it: a fake Razorpay for tests, and a dev-only page plus a tunnel for trying a real test-mode payment.

## How it works, one level down

**Starting payment (`POST /api/bookings/:id/pay`).** One `findOneAndUpdate` on the seat: "held by this user, for this booking, hold still live, payment not started". It sets `payStarted: true` and moves the hold's end to the later of its current end and now plus 5 minutes. Because the filter needs `payStarted: false`, this happens once per booking. Then the API creates the Razorpay order (amount from the booking, never from the client; receipt is the booking id) and stores the order id on the booking.
- Pressing again returns the stored order.
- While the first press is still waiting for Razorpay, another press gets 409 `in_progress`.
- If the hold is already gone: 410, and no order is made.
- If Razorpay fails, `payStarted` goes back to false so the user can try again.

**Two ways to hear about a payment.**
- **Webhook** (`POST /api/payments/webhook`): Razorpay signs the raw request body with HMAC-SHA256 and a secret only Razorpay and the API know. The API recomputes it over the exact bytes it received (this route reads the raw body, before any JSON parsing) and compares in constant time. Then it checks the event id: already recorded means answer 200 and do nothing; otherwise confirm, then record the id.
- **Browser callback** (`POST /api/bookings/:id/verify`): Checkout hands the browser an order id, a payment id and a signature, HMAC(`order_id|payment_id`, key secret). The API checks it using **its own stored order id**, not the one the browser sent. A good signature proves the payment belongs to the order, not that money was taken, so the API fetches the payment from Razorpay and confirms only if it is `captured`; otherwise it answers 202 and leaves it to the webhook.

**Confirming, safe to run twice.** Find the booking by order id; check amount and currency. Then the seat: `held` to `confirmed`, as a conditional update. Then the booking: `pending_payment` to `confirmed`, with the payment id. If the seat update matches nothing because the hold was lost, refund and mark the booking `refunded`. If the process dies between the seat write and the booking write, the next delivery finds the seat already confirmed for this booking and finishes the booking write.

**Refunding once.** Razorpay's refund call takes a `receipt`, which Razorpay treats as an idempotency key; the API uses `refund-<paymentId>`. If Razorpay answers "already refunded", the API fetches the payment and accepts it when `amount_refunded` covers the amount.

**The Razorpay client** is plain `fetch`: Basic auth with the key id and secret, a 10-second timeout, and errors turned into a `GatewayError` that never contains the secret. Tests swap it for a fake with the same small interface that follows Razorpay's rules (orders, payments, refunds, "already refunded").

## Why this and not the alternative

- **Webhook as the authority, not the browser.** The browser can be closed mid-payment, and it is under the user's control. The webhook comes from Razorpay's servers, signed. The callback only makes the happy path quicker, and it still asks Razorpay.
- **Raw body for the signature.** Parsing JSON and writing it back can change bytes (spaces, key order, numbers), and the signature would stop matching.
- **Constant-time compare.** An ordinary string compare stops at the first wrong character, which can leak how much of a guessed signature was right.
- **Dedupe by event id and an idempotent confirm, not just one of them.** The event id saves repeated work. The confirm must be safe on its own anyway: the webhook and the callback can race, and the event id is recorded only after confirming. Recording first and then crashing would make Razorpay's retry look like a duplicate, and the booking would never be confirmed.
- **Extend the hold once.** A payer should not lose the seat mid-payment, but pressing Pay again must not keep a seat forever.
- **Plain `fetch`, not the `razorpay` npm package.** Four calls, no new dependency, and tests replace one small interface (the owner's choice).
- **A signed webhook with a wrong amount or an unknown order gets 200 and an error log, not a refund.** Anything other than 2xx makes Razorpay retry for 24 hours and then disable the webhook; such a payment needs a person to look at it (still for the owner to confirm).

## What can go wrong

Tested:
- A payment after the hold ran out: refunded once, also when the event is delivered twice (I6).
- The same event delivered several times, or the webhook and the callback at once: confirmed once.
- A crash between the seat and booking writes: repaired by the next delivery.
- A wrong amount: not confirmed.
- A forged webhook or callback signature: refused.

Seen in the real runs, not fixed:
- **Razorpay slow.** One order took over 10 seconds; the client's timeout fired and the API answered **500** instead of a clear 502 or 503. The next press made a new order.
- **A second order for one booking.** A timed-out order request may still have created an order at Razorpay. No money moves unless someone pays it, and the page only offers the stored one.

Not built:
- If both the webhook and the callback fail (webhook down for over 24 hours and the user closed the tab), a captured payment stays unconfirmed. It needs a reconciliation job that asks Razorpay about pending orders.

Found and fixed:
- The pay window used to set the hold to now plus 5 minutes, which cut a 10-minute hold short when the user paid early. Now it takes the later end (test first).
- The downloaded key file sat in `api/keys/`, not git-ignored. Now `keys/` is ignored and the keys live only in `.env`.

## Five likely interview questions

1. **How do you know a webhook really came from Razorpay?** I recompute HMAC-SHA256 of the raw body with the shared webhook secret and compare it to the header in constant time. Anything else gets 400 and changes nothing.
2. **What if the webhook arrives twice, or together with the browser's callback?** Event ids are stored under a unique index, and confirming is a pair of conditional updates (seat `held` to `confirmed`, booking `pending_payment` to `confirmed`), so a second run changes nothing. A test delivers one event 4 times, 3 of them at once, and it confirms once.
3. **The user paid, but their hold had already expired. Then what?** The seat update matches nothing, so the API refunds through Razorpay with receipt `refund-<paymentId>`, which cannot refund twice, and marks the booking refunded.
4. **Why not confirm from the browser's success callback?** The user controls the browser and it may never call back. Even a valid signature only proves the payment belongs to the order, not that money was captured. So I check the signature against my stored order id and fetch the payment's status from Razorpay.
5. **How did you test payments without real money?** Automated tests use a fake gateway that follows Razorpay's rules, and signed test events. For the real API, Razorpay test mode with test keys, a dev page and a Cloudflare tunnel for the webhook. Honestly: real test orders were created, but the real test payment was not completed.

## Manual test: a real test-mode payment

Not completed; these are the steps as far as they were checked (2026-11-03 and 2026-11-04). The keys go only in the root `.env` (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`), never in chat or the repo.

1. In a normal terminal: `npm run db:local`, then `npm run seed`, `npm run api` and `npm run pay-test`. On this PC: `npm.cmd`, because PowerShell blocks `npm.ps1`. Run these in the owner's terminal, since Claude Code's sandbox cannot reach Razorpay or Cloudflare.
2. Tunnel to the webhook-only port: `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:4002`. On this PC add `--edge 198.41.192.7:7844`, because name lookups for Cloudflare's tunnel servers sometimes come back as the dummy 192.0.2.1. A quick tunnel gets a new URL on every start. Check it: a GET gives an empty 404, an unsigned POST to `/api/payments/webhook` gives 400 `bad_signature`.
3. Razorpay Dashboard, test mode: Accounts & Settings, then Webhooks (under "Website and app settings"), then "+ Add New Webhook". URL `https://<tunnel>/api/payments/webhook`, the secret from `.env`, events `payment.captured` and `order.paid`. Razorpay's docs give OTP 754081 for webhook changes in test mode. Automatic capture is Razorpay's default; check it was not set to manual.
4. Open http://127.0.0.1:4001: sign up, book, pay. Use a test card (Visa `4100 2800 0000 1007` from Razorpay's docs, any future expiry, any CVV), then Success on the mock bank page. The UPI test ID failed with "invalid UPI QR".
5. Expect: booking `confirmed` with the payment id, seat `confirmed`, one `webhookEvents` row, and the webhook request in the API log answered 200.

What was seen: real test orders for 75,500 paise created with these keys, Checkout opening with them, and the tunnel reaching the webhook from the internet. Steps 3 to 5 were not finished.
