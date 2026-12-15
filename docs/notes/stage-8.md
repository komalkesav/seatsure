# Stage 8 notes: full-stack load test

For interview prep. Every number here comes from `RESULTS-stage8.md` and the run folders under `results/stage8/`. All runs were on one laptop (4 cores, 8 threads, 7.8 GB RAM), with the load generator, the API, MongoDB and Redis on the same machine. None of it says how a deployed system would do.

## What was built, in plain words

A way to put the whole app under a crowd, all the way from the queue to "paid", and to check afterwards that nothing went wrong. Then the runs and the report.

- **Fake payments for load tests.** With `PAYMENTS=fake`, the API uses an in-memory payment gateway instead of Razorpay, and adds one extra route that plays the part of Checkout ("this order is paid"). The load test then sends the `payment.captured` webhook, signed the way Razorpay signs it. Everything after the gateway is the real code: signature check, confirm, duplicate webhooks, refund for a payment that lost its hold. The API refuses to start in this mode if Razorpay keys are set, if there is no webhook secret, or with more than one process.
- **k6 scenario B.** Each simulated user does what the page does: joins the queue, checks in every 3 to 5 s, books when let in, then pays, or never pays, or pays too late, and joins the waitlist if told "sold out". How users pay is an assumption (70% on time, 20% never, 10% late; 5% of webhooks sent twice), as in stage 2.
- **A switch for live updates** (`LIVE_UPDATES=off`), so their cost could be measured by turning them off.
- **Measuring tools** in `loadtest/`: one script that does a whole run and records the CPU of every process, MongoDB's and Redis's own counters, k6's summary and the verifier's result; a process that opens 500 or 2,000 seat maps and checks every one got every change; a CPU profiler for the API; a benchmark of the opener; scripts that turn the logs into small summaries.
- **The verifier** (`scripts/verify.ts`) now also checks payments: no confirmed booking without a payment, no paid booking left in any state except confirmed or refunded.
- **The runs:** scenario Q again (2 runs), scenario B and its variants (16 runs), the 200,000-user rush (7 runs, plus 2 where k6 crashed), and the opener benchmark.

## How it works, one level down

- **Many users per k6 VU.** A k6 VU is a whole JavaScript runtime, so one VU per user would mean 200,000 runtimes. Instead each VU runs thousands of users side by side with `http.asyncRequest` and timers: a user waiting in the queue is just a timer, not a busy VU. Each VU allows at most N requests in flight (10 or 20 in these runs); the rest wait inside k6, and k6 records how long. That record matters: it is how the report can tell when k6, not the API, was the bottleneck.
- **Pay mix from the user number.** Whether user n pays on time, never or late is decided from n with a hash, so the shares are exact and the same in every run.
- **The fake gateway** implements the same small interface as the Razorpay wrapper from stage 4 (create order, fetch payment, refund). The routes only see that interface, so the code path is the real one.
- **What was measured, and where it comes from:**
  - CPU seconds per process from Windows, before and after the run (the API, every worker, mongod, k6, the seat-map process);
  - Memurai's own CPU (`INFO cpu`), and MongoDB's `serverStatus` before and after: operations, write conflicts, open connections;
  - the API's request log, turned into server-side time per route and the most requests in the API at once (k6's own times include waiting inside k6 when it is overloaded);
  - the PC's CPU busy % every second;
  - the verifier after every run.
- **Ranges, not one number.** Each scenario ran 2 to 4 times; the report gives every run or the range.

## Why this and not the alternative

- **A fake gateway inside the API, not a mock in k6.** Mocking at the edge would skip the code worth testing: webhook signature, confirm-once, refund on a lost hold. Razorpay's test mode needs a public URL for the webhook, and would put Razorpay's own speed and limits into the numbers.
- **Server-side times from the API's log, not k6's.** When k6 is overloaded, its times include its own queue. The log's times start when the API got the request.
- **Turning a feature off to price it.** Comparing runs with live updates on and off, with the same everything else, gives its cost directly. A profile can say where CPU goes, but not what the system would do without the feature.
- **Measure, then fix (PERFORMANCE rule 9).** The runs found real problems (below). None was fixed in this stage: a fix needs the owner's OK, tests first where it touches seats, and runs before and after.

## What the runs found

- **Correctness held everywhere.** After every run (25 used in the report, plus 4 set aside), the verifier found no seat with two live bookings, no user with two, and every paid booking confirmed or refunded, including with duplicate webhooks and late payments.
- **The queue keeps MongoDB out of the rush.** With three API processes, about 200,000 users went through the queue and the 1,000 seats sold out, while mongod used 37.5 and 38.9 s of CPU. In stage 3, without the queue, 34,089 attempts cost mongod 155.1 s. Redis took the load instead: Memurai used about three times mongod's CPU.
- **200,000 users in 60 s was not reached** on one laptop: only 33,647 to 53,065 users' first joins reached the API in the first 60 s, and all of them took 305 to 382 s. The PC was 99% busy, and k6 used about as much CPU as the API.
- **The queue has no sold-out exit.** After the train sold out, the queue kept letting people in and answering their check-ins: 80% and 86% of all rush requests came after the 1,000th seat was held. The queue status never says "sold out".
- **The sold-out flag misses when claims are slow.** It is set only after a claim finds no seat, and lasts 3 s. With claims taking about 7 s, 1,397 to 1,529 of 2,000 sold-out users still went through a MongoDB claim.
- **At 250 admissions a second, everything that touches MongoDB waits** (bookings about 7 s, "start payment" about 4 s) while the API is 60% idle. At 100 a second bookings took 2.3 and 2.6 s; at 50 (scenario Q), 21 ms.
- **Live updates are cheap here:** 1.2 to 2.3 s of API CPU per run, and with 2,000 open maps about 100 MB more memory; every map got every change.
- **Token checks waste CPU:** `jsonwebtoken` tries to read the secret as a public key on every request; that one function was 10.3% of the API's time in the rush.
- **One API process is not enough for the rush:** it refused connections, and its admission rounds slowed to about one every 2 to 2.6 s, because they share the process with HTTP.

None of these was fixed in this stage; they are listed in `docs/PROGRESS.md` (Open gaps) for the owner to decide.

## What can go wrong with the test itself

- **The load generator on the same PC.** In the rush, k6 used about as much CPU as the API, and the PC was busy 99% of the time with three API processes. A separate machine for k6 would change the numbers.
- **The load generator's own limits.** With 20 requests in flight per VU and three API processes, k6 first ran out of local ports on Windows ("Only one usage of each socket address"), then hit its runtime's limit ("program exceeds 10000-thread limit") and crashed (r3-w3, r4-w3, kept as a record).
- **Waiting inside k6 looks like a slow server** unless it is measured separately; that is why k6 records held-back time and the report uses the API's own log for server times.
- **A profiler changes what it measures.** The profiled run used about 6 s more API CPU than the others, so its numbers are used only for "where does CPU go".
- **Two clocks.** The claim limit counts by Redis's clock; the verifier counts claims per second by the booking's `createdAt`, the API's clock, taken after a request may have waited seconds for MongoDB. Under a backlog the second can bunch up (B: up to 434 in one second with a limit of 250), so it is not a check of the limit there.

## Five likely interview questions

1. **Did it handle 200,000 users in 60 seconds?** No, not on one laptop with the load generator on the same machine. Only 33,647 to 53,065 users' first joins reached the API in the first 60 s; all 200,000 took 305 to 382 s. What did hold: with three API processes, about 200,000 users went through the queue, the 1,000 seats sold out at 48.5 and 66 s, and no seat was sold twice in any run. The limits were the PC (99% busy) and k6 itself, which used about as much CPU as the API and crashed twice when it ran out of threads. Testing the real target needs the load generator on separate machines.
2. **Bookings took 7 seconds, but the CPU was mostly idle. Where did the time go?** Waiting on MongoDB, not computing. Every route that touches MongoDB was slow, even "start payment", which only reads and updates the user's own booking and seat; Redis-only routes answered in about 3 ms. Two suspects: the driver's connection pool (default 100 per process; 104 connections were open after the run, so it was full at some point) and write conflicts (4,300 to 5,987 per B run, because every claim goes for the first free seat). The runs don't separate them. The next step is to measure the pool's wait and mongod's slow operations, then try spreading claims across coaches or a bigger pool, with runs before and after.
3. **What is a write conflict, and why do you get them?** Two operations try to change the same document at the same moment. MongoDB's storage engine lets one win, and the other is retried inside the server, so the result is still correct but takes longer. Every claim sorts by coach and seat number and takes the first free seat, so claims at the same moment all go for the same document. At 50 admissions a second there were 591 and 665 conflicts per run; at 250, 4,300 to 5,987.
4. **How did you load-test payments without paying?** A fake gateway behind the same interface as the Razorpay client, switched on by a setting that refuses to run with real keys or more than one process. The load test "pays" through one extra route and sends the webhook signed with HMAC-SHA256, like Razorpay. So the signature check, confirm-once, duplicate webhooks and refunds all run for real; only the money is pretend.
5. **How do you know nothing was double-booked?** After every run a verifier reads MongoDB and checks the invariants: no seat with two live bookings, no user with two, every held seat points back at its booking, every confirmed booking has a payment, every paid booking ended confirmed or refunded. It passed after all 25 runs in the report and the 4 set aside. The k6 counts only say what users saw; the verifier says what the database holds.
