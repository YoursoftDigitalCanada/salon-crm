#!/usr/bin/env bash
# Phase 17: after-deploy smoke test (GO_LIVE.md §4). Checks every service's health and readiness, that the dashboard
# and the booking site load, and that one salon's booking page works end to end (page, its data, one day's free
# times). Read-only: it books nothing. Exit 0 = all passed.
#
#   DOMAIN=yourcrm.com SMOKE_SLUG=glow-studio infra/smoke-test.sh
#
# Each URL can be set on its own instead of DOMAIN (this is how it runs against a local stack):
#   API_URL=http://localhost:4000 WEB_URL=http://localhost:4173 BOOKING_URL=http://localhost:4174 VOICE_URL= \
#   SMOKE_SLUG=glow-studio infra/smoke-test.sh
# VOICE_URL empty skips the voice checks. SMOKE_COMPOSE="docker compose -f infra/docker-compose.prod.yml --env-file .env"
# also checks the worker's readiness inside its container (the worker has no public address). SMOKE_EXPECT_METRICS_404=1
# checks /api/v1/metrics is not public (on by default when DOMAIN is set: only Caddy hides it).
set -uo pipefail

DOMAIN="${DOMAIN:-}"
API_URL="${API_URL:-${DOMAIN:+https://api.$DOMAIN}}"
WEB_URL="${WEB_URL:-${DOMAIN:+https://app.$DOMAIN}}"
BOOKING_URL="${BOOKING_URL:-${DOMAIN:+https://book.$DOMAIN}}"
VOICE_URL="${VOICE_URL-${DOMAIN:+https://voice.$DOMAIN}}"
SMOKE_SLUG="${SMOKE_SLUG:-}"
SMOKE_COMPOSE="${SMOKE_COMPOSE:-}"
SMOKE_EXPECT_METRICS_404="${SMOKE_EXPECT_METRICS_404:-${DOMAIN:+1}}"
# A freshly started stack (or a certificate being issued) can take a moment: each check is tried this many times.
TRIES="${SMOKE_TRIES:-10}"
WAIT_S="${SMOKE_WAIT_S:-3}"

if [[ -z "$API_URL" || -z "$WEB_URL" || -z "$BOOKING_URL" ]]; then
  echo "Set DOMAIN, or API_URL, WEB_URL and BOOKING_URL" >&2
  exit 2
fi

failed=0
passed=0
body=""

# fetch URL: sets $code and $body (status 000 when nothing answered).
fetch() {
  local out
  out="$(curl -sS -L --max-time 15 -w $'\n%{http_code}' "$1" 2>/dev/null)" || true
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  [[ "$code" =~ ^[0-9]{3}$ ]] || code="000"
}

# check NAME URL STATUS [TEXT]: the URL answers STATUS and (if given) its body contains TEXT.
check() {
  local name="$1" url="$2" want="$3" text="${4:-}" i
  for ((i = 1; i <= TRIES; i++)); do
    fetch "$url"
    if [[ "$code" == "$want" && ( -z "$text" || "$body" == *"$text"* ) ]]; then
      echo "PASS  $name ($code)"
      passed=$((passed + 1))
      return 0
    fi
    ((i < TRIES)) && sleep "$WAIT_S"
  done
  echo "FAIL  $name: $url answered $code$([[ -n "$text" ]] && echo ", expected \"$text\" in the body")"
  failed=$((failed + 1))
  return 1
}

echo "Smoke test: api=$API_URL web=$WEB_URL booking=$BOOKING_URL voice=${VOICE_URL:-skipped} salon=${SMOKE_SLUG:-skipped}"

check "api alive" "$API_URL/api/v1/health" 200 '"status":"ok"'
check "api ready (postgres, redis)" "$API_URL/api/v1/ready" 200 '"status":"ok"'
if [[ -n "$VOICE_URL" ]]; then
  check "voice alive" "$VOICE_URL/api/v1/health" 200 '"status":"ok"'
  check "voice ready" "$VOICE_URL/api/v1/ready" 200 '"status":"ok"'
fi
if [[ -n "$SMOKE_COMPOSE" ]]; then
  if out="$($SMOKE_COMPOSE exec -T worker wget -qO- http://127.0.0.1:4200/api/v1/ready 2>&1)" && [[ "$out" == *'"status":"ok"'* ]]; then
    echo "PASS  worker ready"
    passed=$((passed + 1))
  else
    echo "FAIL  worker ready: $out"
    failed=$((failed + 1))
  fi
fi
if [[ "$SMOKE_EXPECT_METRICS_404" == "1" ]]; then
  check "metrics not public" "$API_URL/api/v1/metrics" 404
fi
check "dashboard loads" "$WEB_URL/" 200 '<div id="root">'

if [[ -n "$SMOKE_SLUG" ]]; then
  check "booking page loads" "$BOOKING_URL/b/$SMOKE_SLUG" 200 '<div id="root">'
  if check "salon's booking data" "$API_URL/api/v1/public/$SMOKE_SLUG" 200 "\"slug\":\"$SMOKE_SLUG\""; then
    # One day's free times for the salon's first service (needs python3 to read the JSON; skipped without it).
    if command -v python3 >/dev/null 2>&1; then
      service="$(printf '%s' "$body" | python3 -c 'import json,sys; d=json.load(sys.stdin); s=d.get("services") or []; print(s[0]["id"] if s else "")' 2>/dev/null)"
      tomorrow="$(python3 -c 'import datetime; print((datetime.date.today()+datetime.timedelta(days=1)).isoformat())')"
      if [[ -n "$service" ]]; then
        check "availability for tomorrow" "$API_URL/api/v1/public/$SMOKE_SLUG/availability?serviceIds=$service&date=$tomorrow" 200 '"slots"'
      else
        echo "SKIP  availability: the salon has no online services"
      fi
    else
      echo "SKIP  availability: python3 not found"
    fi
  fi
else
  check "booking site loads" "$BOOKING_URL/" 200 '<div id="root">'
fi

echo "Smoke test: $passed passed, $failed failed"
((failed == 0))
