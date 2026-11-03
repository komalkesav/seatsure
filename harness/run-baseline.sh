#!/usr/bin/env bash
# SeatSure stage 1: run the naive server and the load test, then verify.
# Usage: ./run-baseline.sh <label> <db_latency_ms>
# Needs: node, a running redis-server on localhost:6379, and `npm install` done.
set -u
cd "$(dirname "$0")"
LABEL="${1:-raw}"
DBLAT="${2:-0}"
mkdir -p results

DB_LATENCY_MS="$DBLAT" node server-naive.js > "results/server-$LABEL.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT

for _ in $(seq 1 50); do
  curl -sf http://127.0.0.1:3000/healthz >/dev/null && break
  sleep 0.2
done
curl -sf -X POST http://127.0.0.1:3000/reset >/dev/null

LABEL="$LABEL" OUT="results/loadgen-$LABEL.json" node loadgen.js > "results/loadgen-$LABEL.log" 2>&1
curl -sf http://127.0.0.1:3000/stats > "results/server-stats-$LABEL.json"
node verify.js > "results/verify-$LABEL.json"

echo "== loadgen ($LABEL, db latency ${DBLAT} ms) =="; cat "results/loadgen-$LABEL.json"
echo "== server stats =="; cat "results/server-stats-$LABEL.json"
echo "== verify =="; cat "results/verify-$LABEL.json"
