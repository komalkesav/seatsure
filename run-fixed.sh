#!/usr/bin/env bash
# SeatSure stage 2: run the FIXED server and the same load test, then verify.
# Usage: ./run-fixed.sh <label> <atomic|holds>
# Needs: node, a running redis-server on localhost:6379, and `npm install` done.
set -u
cd "$(dirname "$0")"
LABEL="${1:-fixed}"
MODE="${2:-atomic}"
HOLD_TTL_MS="${HOLD_TTL_MS:-10000}"
mkdir -p results

MODE="$MODE" HOLD_TTL_MS="$HOLD_TTL_MS" node server-fixed.js > "results/server-$LABEL.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT

for _ in $(seq 1 50); do
  curl -sf http://127.0.0.1:3000/healthz >/dev/null && break
  sleep 0.2
done
curl -sf -X POST http://127.0.0.1:3000/reset >/dev/null

PAYFLAG=0; [ "$MODE" = "holds" ] && PAYFLAG=1
PAY="$PAYFLAG" HOLD_TTL_MS="$HOLD_TTL_MS" LABEL="$LABEL" OUT="results/loadgen-$LABEL.json" node loadgen.js > "results/loadgen-$LABEL.log" 2>&1
curl -sf http://127.0.0.1:3000/stats > "results/server-stats-$LABEL.json"
node verify-fixed.js > "results/verify-$LABEL.json"

echo "== loadgen ($LABEL, mode $MODE) =="; cat "results/loadgen-$LABEL.json"
echo "== server stats =="; cat "results/server-stats-$LABEL.json"
echo "== verify =="; cat "results/verify-$LABEL.json"
