# Progress

Update this at the end of every stage. A feature goes under "verified" only when a test or a run shows it.

## Stage status

| Stage | What | Status |
|---|---|---|
| 1 | Naive server and load test (Redis stand-in) | Done and verified (RESULTS.md) |
| 2 | Atomic claim and expiring holds (Redis stand-in) | Done and verified (RESULTS-stage2.md) |
| 3 | Core on MongoDB | Not started |
| 4 | Razorpay payment | Not started |
| 5 | Queue, rate limits, bot blocking | Not started |
| 6 | Frontend | Not started |
| 7 | Live updates and waitlist | Not started |
| 8 | Full-stack load test and report | Not started |
| 9 | CI, containers, AWS | Not started |

## Resume claims and what makes each one true

The SeatSure bullets on the resume, in plain words, and the evidence needed before the owner sends the resume.

| Resume bullet (meaning) | True when | Evidence |
|---|---|---|
| A booking app for the moment bookings open, when a crowd goes for the same few seats | Stage 6 done | Working app, notes |
| Tested a basic version first under heavy load and found it sold the same seat to many people | Already true | harness/RESULTS.md |
| Waiting queue and bot blocking to control the rush | Stage 5 done | Stage 5 run and tests |
| Holding each seat while the user pays | Stage 3 and 4 done | Stage 3 tests and run |
| Confirming a booking only after payment is verified | Stage 4 done | Signature and webhook tests, one test-mode payment |
| Moving the waitlist up after a cancellation | Stage 7 done | Waitlist tests |
| Showing live seat availability | Stage 7 done | Two-window check |
| Automatic tests on every change | Stage 9 done | Green CI run |
| Deployment on AWS | Stage 9 done | Reachable URL |

Skills on the resume that this project must really use: MongoDB, Redis, Express.js, React, Node.js, JWT, WebSockets, Socket.io, Razorpay API, Jest, Docker, Docker Compose, GitHub Actions, CI/CD, Nginx, AWS EC2. k6 is not on the resume now; add it only if it is used in stage 3 or stage 8.

## Per stage log

Copy this block for each finished stage.

```
### Stage N
Done and verified:
Done, not verified:
Not done:
Evidence files:
Decisions changed (with the owner's OK):
Open problems:
```
