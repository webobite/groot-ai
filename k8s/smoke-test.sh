#!/bin/bash
# smoke-test.sh — Check a running Groot server is healthy and locked down.
#
# Usage: ./k8s/smoke-test.sh
#
# Opens a temporary port-forward, then checks:
#   1. GET /health answers 200
#   2. GET /v1/models WITHOUT an API key answers 401
#      (if it answers 200, the server is accepting unauthenticated requests)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found. Run: cp k8s/.env.example k8s/.env"
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

LOCAL_PORT="${SMOKE_TEST_PORT:-18000}"

kubectl port-forward "svc/$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" "${LOCAL_PORT}:80" >/dev/null 2>&1 &
PF_PID=$!
trap 'kill "$PF_PID" 2>/dev/null || true' EXIT

# Wait for the port-forward to come up.
for _ in $(seq 1 30); do
  if curl -s -o /dev/null "http://127.0.0.1:${LOCAL_PORT}/health"; then
    break
  fi
  sleep 1
done

health="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${LOCAL_PORT}/health" || true)"
models="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${LOCAL_PORT}/v1/models" || true)"

echo "GET /health                -> $health (want 200)"
echo "GET /v1/models without key -> $models (want 401)"

status=0
if [ "$health" != "200" ]; then
  echo "FAIL: server is not healthy."
  status=1
fi
if [ "$models" = "200" ]; then
  echo "FAIL: server accepts requests without an API key. Check the API key secret and redeploy."
  status=1
elif [ "$models" != "401" ]; then
  echo "FAIL: expected 401 from /v1/models without a key, got $models."
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "PASS: server is up and requires an API key."
fi
exit "$status"
