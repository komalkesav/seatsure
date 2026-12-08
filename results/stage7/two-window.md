# Stage 7: a booking in one window shown in the other

STAGES.md, stage 7, done-when line 1: "Two browser windows show a booking from one in the other. Record how long it took if a time is quoted, and say how it was measured."

## What ran

- API: one process (`npm.cmd run api`, `API_WORKERS=1`, `LIVE_FLUSH_MS` 250, `PAY_WINDOW_SECONDS` 300, `WAITLIST_CAP_PERCENT` 25). Live updates read MongoDB change streams and send one batch per journey every 250 ms.
- MongoDB: `npm.cmd run db:local` (mongod 8.2.6, one-node replica set). Redis: Memurai 4.1.2.
- Page: the Vite development server (`npm.cmd run web`, Vite 8.4.2) on port 5173, passing `/api` and `/socket.io` (WebSocket) to the API on 127.0.0.1:4000. Not the production build.
- Browser: the Claude desktop app's built-in browser (Chrome/156.0.8078.129). Two tabs, each logged in as a different user, "Alice" on http://127.0.0.1:5173 and "Bob" on http://localhost:5173. Two origins, so each tab keeps its own login. They are tabs of one browser, not two windows; each has its own socket.
- Clocks: every time below is `Date.now()` on the one PC: in the tabs (page JavaScript) and in Node for the script. Same clock, so differences between them are meaningful to within a few ms.
- How the other tab's change was timed: a `MutationObserver` in Bob's tab recorded `Date.now()` when a seat's label (`"S1 seat 1, held"`) changed. That is after React drew the change; it is not when the socket message arrived.

## Machine

The owner's laptop: Intel Core i5-10210U (4 cores, 8 threads), 7.8 GB RAM, Windows 11. Browser, Vite, API, mongod and Memurai on the same machine, over loopback. No other load.

## Run 1: by hand in the page, a 4-seat train (2026-12-08)

Train seeded with `npm.cmd run seed -- --coaches 1 --per-coach 4`, so the waitlist cap is 1 (25% of 4). One sample of each step.

| Step | What was seen | Times (ms) |
|---|---|---|
| Alice presses Book | `POST /api/bookings` answered 201 in Alice's tab. Bob's map: "S1 seat 1, held" | Request 67. Bob's map changed 112 after Alice's request was sent, 45 after it was answered |
| A script books seats 2 to 4 (three users, through the API) | Bob's map: seats 2 and 3 changed in one draw, seat 4 in the next one, 269 ms later | Shows batching: two changes in one batch |
| Bob opens the sold-out class | "Sold out", the waitlist panel with "0 waiting when this page loaded, at most 1"; Join made him "number 1" | |
| Alice cancels her held seat | Answered 200 in Alice's tab. Bob's page showed the banner "A seat from the waitlist is held for you: coach S1, seat 1. Pay within 4:54. Pay now". Seat 1 on Bob's map stayed "held" the whole time: it went from Alice's hold to Bob's without being free (I7) | Request 58. Bob's banner appeared 51 after Alice's request was sent, before her answer arrived. The promotion notice is sent as soon as the change stream reports it, not in the 250 ms batch |
| Bob reloads on the Trains page | The banner is still there (read from `GET /api/waitlist`, the stored notice) | |
| Bob opens the booking | "Seat held, waiting for payment (a seat from the waitlist)", "Pay within 4:40"; the banner is hidden on that page | |
| Bob does not pay | The API log showed a sweep line `released: 1, promoted: 0` 304.9 s after Alice's cancel: Bob's 5-minute hold ran out, nobody else waited, so the seat was freed. Seen in the Terminal panel only; the log was not saved to a file | The sweeper runs every 5 s |

Whether the browser pane was on screen during run 1 was not recorded.

## Run 2: a script books, Bob's tab watches, a 1,000-seat train (2026-12-08)

Train seeded with `npm.cmd run seed` (10 coaches of 100). Bob's tab open on its seat map ("Live" shown). The script `results/stage7/book-one-a-second.mjs` registered 20 users, then booked one seat per user, one request a second, and printed when each request was sent and answered. Raw numbers: `results/stage7/two-window-api-run.json`.

Only the first 10 bookings count: the register rate limit (10 per address, MICRO_DESIGN section 7) refused users 11 to 20, so their bookings had no token and got 401. They changed no seat.

Bob's tab reported `document.visibilityState` "visible" before and after the run; the pane was brought to the front just before it.

| Seat | Request, sent to answered (ms) | API's own time, from its log (ms) | Bob's map changed, after the request was sent (ms) | after it was answered (ms) |
|---|---|---|---|---|
| S1 seat 1 | 39 | 22 | 202 | 163 |
| S1 seat 2 | 29 | 18 | 172 | 143 |
| S1 seat 3 | 33 | 16 | 183 | 150 |
| S1 seat 4 | 45 | 28 | 167 | 122 |
| S1 seat 5 | 17 | 15 | 134 | 117 |
| S1 seat 6 | 36 | 19 | 167 | 131 |
| S1 seat 7 | 47 | 30 | 152 | 105 |
| S1 seat 8 | 46 | 28 | 135 | 89 |
| S1 seat 9 | 43 | 26 | 135 | 92 |
| S1 seat 10 | 53 | 35 | 106 | 53 |

Over the 10: Bob's map changed 106 to 202 ms after the request was sent (median 159.5), 53 to 163 ms after the answer (median 119.5).

The batch timer (250 ms) is the largest designed wait: a change waits for the next flush, anywhere from 0 to 250 ms. These runs did not split the time into its parts (change stream, the `seq` update, the socket, React drawing the map).

## What this does not show

- A real network. Both tabs and the API share one machine and loopback; a phone on mobile data would add its round trip to every message.
- A rush. The API was idle apart from these requests. Under load, change-stream delivery, the `seq` update per batch and the socket sends compete with the claims. Stage 8 measures that.
- Many watchers. One page watched the train. The cost of sending a batch to thousands of open seat maps was not measured.
- The production build or Nginx. These used the Vite development server.
- Two machines, or two browsers. One browser, two tabs.
- Statistics. Run 1 is one sample of each step; run 2 is 10 samples, all on one train, one second apart.
- Reconnect and gap handling in a real browser. The reload on a `seq` gap or a reconnect is covered by unit tests (`web/test/liveSeats.test.ts`) and the API side by `api/test/live.test.ts`, not by this run.
- Cancelling a paid booking. Alice's seat was held, not paid, because no browser payment was made (stage 6). The paid cancel with refund is tested only with the fake gateway (`api/test/waitlist.test.ts`).
