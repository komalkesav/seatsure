# Stage 9: containers and CI (demo version, no AWS)

The owner chose on 2026-12-16 to keep stage 9 small: Docker images, Nginx, a compose file for the whole app and GitHub Actions CI. No AWS, no deploy workflow, no HTTPS. So the "Deployment on AWS" resume line is cut (docs/PROGRESS.md).

## What was built, in plain words

- **Two images.** `api/Dockerfile` compiles the TypeScript to JavaScript and runs it with Node as an unprivileged user. `web/Dockerfile` builds the React page with Vite and puts the files into an Nginx image that also runs unprivileged.
- **Nginx as the front door** (`web/nginx.conf`). It serves the page and passes `/api` and `/socket.io` to the API, so the browser sees one origin and the API needs no CORS. It gzips JSON (the seat list is about 88 KB uncompressed), caches the hashed asset files for a year and makes the browser recheck `index.html`.
- **The whole app in one compose file** (`docker-compose.prod.yml`): MongoDB as a one-node replica set, a one-shot `mongo-init` that sets the replica set up, Redis, the API (one process) and Nginx. Only Nginx has a port on the host.
- **CI** (`.github/workflows/ci.yml`) on every pull request and push to `main`, in two jobs side by side:
  - `checks`: typecheck, lint, the API tests (Jest against mongodb-memory-server's replica set plus a Redis service container), the web tests (Vitest), and both builds.
  - `containers`: builds both images, starts the compose file, seeds a journey and runs the smoke test through Nginx.
- **Smoke test** (`scripts/smoke.ts`): the page loads, health answers, the seat list comes gzipped, register and login work, a WebSocket connects through Nginx and receives the batch for a booking, the booking is cancelled again, and the webhook refuses an unsigned call.

## One level down

- **Why compile instead of running tsx in the image.** tsx is a development tool that compiles on every start. The image runs plain `node dist/api/src/server.js` and needs only the runtime packages (`npm ci --omit=dev`). The tests still run the TypeScript through ts-jest with the same compiler settings, so the code that ships is compiled the same way as the code that is tested (CommonJS).
- **Multi-stage builds.** The first stage has TypeScript and every dev package; the second gets only the output. The image does not carry the compiler, test packages or source.
- **The replica set.** Change streams (live seats) and transactions need a replica set, even with one server. `deploy/mongo-init.js` runs `rs.initiate` with the member address `mongo:27017` (the compose service name). If it said `localhost:27017`, the driver in the API container would be told to connect to itself and fail. It then waits until the server takes writes, and the API starts only after it exits successfully (`service_completed_successfully`).
- **WebSockets through Nginx.** A WebSocket begins as an HTTP request with `Upgrade: websocket`. Nginx does not pass hop-by-hop headers on by default, so the `/socket.io/` block sets `Upgrade` and `Connection` itself, uses HTTP/1.1 to the API and allows 120 s of quiet (Socket.io pings every 25 s).
- **The real client address.** Rate limits count per address. Nginx replaces `X-Forwarded-For` with the address it saw, and the API trusts exactly one proxy hop (`TRUST_PROXY=1`). A client that sends its own header cannot get a fresh allowance.
- **Finding the API after it restarts.** `proxy_pass` with a variable and `resolver 127.0.0.11` (Docker's DNS) make Nginx look the API up again every 10 s instead of once at start. A recreated API container has a new address.
- **Redis without saving.** Redis holds only the queue, admissions and rate limits. MongoDB owns every seat, so losing Redis on a restart loses places in the queue, not bookings.

## Why this and not the alternative

- **CI builds and runs the containers** because the owner's PC has no Docker. Without that job the Dockerfiles and the Nginx config would be untested files.
- **`nginx-unprivileged` instead of the plain `nginx` image:** MICRO_DESIGN asks for non-root containers. The plain image starts its master process as root.
- **MongoDB 8.2 instead of 7.x** (MICRO_DESIGN section 1 says 7.x): the tests run on 8.2.6, so production runs the version that was tested. For the owner to confirm.
- **No registry and no deploy job:** nothing is deployed, so the images are built where they run.

## What CI found

The first CI run failed one API test: "200 users at once for 50 seats" counted 40 cancelled bookings instead of 150. The answers were right (50 holds on 50 different seats, 150 `sold_out`), so no seat was double booked. The cause was in the test setup. Tests that do not ask for Redis were still given a real Redis address, and the Redis client connects lazily, on its first command. On GitHub's machine it connected part-way through the test. From then on the sold-out shortcut answered most losing users from Redis, before they wrote a booking, so fewer cancelled bookings existed. On the owner's PC it never connected in time, so the test passed there. Now those tests get an address where nothing listens, and CI passed. A good interview story: a test that passed on one machine depended on timing it did not control.

## What can go wrong

- **CI timing.** Some API tests wait on real seconds (admissions per second, sweeper passes). A slow or busy runner can make them flaky.
- **Compose down with `-v` deletes the database volume.** CI does this on purpose; on a real machine `down` without `-v` keeps the data.
- **A full disk or no memory** on a small machine: MongoDB's cache is capped at 0.25 GB here, but nothing else is capped.
- **No HTTPS:** passwords and tokens cross the network in clear text unless something in front adds TLS.
- **The images use floating minor tags** (`node:22-trixie-slim`, `mongo:8.2`, `redis:7.4`, `nginx-unprivileged:1.30-alpine`). A rebuild can pick up a newer patch release.

## Five likely interview questions

1. **Why does MongoDB need a replica set with only one server?**
   Change streams and multi-document transactions only work on a replica set, because they read the replication log (the oplog). A single node configured as a replica set has an oplog.
2. **How does Socket.io work behind Nginx?**
   The WebSocket starts as an HTTP request asking to upgrade. Nginx must forward the `Upgrade` and `Connection` headers and talk HTTP/1.1 to the API; otherwise the handshake fails. The smoke test connects with WebSocket only, so CI fails if that config is wrong.
3. **Why a multi-stage Dockerfile?**
   The build needs TypeScript and dev packages; running needs only Node and the runtime packages. The second stage copies just the compiled output, so the image is smaller and carries no compiler or test tools.
4. **What does CI prove, and what not?**
   It proves the tests pass on a clean machine, the code typechecks and lints, both builds work, and the containers start and serve a booking end to end. It does not prove anything about load, a real server, HTTPS or real payments.
5. **How do you stop a client faking its IP to dodge rate limits?**
   Nginx is the only way in and overwrites `X-Forwarded-For` with the address it saw. The API trusts exactly one hop, so it takes that address. Without Nginx in front (`TRUST_PROXY` empty), the header is ignored entirely.
