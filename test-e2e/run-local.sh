#!/usr/bin/env bash
# Browser tests for the web UI without Docker, for CI agents and machines that have Node 22 and the system
# libraries Chromium needs (test-e2e/run.sh is the Docker-only way and needs neither).
# Runs the built server from this checkout as a plain process on a free loopback port with a throwaway database,
# bootstraps an admin, starts a runner with the fake agent, runs Playwright (Chromium), then stops everything.
# Build first: npm ci && npm run build && bin/docs-build
#   test-e2e/run-local.sh                      full run
#   E2E_SHOTS=/some/dir test-e2e/run-local.sh  where screenshots go (default test-e2e/shots)
#   test-e2e/run-local.sh -g board             extra arguments go to `playwright test`
# Ports are picked free at start (E2E_PORT and E2E_GH_PORT override), so several runs can share a machine.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for f in dist/main.js dist/cli.js web/dist/index.html app-docs/site/index.html; do
  [ -f "$ROOT/$f" ] || { echo "run-local: $f is missing; run: npm ci && npm run build && bin/docs-build" >&2; exit 1; }
done
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
PORT="${E2E_PORT:-$(free_port)}"
# The Factory tests answer for GitHub from a fixture server Playwright starts on this port (zz-factory.spec.ts).
GH_PORT="${E2E_GH_PORT:-$(free_port)}"
SHOTS="${E2E_SHOTS:-$ROOT/test-e2e/shots}"
# Database, files, logs, pid files and a private HOME (so no sign-in profile of the user's is read) live here.
WORK="$(mktemp -d)"; chmod 700 "$WORK"
# Control channel for tests that restart the server: a test writes $CTL/restart, this script restarts the server
# and answers with $CTL/restarted once it is healthy again (chat.spec.ts checks the live stream reconnects).
CTL="$WORK/ctl"
WATCH=
mkdir -p "$SHOTS" "$CTL" "$WORK/home" "$WORK/data" "$WORK/runs"
export NODE_OPTIONS="--disable-warning=ExperimentalWarning --disable-warning=UNDICI-EHPA"

stop() { # stop <pidfile>: SIGTERM, then wait for the process to go
  local pid; pid="$(cat "$1" 2>/dev/null || true)"; [ -n "$pid" ] || return 0
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$1"
}
cleanup() {
  status=$?
  [ -n "$WATCH" ] && kill "$WATCH" 2>/dev/null || true
  stop "$WORK/runner.pid"; stop "$WORK/server.pid"
  if [ "$status" -ne 0 ] && [ -f "$WORK/server.log" ]; then echo "--- server log (last 40 lines)"; tail -n 40 "$WORK/server.log"; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

healthy() { for _ in $(seq 1 120); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && return 0; sleep 0.25; done; return 1; }
# Every browser in the run shares one IP, so the per-IP API limit (600 a minute) is raised for the throwaway server.
start_server() {
  ( cd "$ROOT" && HOME="$WORK/home" NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" DRAGONFLY_DB="$WORK/data/dragonfly.db" \
      DRAGONFLY_RATE_LIMIT=5000 DRAGONFLY_GITHUB_API="http://127.0.0.1:$GH_PORT" \
      DRAGONFLY_OIDC_ISSUER=https://auth.example.com/realms/myrealm DRAGONFLY_OIDC_CLIENT_ID=dragonfly \
      exec node dist/main.js serve ) >>"$WORK/server.log" 2>&1 &
  echo $! > "$WORK/server.pid"
  healthy || { echo "run-local: the server did not become healthy" >&2; return 1; }
}
token() { node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).token.token)'; }

start_server
E2E_TOKEN="$(cd "$ROOT" && DRAGONFLY_DB="$WORK/data/dragonfly.db" node dist/main.js bootstrap tester | token)"
export E2E_TOKEN
# Agent runs (zz-runs.spec.ts): a runner works runs with the fake agent and no sandbox (--executor local): the
# tests check the loop through the app, not the isolation (see test/runner.test.ts).
RUNNER_TOKEN="$(cd "$ROOT" && DRAGONFLY_DB="$WORK/data/dragonfly.db" node dist/main.js create-runner e2e-runner | token)"
( cd "$WORK/runs" && HOME="$WORK/home" DRAGONFLY_URL="http://127.0.0.1:$PORT" DRAGONFLY_TOKEN="$RUNNER_TOKEN" \
    exec node "$ROOT/dist/cli.js" runner --name e2e-runner --executor local --adapters fake --max 2 --poll 1 --heartbeat 2 \
      --work-dir "$WORK/runs" ) >>"$WORK/runner.log" 2>&1 &
echo $! > "$WORK/runner.pid"

(
  while :; do
    if [ -f "$CTL/restart" ]; then
      rm -f "$CTL/restart" "$CTL/restarted"
      stop "$WORK/server.pid"
      start_server
      touch "$CTL/restarted"
    fi
    sleep 0.2
  done
) &
WATCH=$!

cd "$ROOT/test-e2e"
npm ci --no-audit --no-fund --loglevel=error
npx playwright install chromium
E2E_URL="http://127.0.0.1:$PORT" E2E_GH_PORT="$GH_PORT" E2E_SHOTS="$SHOTS" E2E_CTL="$CTL" npx playwright test "$@"
echo "Screenshots: $SHOTS"
