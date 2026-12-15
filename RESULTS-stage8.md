# SeatSure stage 8: full-stack load test

Runs on 2026-12-09 and 2026-12-15, on the owner's laptop. Every stage 8 number comes from a file under `results/stage8/`, named next to each table; the earlier stages' numbers come from their own results files, named in the comparison. Where a number is worked out from others (a sum, a difference, a share, a range over runs), the text says so. `results/stage8/summary.md` and `summary.json` collect the main numbers of every run (written by `loadtest/summarize-stage8.mjs` from the run folders).

## Machine and setup

- **One laptop:** Intel i5-10210U (4 cores, 8 threads), 7.8 GB RAM, Windows 11 Home (`machine.json` in each run folder). Free RAM at the start of a run was between 0.8 and 3.5 GB. The Claude desktop app and Chrome were open during every run; `machine.json` lists the biggest processes at the start.
- **All on that one PC at once:** k6 1.2.3 (the load generator), the API (Node 22, one process, or three workers with `API_WORKERS=3`), MongoDB 8.2.6 as a one-node replica set (`npm run db:local`; Docker is not installed) and Memurai 4.1.2 (Redis for Windows). Everything talks over loopback.
- **Payment:** `PAYMENTS=fake`. An in-memory gateway inside the API stands in for Razorpay. k6 "pays" through `POST /api/fake-gateway/pay`, then sends the `payment.captured` webhook signed with a throwaway secret, as Razorpay would. The API refuses this mode when Razorpay keys are set or with more than one process (tests in `api/test/fake-payments.test.ts`). No Razorpay call was made in any run.
- **Users are synthetic:** k6 signs each user's token (with `emailVerified`) using the run's throwaway JWT secret, and each user sends its own made-up address, which the API trusts only because the run sets `TRUST_PROXY=loopback`. Rate limits stay on.
- **After every run:** `scripts/verify.ts` reads MongoDB and checks the invariants (I1 to I6, now including "every paid booking is confirmed or refunded"). Output in `verify.json`, exit code in `verify-exit-code.txt`.
- **Measured in every run** (`loadtest/run-stage8.ps1`): CPU seconds of the API (all its processes), mongod, Memurai (from `INFO cpu`) and k6; mongod's `serverStatus` before and after (operations, write conflicts, connections); the PC's CPU busy % each second; the API's request log, summarised in `api-log-summary.json` (server time per route, most requests in the API at once); k6's own summary in `k6-summary.json`.

## What ran

| Scenario | What happens | Runs used |
|---|---|---|
| Q (stage 5's scenario, new tokens) | 1,500 users arrive over 10 s for 1,000 seats; admit 50 a second; each joins, checks in every 3 to 5 s, books once when let in | q3, q4 |
| B (new, `loadtest/scenario-b.js`) | 3,000 users arrive over 20 s and wait for a timed opening 40 s after the seed; 1,000 seats; admit 250 a second; hold and pay window 30 s; users pay by the mix below; users told "sold out" join the waitlist and check it every 3 to 5 s | b1, b2, b3 |
| B, live updates off | as B with `LIVE_UPDATES=off` | b-liveoff-1, b-liveoff-2 |
| B with open seat maps | as B, plus 500 or 2,000 Socket.io seat maps watching the train (`loadtest/watchers.mjs`, a separate Node process) | b-w500-1 to 4, b-w2000-1 to 4 |
| B, admit 100 | as B with 100 admissions a second | b-admit100-1, b-admit100-2 |
| B, profiled | as B with a CPU profile of the API for 150 s | b-profile |
| Rush | 200,000 users planned over 60 s (3,333 a second) for 1,000 seats; admit 250 a second; join, check in every 3 to 5 s, book once when let in, give up after 120 s in the queue; no payment, no waitlist | see "The rush" |
| Opener | the opener's Redis work for 10,000, 50,000 and 200,000 users in the pre-queue | `opener-bench/` |

The pay mix is an assumption, not a measurement, as in stage 2. Of the users holding a seat: 70% pay 2 to 8 s after getting it; 20% never pay; 10% press pay in time but the payment completes 5 to 10 s after the pay window ran out (the webhook then finds the hold lost and the payment is refunded). 5% of webhooks are sent twice at once.

Runs not used:
- q1 and q2: k6 started 1,166 and 1,168 of the 1,500 users (335 and 333 dropped), because only 500 VUs were set up in advance. Rerun as q3 and q4 with 1,500, the stage 5 setting.
- r3-w3 and r4-w3 (2026-12-09, three processes, 20 requests in flight per k6 VU): k6 itself crashed with "runtime: program exceeds 10000-thread limit" / "fatal error: thread exhaustion" (`k6-crash.txt` in each folder, an extract of `k6-stderr.full.log`, which is not in git because of its size) and wrote no summary. Just before, k6 logged "Only one usage of each socket address (protocol/network address/port) is normally permitted": Windows had run out of local ports. The folders stay as a record. The three-process runs were repeated with 10 requests in flight per VU (r5-w3, r6-w3).

## Stages 1, 2, 3 and 8 side by side

What each stage's full-size run found. This is not like for like: stages 1 and 2 ran in a 2-CPU sandbox with Redis standing in for MongoDB, a different load generator and one request per user; stage 3 sent booking attempts straight at the claim; stage 8 sends users through the queue. Sources: `harness/RESULTS.md`, `harness/RESULTS-stage2.md`, `RESULTS-stage3.md`, and `results/stage8/<run>/` (`rush-timeline.json`, `verify.json`, `processes.json`).

| | Stage 1, naive | Stage 2, holds | Stage 3 a2 | Stage 3 a5 | Stage 8, 1 process (r7, r8) | Stage 8, 3 processes (r5-w3, r6-w3) |
|---|---|---|---|---|---|---|
| Machine | 2-CPU sandbox | 2-CPU sandbox | this laptop | this laptop | this laptop | this laptop |
| Seats kept in | Redis (stand-in) | Redis (stand-in) | MongoDB | MongoDB | MongoDB | MongoDB |
| In front of the claim | nothing | nothing | nothing | nothing | queue (250 a second), claim limit, sold-out flag, rate limits | same |
| API processes | 1 | 1 | 1 | 3 workers | 1 | 3 workers |
| Planned load | 200,000 booking attempts in 60 s, one per user | same | same | same | 200,000 users in 60 s, each joins the queue, checks in every 3 to 5 s, books once when let in | same |
| What reached the server | all 200,000, on time | all 200,000, on time | 29,686 attempts started, 6,414 of them refused | 34,089 started, 1,066 timed out | first joins of 199,999 and 199,915 users over 317 and 368 s; 46,285 and 35,196 in the first 60 s | 199,904 and 199,953 users over 368 and 338 s; 53,065 and 41,021 in the first 60 s |
| Seats taken at the end | 9,101 confirmations for 1,000 seats | 1,000 confirmed | 1,000 held | 1,000 held | 660 and 29 held: the train did not sell out before users gave up | 1,000 and 1,000 held |
| Seats sold to more than one passenger | 778 | 0 | 0 | 0 | 0 | 0 |
| mongod CPU, s | (Redis) | (Redis) | 84.1 | 155.1 | 28.9 and 26.0 | 37.5 and 38.9 |
| Runs | 1 | 1 | 1 | 1 | 2 (plus r1, r2 and a profiled run, below) | 2 |

What the table shows: double booking (stage 1) stays gone at every stage since the atomic claim (stage 2); in stage 8, every verify check passed after every run. With the queue in front, MongoDB did far less work during a rush: in the three-process runs, mongod used 37.5 and 38.9 s of CPU while about 200,000 users went through the queue, against 155.1 s for 34,089 attempts in stage 3's a5. Neither stage 3 nor stage 8 got 200,000 users or attempts to the server within 60 s on this laptop.

## The rush: 200,000 users planned over 60 s

STAGES.md asks for 200,000 attempts over 60 seconds with the queue and the sold-out flag in front, and for a report of what was reached even if it falls short. Each k6 user joins the queue, checks in every 3 to 5 s, books once when let in, and gives up after 120 s in the queue (counted from its first join, including time spent waiting inside k6). 1,000 seats, 250 admissions a second, no payment, no waitlist, 100 k6 VUs. Files: `results/stage8/<run>/`, with `rush-timeline.json` written from the API's log by `loadtest/rush-timeline.mjs` (when the users' first joins reached the API, when the train sold out, what came after, and k6's failed requests by kind).

| | r1 | r2 | r7 | r8 | r-profile | r5-w3 | r6-w3 |
|---|---|---|---|---|---|---|---|
| API processes / live updates | 1 / on | 1 / on | 1 / on | 1 / on | 1 / on, profiled | 3 / off | 3 / off |
| Requests in flight per k6 VU | 20 | 20 | 10 | 10 | 10 | 10 | 10 |
| Requests k6 sent / per second | 386,922 / 1,000 | 392,721 / 1,076 | 316,643 / 836 | 303,881 / 785 | 324,671 / 854 | 369,567 / 990 | 333,941 / 981 |
| Failed in k6: connection refused / other | 100,408 / 254 | 135,108 / 434 | 10,873 / 0 | 11,708 / 0 | 14,210 / 0 | 0 / 109 | 0 / 199 |
| Wait inside k6 before a request was sent, median / p95, s | 119.4 / 240.0 | 122.5 / 241.3 | 143.6 / 244.9 | 161.2 / 259.2 | 165.2 / 235.6 | 133.0 / 224.2 | 134.6 / 197.4 |
| Users whose first join reached the API | 185,340 | 172,473 | 199,999 | 199,915 | 199,632 | 199,904 | 199,953 |
| of them in the first 60 s | 33,647 | 39,526 | 46,285 | 35,196 | 40,399 | 53,065 | 41,021 |
| Half / all of them had arrived by, s | 163.9 / 382.0 | 176.3 / 364.6 | 158.1 / 316.6 | 163.5 / 367.8 | 150.6 / 304.5 | 118.3 / 368.3 | 145.1 / 337.5 |
| Requests the API answered | 286,307 | 257,213 | 305,770 | 292,173 | 310,461 | 369,458 | 333,856 |
| Queue join / check in the API, median, ms | 1,337 / 1,051 | 1,339 / 1,060 | 727 / 756 | 837 / 745 | 779 / 721 | 338 / 329 | 365 / 330 |
| Answered 503: Redis did not answer within 1 s | 11,160 | 17,425 | 162 | 349 | 398 | 0 | 0 |
| Admission rounds / admitted / skipped as gone | 152 / 31,895 / 158,308 | 143 / 28,202 / 145,846 | 190 / 40,738 / 168,227 | 183 / 37,260 / 165,309 | 192 / 44,178 / 161,416 | 361 / 86,923 / 132,641 | 327 / 78,021 / 130,972 |
| Admission rounds that failed | 21 | 28 | 2 | 0 | 2 | 0 | 0 |
| Users who joined again after losing their place | 2,645 | 5,338 | 9,345 | 2,307 | 5,725 | 19,664 | 8,940 |
| Users who gave up after 120 s | 180,574 | 167,995 | 193,785 | 193,897 | 193,258 | 184,261 | 185,740 |
| Bookings answered 201 / 409 sold out / 403 not admitted | 190 / 0 / 4,451 | 485 / 0 / 3,842 | 660 / 0 / 5,552 | 29 / 0 / 5,988 | 265 / 0 / 6,105 | 1,000 / 5,748 / 8,895 | 1,000 / 3,802 / 9,398 |
| Booking 201 in the API, median / p95, ms | 5,486 / 20,576 | 6,300 / 24,658 | 7,228 / 14,271 | 6,382 / 8,704 | 5,069 / 7,151 | 1,334 / 2,752 | 1,771 / 2,896 |
| Verify: seats held at the end / every check | 191 / pass | 590 / pass | 660 / pass | 29 / pass | 265 / pass | 1,000 / pass | 1,000 / pass |
| 1,000th seat held at, s after the first request | not sold out | not sold out | not sold out | not sold out | not sold out | 66.0 | 48.5 |
| API CPU, s (primary; each worker) | 354.1 | 331.4 | 372.0 | 372.9 | 385.4 | 686.0 (14.4; 224.8, 223.2, 223.6) | 644.6 (11.9; 210.2, 209.8, 212.7) |
| API peak memory, MB | 488 | 426 | 457 | 465 | 538 | 662 | 667 |
| mongod CPU, s / write conflicts | 33.2 / 1,086 | 35.1 / 5,957 | 28.9 / 4,149 | 26.0 / 63 | 27.2 / 1,336 | 37.5 / 1,969 | 38.9 / 1,667 |
| Memurai CPU, s / commands | 68.0 / 5,522,402 | 64.6 / 5,001,788 | 80.9 / 5,983,179 | 80.0 / 5,737,228 | 81.0 / 6,023,581 | 117.4 / 6,986,691 | 111.0 / 6,399,712 |
| k6 CPU, s / peak memory, MB | 707.5 / 1,895 | 696.0 / 2,022 | 429.8 / 1,974 | 427.8 / 1,904 | 388.6 / 1,970 | 570.7 / 1,892 | 531.6 / 1,955 |
| PC CPU busy %, median / max | 71 / 100 | 76 / 100 | 75 / 100 | 76 / 100 | 68 / 100 | 99 / 100 | 99 / 100 |
| Free RAM at the start, GB | 1.5 | 3.2 | 3.2 | 2.9 | 3.5 | 0.8 | 3.2 |
| Run length, s | 390.3 | 368.5 | 380.1 | 388.0 | 381.3 | 374.8 | 341.4 |

Notes on the table:
- "Connection refused" means the API's PC turned the connection away (`connectex: No connection could be made because the target machine actively refused it`): one API process could not accept connections fast enough, as in stage 3's a1 and a2.
- In r1 and r2 the verifier found 191 and 590 held seats, against 190 and 485 booking answers with 201 in the API's log. k6 gave up on 88 (r1) and 179 (r2) requests after 30 s; the API logs a request when its answer is sent, so a booking whose client had already gone can hold a seat with no 201 in the log. Not traced further.
- Write conflicts in the rush runs vary from 63 to 5,957 and do not follow the number of bookings; not explained.
- r3-w3 and r4-w3 (three processes, 20 in flight per VU) are not in the table: k6 crashed (see "What ran").

What it shows:
- **No seat was sold twice in any rush run,** and every verify check passed in all seven.
- **With three API processes the train sold out** (1,000 seats held, at 66.0 and 48.5 s after the first request). With one process it did not, in any of the five runs (29 to 660 seats), because users gave up first. One process used a whole core: 372.0 s of CPU in a 380.1 s run (r7).
- **With one process, the admission rounds slowed down.** They run in the same process as HTTP. Over each run they came every 1.97 to 2.60 s on average instead of every second (r7: 190 rounds between 18:04:28.8 and 18:10:49.2 UTC, `api-log-summary.json`, `admissions`), and up to 28 failed when Redis did not answer in time. With three workers the primary runs them alone: every 1.03 and 1.04 s (r5-w3: 361 rounds between 17:51:20.5 and 17:57:31.4 UTC).
- **Redis became the busy part, MongoDB did not.** Memurai used 117.4 and 111.0 s of CPU in the three-process runs, about three times mongod's 37.5 and 38.9 s. With one process, Redis commands timed out (the API's client waits 1 s), and rush routes answered 503 by design (they fail closed); whether Memurai or the API's own busy event loop was slow was not separated.
- **The queue has no sold-out exit.** After the 1,000th seat was held, the queue kept admitting and answering check-ins: in r5-w3, 297,185 of the 369,458 requests (80%) came after it, and 298 admission rounds let in 71,173 more users to a train with no seats; in r6-w3, 287,290 of 333,856 (86%) and 66,570 users (`rush-timeline.json`, `afterSoldOut`). A user's queue status never says "sold out", so everyone kept checking in until they gave up.
- **The load generator, not only the API, set the limit.** k6 ran on the same PC and used 531.6 and 570.7 s of CPU in the three-process runs, close to the API's 644.6 and 686.0 s; the PC was busy 99% of the time (median). Requests waited inside k6 for a median of 119 to 165 s before being sent, about a user's whole 120 s limit, and 167,995 to 193,897 users gave up per run. With 20 requests in flight per VU, one API process refused 100,408 and 135,108 connections (r1, r2), and with three processes k6 crashed (r3-w3, r4-w3).
- **Late check-ins lose the place.** A user whose check-ins stop for 30 s is skipped as gone. Here check-ins also waited inside k6 (above): 130,972 to 168,227 users were skipped per run, and 2,307 to 19,664 joined again at the back. A slow server would do the same to real pages.

## Scenario Q again, against stage 5

The same settings as stage 5's q3 and q4 (1,500 users over 10 s, 1,000 seats, 50 admissions a second, claim limit on, 1,500 VUs set up in advance). What changed since stage 5: tokens now carry `emailVerified` (stage 5b), and the API has the opener (5b), the waitlist and live updates (stage 7; live updates were on in these runs). Files: `results/stage8/q3/`, `q4/`, and `results/stage5/q3/`, `q4/` for stage 5.

| | stage 5 q3 | stage 5 q4 | stage 8 q3 | stage 8 q4 |
|---|---|---|---|---|
| Users started by k6 | 1,501 | 1,501 | 1,501 | 1,501 |
| Booked (201) / sold out (409) | 1,000 / 501 | 1,000 / 501 | 1,000 / 501 | 1,000 / 501 |
| Retries after 429 `claim_busy` | 637 | 692 | 628 | 686 |
| Bookings written (claims that reached MongoDB) | 1,007 | 1,010 | 1,007 | 1,006 |
| Busiest second of claims (API clock) | 52 | 50 | 50 | 50 |
| Joining to admitted, median / max, s | 12.3 / 24.5 | 12.1 / 24.5 | 12.3 / 24.9 | 12.3 / 24.6 |
| All requests (k6), p95 / p99, ms | 59.0 / 160.1 | 52.9 / 68.5 | 31.8 / 63.1 | 28.2 / 55.6 |
| Booking answer (201) in the API, median / p95, ms | | | 21 / 74 | 21 / 53 |
| API CPU, s | 18.4 | 17.5 | 20.4 | 19.8 |
| mongod CPU, s | 4.5 | 5.4 | 8.4 | 7.8 |
| Memurai CPU, s | not measured | not measured | 2.9 | 3.0 |
| Write conflicts in mongod | not measured | not measured | 591 | 665 |
| Every verify check | pass | pass | pass | pass |

- Claims still reached MongoDB at no more than 50 a second; per second: `verify.json`, `claimsPerSecond.series`.
- The API used 2.0 and 2.3 s more CPU than in stage 5 (q3 against q3, q4 against q4), and mongod 3.9 and 2.4 s more. These runs also had live updates on (a change stream and seat batches), which stage 5 did not have; the difference was not broken down.

## Scenario B: the whole flow

Queue, timed opening, claim, payment through the fake gateway and signed webhook, duplicate webhooks, holds running out, late payments refunded, waitlist. One API process, live updates on, no seat maps open. Files: `results/stage8/b1/`, `b2/`, `b3/`.

| | b1 | b2 | b3 |
|---|---|---|---|
| Requests k6 sent / per second / failed | 37,614 / 296 / 0 | 37,476 / 295 / 0 | 37,500 / 288 / 0 |
| Opener: users placed / time, ms | 3,000 / 21 | 3,000 / 20 | 3,000 / 21 |
| Admission rounds / admitted / skipped | 12 / 3,000 / 0 | 12 / 3,000 / 0 | 12 / 3,000 / 0 |
| Joining to admitted (k6), median / p95, s | 34.9 / 46.6 | 34.8 / 46.7 | 34.6 / 46.5 |
| Booked (201) / sold out (409) | 1,000 / 2,000 | 1,000 / 2,000 | 1,000 / 2,000 |
| In the API, median / p95, ms: booking 201 | 7,340 / 7,787 | 7,002 / 7,731 | 6,642 / 7,570 |
| booking 409 sold out | 7,185 / 7,768 | 7,399 / 8,010 | 7,322 / 7,808 |
| queue check (Redis only) | 3 / 156 | 3 / 157 | 3 / 187 |
| pay: start payment (own booking and seat only) | 3,998 / 4,761 | 4,206 / 4,858 | 4,098 / 4,809 |
| fake gateway pay (no MongoDB) | 0 / 1 | 0 / 1 | 0 / 1 |
| webhook | 3,763 / 7,522 | 4,176 / 7,678 | 3,907 / 7,459 |
| waitlist join refused (409 full) | 7,104 / 7,414 | 7,593 / 8,166 | 7,033 / 7,405 |
| Most requests in the API at once | 2,000 | 2,000 | 2,000 |
| Paid / never paid / webhooks sent twice | 990 / 260 / 56 | 995 / 255 / 45 | 983 / 267 / 62 |
| Waitlist: joined / refused as full / promoted | 250 / 1,750 / 250 | 250 / 1,750 / 250 | 250 / 1,750 / 250 |
| Verify: seats confirmed / free at the end | 874 / 126 | 871 / 129 | 878 / 122 |
| Verify: bookings confirmed / refunded / expired / closed as sold out | 874 / 116 / 260 / 1,529 | 871 / 124 / 255 / 1,398 | 878 / 105 / 267 / 1,397 |
| Verify: paid bookings / every check | 990 / pass | 995 / pass | 983 / pass |
| API CPU s / CPU ms per request / peak memory | 70.4 / 1.9 / 405 MB | 70.1 / 1.9 / 408 MB | 70.0 / 1.9 / 411 MB |
| mongod CPU s / write conflicts / connections open after | 38.3 / not recorded / not recorded | 38.8 / 4,300 / 104 | 39.1 / 4,732 / 104 |
| Memurai CPU s / commands | 8.2 / 532,080 | 8.5 / 529,841 | 8.4 / 529,903 |
| k6 CPU s / peak memory | 24.4 / 302 MB | 26.5 / 303 MB | 24.0 / 305 MB |
| PC CPU busy %, median / max | 20 / 47 | 21 / 72 | 20 / 48 |
| Run length, s | 130.3 | 130.4 | 133.4 |

b1 ran before the runner read mongod's `serverStatus`, so it has no write-conflict or connection count.

What the numbers add up to (b1; b2 and b3 the same way):
- 1,000 seats held at the opening plus 250 offered from the waitlist: 1,250 holders. 260 never paid; 990 paid. Of those, 116 paid after the hold ran out and were refunded, and 874 were confirmed. Paid bookings in MongoDB (990) equal the payments k6 made (990), and 874 + 116 = 990.
- 260 + 116 = 376 seats came back. The waitlist (cap 25% of 1,000 = 250) took 250 of them; 126 stayed free, because in this scenario a user refused by a full waitlist does not try again.
- Webhooks: 990 payments plus 56 sent twice = 1,046 answered 200; no payment was confirmed twice (I6 and the invariant checks pass).

What it shows:
- **The flow holds together under load.** No seat had two live bookings, every paid booking ended confirmed or refunded, and duplicate webhooks did no harm, in all three runs and in every other B run below (16 B runs in all, every verify check passed).
- **The opener is quick at this size:** 3,000 users placed in 20 to 21 ms.
- **Routes that use only Redis stayed fast; every route that touches MongoDB was slow.** A queue check took a median of 3 ms. A booking took 6.6 to 7.3 s. "Start payment", which reads and updates only the user's own booking and seat, took 4.0 to 4.2 s, while the fake gateway's own route (no MongoDB) took 0 ms. So the wait is on the way to MongoDB in general, not only on the contested seat.
- **The time was waiting, not work.** The API used 70 s of CPU in a 130 s run, and the profiled run found it idle 60.4% of the time (below); mongod used 38 to 39 s. After the run mongod had 104 connections open, against 23 and 16 after the Q runs; the driver keeps at most 100 per process by default (`maxPoolSize` is not set), so the pool was full at some point. mongod counted 4,300 and 4,732 write conflicts: every claim asks for the first free seat in coach and number order, so claims at the same moment go for the same seat document, and the waitlist counter is one field on the journey document. **Which of these the 7 s went to (waiting for a pool connection, or mongod retrying conflicting writes) was not measured.**
- **The sold-out flag mostly missed.** The flag is set when a claim finds no seat, and lasts 3 s. With claims taking about 7 s, users admitted in those seconds were already past the flag before the first "sold out" came back: 1,529, 1,398 and 1,397 of the 2,000 sold-out answers went through a MongoDB claim (each writes a booking and closes it), and the sold-out answer took a median of 7.2 to 7.4 s. At 100 admissions a second (below), 554 and 614 did, with a median of 80 and 82 ms.
- **Time in the queue is mostly waiting for the opening.** The opening was 40 s after the seed and k6 started 3.9 to 4.2 s after it (`processes.json`, `k6StartedSecondsAfterSeed`); users arrived over 20 s, then 3,000 were let in at 250 a second.

## The cost of live updates

B with live updates off, and with 500 or 2,000 seat maps open. The watchers are one separate Node process with 500 or 2,000 Socket.io connections, each watching the train (`loadtest/watchers.mjs`). Ranges are over the runs in each group. Files: `results/stage8/b-liveoff-*`, `b-w500-*`, `b-w2000-*`, each with `watchers.json` for the seat-map runs.

| | live on, no maps (b1 to b3) | live off (2 runs) | 500 maps (4 runs) | 2,000 maps (4 runs) |
|---|---|---|---|---|
| API CPU, s | 70.0 to 70.4 | 68.1, 68.8 | 70.4 to 72.3 | 70.4 to 71.5 |
| API peak memory, MB | 405 to 411 | 405, 406 | 427 to 438 | 507 to 517 |
| mongod CPU, s | 38.3 to 39.1 | 35.1, 35.8 | 36.9 to 38.9 | 37.3 to 39.5 |
| Booking 201 in the API, median, ms | 6,642 to 7,340 | 6,679, 6,805 | 6,775 to 7,120 | 6,288 to 6,938 |
| Watchers process CPU, s | | | 2.7 to 3.4 | 9.7 to 10.5 |
| Seat batches missed / `seq` gaps, all maps | | | 0 / 0 | 0 / 0 |
| One batch reaching every map: spread from first to last, median / p95 / max, ms | | | 17 to 18 / 33 to 42 / 105 to 145 | 59 to 64 / 129 to 177 / 351 to 475 |
| Every verify check | pass | pass | pass | pass |

From the booking's answer to the seat changing on one map (runs 3 and 4 of each group only; the first two runs measured from the booking's `createdAt`, which mostly counted the slow claim). Socket 0, first hold of each seat, from the API's log time of that user's 201 to the batch arriving; same PC clock:

| | b-w500-3 | b-w500-4 | b-w2000-3 | b-w2000-4 |
|---|---|---|---|---|
| Median / p95 / max, ms | 142 / 1,378 / 1,713 | -67 / 1,132 / 2,119 | 116 / 883 / 1,648 | 249 / 1,874 / 2,067 |

A negative value means the seat changed on the map before the API had logged its answer to the booking.

What it shows:
- **Live updates are not why bookings were slow.** With live off, bookings took as long (median 6.7 and 6.8 s). Live on cost 1.2 to 2.3 s of API CPU and 2.5 to 4.0 s of mongod CPU per run here (comparing the ranges above).
- **2,000 open maps cost memory more than CPU** in the API: 96 to 112 MB more at peak than with no maps, and at most 1.5 s more CPU. Every map got every batch, with no gaps. The spread from the first map to the last grew from a median of 17 to 18 ms (500 maps) to 59 to 64 ms (2,000).
- The k6 numbers of the 2,000-map runs differ from b1 to b3 for a reason outside the API: the watchers connected first, so k6 started 10.3 s after the seed (b1 to b3: 3.9 to 4.2 s), and users waited less for the fixed opening time (median 29.1 to 29.5 s against 34.6 to 34.9 s), with fewer queue checks.

## Admitting 100 a second instead of 250

Files: `results/stage8/b-admit100-1/`, `b-admit100-2/`.

| | B at 250 a second (b1 to b3) | b-admit100-1 | b-admit100-2 |
|---|---|---|---|
| Joining to admitted, median / p95, s | 34.6 to 34.9 / 46.5 to 46.7 | 44.7 / 63.9 | 45.1 / 63.8 |
| Booking 201 in the API, median / p95, ms | 6,642 to 7,340 / 7,570 to 7,787 | 2,265 / 2,937 | 2,641 / 3,146 |
| Sold out 409 in the API, median, ms | 7,185 to 7,399 | 80 | 82 |
| Bookings closed as sold out (went through a claim) | 1,397 to 1,529 | 554 | 614 |
| Write conflicts in mongod | 4,300, 4,732 | 2,402 | 2,863 |
| Most requests in the API at once | 2,000 | 1,255 | 1,188 |
| Paid / waitlist joined and promoted | 983 to 995 / 250 | 1,056 / 307 | 1,057 / 298 |
| Seats confirmed at the end | 871 to 878 | 918 | 934 |
| API CPU, s / mongod CPU, s | 70.0 to 70.4 / 38.3 to 39.1 | 78.6 / 39.6 | 77.7 / 40.2 |
| Run length, s | 130.3 to 133.4 | 154.6 | 149.6 |

Booking answers fell from a median of 6.6 to 7.3 s to 2.3 and 2.6 s, and fewer sold-out users got past the flag, at the cost of about 10 s more in the queue at the median. More users got onto the waitlist (307 and 298) because its cap counts users waiting at once, and promotions were spread over a longer time. Together with Q (50 a second, booking median 21 ms), the booking time and the write conflicts rise with the admission rate on this laptop; how fast MongoDB can take claims here, and where in between it bends, was not measured.

## Where the API's CPU goes (profiles)

Two profiled runs, each with the V8 CPU profiler running in the one API process for its first 150 s (`loadtest/cpu-profile.mjs`, loaded with `--import`): `b-profile` (scenario B) and `r-profile` (the rush, 10 in flight per VU). `api-<pid>-top.json` in each folder has the summary; the full `.cpuprofile` stays out of git. Numbers from profiled runs are used for nothing else, because the profiler costs CPU (b-profile: 76.6 s of API CPU against 70.0 to 70.4 s in b1 to b3).

| Share of the time sampled, % | B (150,019 ms sampled) | Rush (150,075 ms sampled) |
|---|---|---|
| Idle | 60.4 | 4.8 |
| Node's own JavaScript (`node:` modules) | 11.7 | 36.2 |
| Writing to sockets (`writeUtf8String`, `writeBuffer`, `writev`) | 4.5 | 14.3 |
| Express and its router | 3.2 | 12.3 |
| MongoDB driver / BSON | 6.4 / 2.0 | 2.9 / 1.2 |
| ioredis | 1.3 | 3.8 |
| Garbage collection | 1.0 | 3.1 |
| jws (JWT signatures) | 0.4 | 1.8 |
| pino (logging) | 0.4 | 0.7 |
| **`createPublicKey`, one function** | **2.4 (3,560 ms)** | **10.3 (15,450 ms)** |

- In B the API was idle 60.4% of the time: it waited, it did not compute (see scenario B).
- In the rush the one process had almost no idle time (4.8%), and the most expensive single function was `createPublicKey`, at 10.3% of all sampled time. `jsonwebtoken` 9.0.3's `verify` first tries to read the secret as a public key, catches the error, then makes a secret key, on every request with a token (`node_modules/jsonwebtoken/verify.js`, lines 120 to 129). Passing a ready-made secret `KeyObject` would skip both. Not changed in this stage (see "Problems the runs showed").

## The opener with a big pre-queue

`scripts/opener-bench.ts` times the opener's own functions against Memurai with 10,000, 50,000 and 200,000 users in the pre-queue, three times each: read the pre-queue (one Lua script), sort and shuffle in Node, then place everyone in the queue (one Lua script). Redis runs one script at a time, so a second connection sends PING in a loop meanwhile; its slowest answer shows how long other clients could be kept waiting. That second connection lives in the same Node process, so its times include that process's own busy time: an upper bound. No API, no k6. Files: `results/stage8/opener-bench/opener-bench.json`, `machine.json`.

| Users in the pre-queue | Read, ms | Sort and shuffle, ms | Place, ms | Total, ms | Slowest PING during read / place, ms |
|---|---|---|---|---|---|
| 10,000 | 33.1, 10.7, 11.9 | 17.8, 5.9, 4.5 | 47.0, 32.3, 36.5 | 97.9, 48.9, 52.9 | 54.8, 21.0, 21.4 / 36.6, 27.3, 30.8 |
| 50,000 | 71.8, 52.9, 82.0 | 26.0, 21.7, 24.4 | 195.9, 181.5, 180.7 | 293.8, 256.2, 287.1 | 123.1, 89.5, 129.9 / 165.7, 160.4, 151.7 |
| 200,000 | 315.4, 277.5, 302.3 | 115.7, 109.5, 110.3 | 921.8, 909.2, 897.6 | 1,352.9, 1,296.2, 1,310.2 | 566.9, 513.2, 552.7 / 762.7, 764.6, 740.7 |

In the B runs the opener placed 3,000 users in 20 to 22 ms inside the API (`api-log-summary.json`, `preQueueOpened`). With 200,000 users the placing script ran for about 0.9 s, and other Redis clients (queue checks, admissions, rate limits) could wait up to about 0.76 s meanwhile. Splitting the placing into smaller scripts would bound that; not done.

## Problems the runs showed

None was fixed in this stage (owner, 2026-12-15: complete the project first, then decide). Fixes that touch seats need tests first, and every fix needs runs before and after (PERFORMANCE rule 9).

1. **The queue has no sold-out exit.** After the train sells out, the queue keeps admitting users and answering their check-ins, and never tells them "sold out". In the three-process rush runs, 80% and 86% of all requests came after the 1,000th seat was held, and 71,173 and 66,570 users were let in to a train with no seats.
2. **The sold-out flag misses under a backlog.** It is set only when a claim finds no seat, and lasts 3 s. At 250 admissions a second in B, 1,397 to 1,529 of the 2,000 sold-out users still went through a MongoDB claim, each writing and closing a booking.
3. **MongoDB routes wait at 250 admissions a second.** In b1 to b3, bookings took a median of 6.6 to 7.3 s and "start payment" 4.0 to 4.2 s, while the API was idle 60% of the time. The driver's pool (default 100 per process, not sized) was full at some point, and mongod counted 4,300 to 5,987 write conflicts per B run. Which one cost the time was not measured. Candidates (PERFORMANCE rule 9): measure the pool's wait and mongod's slow operations; spread claims across coaches; size the pool.
4. **`ADMIT_PER_SECOND=250`** in `.env.example` came from stage 3's a4, which measured the claim alone. With the whole flow on this laptop, 250 gave bookings of about 7 s, 100 gave 2.3 and 2.6 s, and 50 (Q) gave 21 ms. Not changed: the default is the owner's call.
5. **JWT verification parses the secret as a key on every request.** `createPublicKey` was 2.4% of API time in B and 10.3% in the rush profile.
6. **One API process is not enough for the rush.** It refused connections (r1, r2, and fewer in r7, r8 and r-profile), its admission rounds slowed to one every 1.97 to 2.60 s on average, and Redis calls timed out. Three workers did better, but live updates do not work with more than one process yet.
7. **Users lose their place when check-ins are late.** Under overload, check-ins arrive more than 30 s apart and the queue skips the user as gone; here that came mostly from k6's own backlog.
8. **The opener blocks Redis for about 0.9 s at 200,000 users** (one script places everyone).

## What this does not show

- **How a deployed system would do.** Everything ran on one laptop, with k6, the API, MongoDB and Memurai sharing 4 cores, over loopback. In the rush the load generator used about as much CPU as the API. Latency, CPU and memory here are this laptop's, with the Claude app and Chrome open; they do not transfer to a server or to EC2.
- **200,000 users in 60 s.** The load generator could not play them on schedule on this PC (see "The rush"). What reached the API is reported; the line itself is not met.
- **Real payments.** The fake gateway answers in memory. Razorpay's own latency, failures, retries and webhook timing are not in these numbers. No money moved, and no Razorpay test-mode payment was made (stage 6's browser payment is still open).
- **Real users.** How users pay, abandon or pay late is an assumption (70/20/10, 5% duplicate webhooks), not data. Each user books once and never comes back after "sold out" or a full waitlist. Users check in exactly every 3 to 5 s.
- **Real browsers.** k6 does not run the page, and the seat maps were 500 or 2,000 Socket.io connections in one Node process, not browsers drawing a map. Browser CPU, rendering and real networks are not measured.
- **Arrivals.** Rush arrivals were planned evenly over 60 s. In B, arrivals into the pre-queue were evenly spread over 20 s, and the timed opening then put all 3,000 at the door at once; a separate front-loaded arrival curve was not run.
- **Live updates with more than one API process.** Not supported yet, so the three-process runs had live updates off.
- **Why MongoDB routes waited.** The runs show that they waited, with the pool full and many write conflicts, but not which cause took the time.
- **Anything about other systems.** These numbers compare runs of this app with each other and with its earlier stages, nothing else.
- **Stages 1 and 2 against stage 8 like for like.** Stages 1 and 2 ran in a 2-CPU sandbox with Redis as a stand-in for MongoDB, a different load generator and no queue. The comparison table shows what each stage found, not a speed-up.
- **Repeatability beyond 2 to 4 runs per setting.** Each setting ran 2 to 4 times; the ranges are those runs' ranges.

## Files

- `results/stage8/<run>/`: `machine.json`, `processes.json` (CPU and memory of every process, PC busy % each second), `k6-summary.json`, `k6-tail.log`, `api-log-summary.json`, `mongo-before.json` and `mongo-after.json`, `redis-before.json` and `redis-after.json`, `verify.json` and `verify-exit-code.txt`, `seed.log`; for seat-map runs `watchers.json`; for rush runs `rush-timeline.json`; for profiled runs `api-<pid>-top.json`; for r3-w3 and r4-w3 `k6-crash.txt`. The full logs (`*.full.log`) and profiles (`*.cpuprofile`) stay on the owner's PC, out of git.
- `results/stage8/summary.md`, `summary.json`: one row per run (`node loadtest/summarize-stage8.mjs`).
- `results/stage8/opener-bench/`: the opener benchmark.
- `loadtest/`: `scenario-b.js` (k6), `run-stage8.ps1` (one run, end to end), `watchers.mjs` (seat maps), `cpu-profile.mjs`, `log-summary.mjs`, `rush-timeline.mjs`, `mongo-status.mjs`, `redis-info.mjs`, `summarize-stage8.mjs`.
- `scripts/opener-bench.ts`, `scripts/verify.ts`.
- Example: `powershell -File loadtest/run-stage8.ps1 -Label b4 -Scenario b -OpensInS 40 -Coaches 10 -HoldSeconds 30 -PayWindowSeconds 30` (B), or `-Label r9 -Users 200000 -ArriveS 60 -Pay off -Waitlist off -Vus 100 -MaxInflight 10 -MaxWaitS 120 -Workers 3 -Live off` (rush). Needs `npm run db:local` and Memurai running.
