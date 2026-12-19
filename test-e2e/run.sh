#!/usr/bin/env bash
# Browser tests for the web UI, Docker only (Node and Chromium aren't on the host).
# Builds the image, starts a throwaway container with a throwaway volume, bootstraps an admin, seeds project YT,
# runs Playwright (Chromium) against it, then removes the container and volume.
#   test-e2e/run.sh                      full run
#   KEEP=1 test-e2e/run.sh               leave the container running afterwards (remove with: docker rm -f dragonfly-ui-test; docker volume rm dragonfly-ui-test-data)
#   E2E_SHOTS=/some/dir test-e2e/run.sh  where screenshots go (default test-e2e/shots)
#   test-e2e/run.sh -g board             extra arguments go to `playwright test`
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE=dragonfly:ui-test NAME=dragonfly-ui-test VOL=dragonfly-ui-test-data PORT="${E2E_PORT:-18095}"
# Agent runs (runs.spec.ts): a runner from the sandbox image works runs with the fake agent and no sandbox
# (--executor local): the tests check the loop through the app, not the isolation (see test/runner.test.ts).
SANDBOX_IMAGE="${E2E_SANDBOX_IMAGE:-dragonfly-sandbox:ui-test}"
# The Factory tests answer for GitHub from a fixture server the Playwright container starts on this port (factory.spec.ts).
GH_PORT="${E2E_GH_PORT:-18097}"
PW_VERSION=1.65.1
SHOTS="${E2E_SHOTS:-$ROOT/test-e2e/shots}"
SECRETS="$(mktemp -d)"; chmod 700 "$SECRETS"
# Control channel for tests that need the host: a test writes /ctl/restart, this script restarts the server container
# and answers with /ctl/restarted once it is healthy again (chat.spec.ts checks the live stream reconnects).
CTL="$(mktemp -d)"; chmod 700 "$CTL"
WATCH=
mkdir -p "$SHOTS"

cleanup() {
  [ -n "$WATCH" ] && kill "$WATCH" 2>/dev/null || true
  rm -rf "$SECRETS" "$CTL"
  docker rm -f "$NAME-runner" >/dev/null 2>&1 || true
  if [ -z "${KEEP:-}" ]; then docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm "$VOL" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

docker build -q -t "$IMAGE" "$ROOT" >/dev/null
docker build -q -f "$ROOT/runner/sandbox.Dockerfile" -t "$SANDBOX_IMAGE" "$ROOT" >/dev/null
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm "$VOL" >/dev/null 2>&1 || true
# Every browser in the run shares one IP, so the per-IP API limit (600 a minute) is raised for the throwaway server.
docker run -d --name "$NAME" --read-only --tmpfs /tmp -p "127.0.0.1:$PORT:8080" -v "$VOL:/data" -e DRAGONFLY_RATE_LIMIT=5000 \
  --add-host=host.docker.internal:host-gateway -e DRAGONFLY_GITHUB_API="http://host.docker.internal:$GH_PORT" \
  -e DRAGONFLY_OIDC_ISSUER=https://auth.example.com/realms/myrealm -e DRAGONFLY_OIDC_CLIENT_ID=dragonfly \
  "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
docker exec "$NAME" dragonfly bootstrap tester > "$SECRETS/bootstrap.json"
E2E_TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"]["token"])' "$SECRETS/bootstrap.json")"
export E2E_TOKEN
docker exec "$NAME" dragonfly create-runner e2e-runner > "$SECRETS/runner.json"
RUNNER_TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"]["token"])' "$SECRETS/runner.json")"
docker rm -f "$NAME-runner" >/dev/null 2>&1 || true
DRAGONFLY_URL="http://127.0.0.1:$PORT" DRAGONFLY_TOKEN="$RUNNER_TOKEN" docker run -d --name "$NAME-runner" --network host \
  -e DRAGONFLY_URL -e DRAGONFLY_TOKEN "$SANDBOX_IMAGE" \
  runner --name e2e-runner --executor local --adapters fake --max 2 --poll 1 --heartbeat 2 --work-dir /tmp/runs >/dev/null

(
  while :; do
    if [ -f "$CTL/restart" ]; then
      rm -f "$CTL/restart" "$CTL/restarted"
      docker restart "$NAME" >/dev/null
      for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 0.25; done
      touch "$CTL/restarted"
    fi
    sleep 0.2
  done
) &
WATCH=$!

docker run --rm --network host --ipc host -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -e E2E_URL="http://127.0.0.1:$PORT" -e E2E_GH_PORT="$GH_PORT" -e E2E_TOKEN -e E2E_SHOTS=/shots -e E2E_CTL=/ctl \
  -v "$ROOT/test-e2e:/e2e" -v "$SHOTS:/shots" -v "$CTL:/ctl" -w /e2e \
  "mcr.microsoft.com/playwright:v$PW_VERSION-noble" \
  sh -c 'npm install --no-audit --no-fund --loglevel=error && npx playwright test "$@"' -- "$@"
echo "Screenshots: $SHOTS"
