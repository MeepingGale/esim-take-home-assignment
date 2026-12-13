#!/bin/sh
# Clean-machine smoke test: builds and starts the whole stack (db, api with migrations + seed, web), then checks it
# through nginx. Needs only Docker and curl. Exits non-zero on any failure.
#
#   scripts/smoke.sh
#   COMPOSE_PROJECT_NAME=esim-smoke DB_PORT=15432 API_PORT=13000 WEB_PORT=18080 scripts/smoke.sh   # beside another stack
set -eu
cd "$(dirname "$0")/.."
WEB="http://localhost:${WEB_PORT:-8080}"

fail() {
  echo "smoke: FAIL: $*" >&2
  docker compose ps >&2 || true
  docker compose logs --tail 40 api >&2 || true
  exit 1
}

echo "smoke: docker compose up -d --build --wait (project ${COMPOSE_PROJECT_NAME:-$(basename "$PWD")})"
docker compose up -d --build --wait --wait-timeout 300 || fail "the stack did not become healthy"

get() { curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$WEB$1"; }

health=$(get /api/health) || fail "GET /api/health"
echo "smoke: GET /api/health -> $health"

listings=$(get /api/shop/listings) || fail "GET /api/shop/listings"
n=$(printf '%s' "$listings" | grep -o '"destinationKey"' | wc -l | tr -d ' ')
[ "$n" -eq 10 ] || fail "expected 10 website listings, got $n"
echo "smoke: GET /api/shop/listings -> $n listings"

get / | grep -q '<div id="root">' || fail "the shop page is not served"
echo "smoke: GET / -> shop page"
echo "smoke: OK ($WEB)"
