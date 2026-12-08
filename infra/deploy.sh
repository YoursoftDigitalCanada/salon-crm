#!/usr/bin/env bash
# Phase 17: production deploy on the VPS (GO_LIVE.md §4). Run from the repo root on the server, as a user in the
# docker group, with the server's .env in the repo root, OUTSIDE CALLING HOURS (voice calls in progress are given two
# minutes to end, then cut; GO_LIVE.md §4):
#   infra/deploy.sh                 pull, build, migrate, roll the services, smoke test
#   SKIP_PULL=1 infra/deploy.sh     deploy what is checked out (e.g. a tag you checked out yourself)
# Steps: 1 git pull (fast-forward only) → 2 build every image, tagged with the commit → 3 start Postgres and Redis →
# 4 back up the database first (when the stack already ran; labelled predeploy-<sha>) → 5 roles + migrations as
# DATABASE_OWNER_URL → 6 roll api, worker, tenant-worker, web, booking one by one, each waiting for its health check,
# and voice last → 7 Caddy: validate the new Caddyfile, then reload it → 8 smoke test → 9 record the release.
#
# Review item 8 (D67): the release running before this deploy is read from infra/.release first. If a step after the
# migrations fails (6-8), the services are rolled back to that release with the exact command printed below, and the
# script runs it. MIGRATIONS ARE NOT REVERSED: the previous release runs on the new schema (migrations are written to be
# additive; a destructive one needs its own plan). A failure before step 6 changes nothing that is running.
# Review item 1 (D64): after a passing smoke test the release is written to infra/.release (RELEASE=<sha>, git-ignored)
# and every image is also tagged :latest, so cron and every command in GO_LIVE.md use the release that passed:
#   docker compose -f infra/docker-compose.prod.yml --env-file .env --env-file infra/.release ...
set -euo pipefail

cd "$(dirname "$0")/.."
[[ -f .env ]] || { echo "No .env in $(pwd): copy .env.example and fill it in (GO_LIVE.md §4 step 1)" >&2; exit 1; }

COMPOSE=(docker compose -f infra/docker-compose.prod.yml --env-file .env)
APPS=(api worker tenant-worker web booking voice)
IMAGES=(api voice worker web booking migrate)
step() { echo; echo "==> $*"; }
envval() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }

PREVIOUS=""
if [[ -f infra/.release ]]; then PREVIOUS="$(grep -E '^RELEASE=' infra/.release | tail -1 | cut -d= -f2-)"; fi
echo "running now: ${PREVIOUS:-nothing recorded (first deploy)}"

if [[ "${SKIP_PULL:-}" != "1" ]]; then
  step "1/9 git pull"
  git pull --ff-only
fi
RELEASE="$(git rev-parse --short HEAD)"
export RELEASE
echo "release $RELEASE"

rollback_cmd() {
  echo "RELEASE=$PREVIOUS ${COMPOSE[*]} up -d --no-deps --wait --wait-timeout 300 ${APPS[*]}"
}
ROLLED=0
on_failure() {
  local code=$?
  [[ "$ROLLED" == "1" ]] || exit "$code"
  echo
  if [[ -z "$PREVIOUS" ]]; then
    echo "!! Deploy of $RELEASE failed and there is no previous release to go back to (first deploy). Fix and run again." >&2
    exit "$code"
  fi
  echo "!! Deploy of $RELEASE failed: rolling back to $PREVIOUS (migrations are NOT reversed). Running:" >&2
  echo "   $(rollback_cmd)" >&2
  RELEASE="$PREVIOUS" "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 300 "${APPS[@]}" || echo "!! The rollback itself failed: run the command above by hand (GO_LIVE.md §4)." >&2
  echo "   Caddy was not changed back: if step 7 failed, it kept serving its previous configuration." >&2
  exit "$code"
}
trap on_failure ERR

step "2/9 check the compose file and build the images"
"${COMPOSE[@]}" config --quiet
"${COMPOSE[@]}" --profile ops build api voice worker web booking migrate

step "3/9 database and Redis"
"${COMPOSE[@]}" up -d --wait postgres redis

if "${COMPOSE[@]}" ps --status running --services 2>/dev/null | grep -qx api; then
  step "4/9 backup before migrating"
  "${COMPOSE[@]}" --profile ops run --rm backup dump "predeploy-$RELEASE"
else
  step "4/9 backup skipped (first deploy: nothing to back up yet)"
fi

step "5/9 roles and migrations (as DATABASE_OWNER_URL)"
"${COMPOSE[@]}" --profile ops run --rm migrate

step "6/9 roll the services (voice last)"
ROLLED=1
for svc in "${APPS[@]}"; do
  echo "--- $svc"
  "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 300 "$svc"
done

step "7/9 proxy: validate the new Caddyfile, then reload it"
if "${COMPOSE[@]}" ps --status running --services 2>/dev/null | grep -qx caddy; then
  "${COMPOSE[@]}" exec -T caddy caddy validate --config /etc/caddy/infra/Caddyfile.prod --adapter caddyfile
  "${COMPOSE[@]}" exec -T caddy caddy reload --config /etc/caddy/infra/Caddyfile.prod --adapter caddyfile
else
  "${COMPOSE[@]}" up -d --wait caddy
fi

step "8/9 smoke test"
DOMAIN="$(envval DOMAIN)" SMOKE_SLUG="${SMOKE_SLUG:-$(envval SMOKE_SLUG)}" SMOKE_COMPOSE="${COMPOSE[*]}" infra/smoke-test.sh

step "9/9 record the release"
trap - ERR
for img in "${IMAGES[@]}"; do docker tag "salon-crm/$img:$RELEASE" "salon-crm/$img:latest"; done
printf 'RELEASE=%s\n' "$RELEASE" > infra/.release

echo
echo "Deployed $RELEASE (previous: ${PREVIOUS:-none})."
echo "Old images are kept: to go back by hand (migrations are not reversed; GO_LIVE.md §4):"
[[ -n "$PREVIOUS" ]] && echo "  $(rollback_cmd)" && echo "  then: printf 'RELEASE=%s\n' $PREVIOUS > infra/.release"
exit 0
