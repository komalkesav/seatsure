# Stage 6: page readiness and bundle size

## What ran

- The production build of `web/` (`npm.cmd run build -w web`, Vite 8.4.2), served by `vite preview` on 127.0.0.1:4173, passing `/api` to the API on 127.0.0.1:4000 (one process, `npm.cmd run api`).
- MongoDB: `npm.cmd run db:local` (mongod 8.2.6, one-node replica set). Redis: Memurai 4.1.2.
- The journey page of a seeded journey with 1,000 seats, all free, loaded by `location.reload()` six times in a row while logged in.
- Browser: the Claude desktop app's built-in browser (Chromium 156), no throttling, no other load.
- Measured with `performance.mark('seatmap-ready')`, set by the journey page in the effect that runs after the seat map has been drawn (`web/src/pages/JourneyPage.tsx`). Times are from the start of the navigation.

## Machine

The owner's laptop: Intel Core i5-10210U (4 cores, 8 threads), 7.8 GB RAM, Windows 11. Browser, Vite, API, mongod and Memurai on the same machine.

## Results (2026-12-08)

| Reload | Seat map ready (ms) | DOMContentLoaded (ms) | Seat list request start to end (ms) |
|---|---|---|---|
| 1 | 68 | 37 | 40 to 58 |
| 2 | 58 | 30 | 33 to 49 |
| 3 | 60 | 31 | 34 to 51 |
| 4 | 66 | 33 | 37 to 54 |
| 5 | 68 | 24 | 34 to 52 |
| 6 | 70 | 37 | 40 to 60 |

- Seat list (`GET /api/journeys/:id/seats`, 1,000 seats): 88,031 bytes, not compressed (the API has no compression; Nginx is meant to add it in stage 9). Fetched once with `cache: 'no-store'`: 15 ms.
- In the six reloads the browser revalidated the seat list and got 304 (transfer size 300 bytes), so these times do not include downloading the 88 KB.
- Build output: JavaScript 243.18 kB (76.34 kB gzip), CSS 3.63 kB (1.26 kB gzip), HTML 0.39 kB.

## What this does not show

- A real network. Everything is on one machine over loopback; a phone on mobile data would add the round trips and the 88 KB download.
- A first visit. The scripts were cached after the first load and the seat list answered 304.
- A rush. The API was idle; under load the seat list request would wait behind other work.
- Other browsers or slower devices. One browser, one laptop, six runs.
- Live updates (stage 7). The map was drawn once from one snapshot.
