#!/usr/bin/env bash
# Docker-less deploy on a shared VPS (infra/vps/README.md): runs ON the server, in the app folder, as a user with
# passwordless sudo. The GitHub Action (.github/workflows/deploy-vps.yml) uploads the code and then runs this; so can a
# person over SSH. Steps: Node 22 check, install, build, roles + migrations, pm2 reload, nginx site, health checks.
# The app's settings live in .env next to this repo's root (a link to ../shared/.env, never in git).
set -euo pipefail

cd "$(dirname "$0")/../.."
APP_DIR="$(pwd)"
NODE_DIR="${SALON_NODE_DIR:-/opt/salon-node}"
export PATH="$NODE_DIR/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Salon's own pnpm download, away from the user's shared ~/.cache (other apps on the server use their own).
export COREPACK_HOME="${COREPACK_HOME:-$(dirname "$(pwd)")/corepack}"
step() { echo; echo "==> $*"; }
envval() { { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
host_of() { envval "$1" | sed -E 's#^https?://##; s#/.*$##'; }

[[ -f .env ]] || { echo "No .env in $APP_DIR (link it to ../shared/.env; infra/vps/README.md)" >&2; exit 1; }
[[ -x "$NODE_DIR/bin/node" ]] || { echo "No Node 22 in $NODE_DIR (infra/vps/README.md step 1)" >&2; exit 1; }
RELEASE="${RELEASE:-$(cat .release 2>/dev/null || echo manual)}"
export RELEASE
echo "release $RELEASE, node $(node -v)"

WEB_HOST="$(host_of WEB_URL)"
API_HOST="$(host_of API_PUBLIC_URL)"
BOOKING_HOST="$(host_of BOOKING_URL)"
VOICE_HOST="$(host_of VOICE_PUBLIC_URL)"
for h in WEB_HOST API_HOST BOOKING_HOST VOICE_HOST; do
  [[ -n "${!h}" && "${!h}" != *localhost* ]] || { echo "$h is not set to a public host in .env" >&2; exit 1; }
done

step "1/7 install"
corepack pnpm install --frozen-lockfile

step "2/7 build"
# Vite reads VITE_* at build time; the front ends get them from .env (as infra/Dockerfile.static's build args).
# Only these are read (the file is not sourced: values such as MAIL_FROM=Salon CRM <…> are not shell syntax).
(
  export NODE_ENV=production
  export VITE_API_URL="$(envval VITE_API_URL)" VITE_BOOKING_HOST="$(envval VITE_BOOKING_HOST)"
  export VITE_GOOGLE_SIGNIN="$(envval VITE_GOOGLE_SIGNIN)"
  SENTRY_ENV="$(envval SENTRY_ENVIRONMENT)"
  export VITE_SENTRY_ENVIRONMENT="${SENTRY_ENV:-production}"
  corepack pnpm turbo build --filter=@salon/api... --filter=@salon/worker... --filter=@salon/voice...
  VITE_SENTRY_DSN="$(envval VITE_SENTRY_DSN_WEB)" corepack pnpm turbo build --filter=@salon/web
  VITE_SENTRY_DSN="$(envval VITE_SENTRY_DSN_BOOKING)" corepack pnpm turbo build --filter=@salon/booking
)

step "3/7 roles and migrations (as the postgres superuser, over the local socket)"
# Same as the compose migrate step: setup-local.mjs creates the four app roles (BYPASSRLS needs a superuser) and the
# database, then Prisma applies the migrations. Peer login: no owner password is stored anywhere.
OWNER_URL="postgresql://postgres@localhost/$(envval POSTGRES_DB)?host=/var/run/postgresql"
sudo -n -u postgres env NODE_ENV=production \
  APP_USER_PASSWORD="$(envval APP_USER_PASSWORD)" APP_ADMIN_PASSWORD="$(envval APP_ADMIN_PASSWORD)" \
  APP_PLATFORM_PASSWORD="$(envval APP_PLATFORM_PASSWORD)" APP_WORKER_PASSWORD="$(envval APP_WORKER_PASSWORD)" \
  SETUP_URL="postgresql://postgres@localhost/postgres?host=/var/run/postgresql" SETUP_DATABASES="$(envval POSTGRES_DB)" \
  "$NODE_DIR/bin/node" packages/db/scripts/setup-local.mjs
(cd packages/db && sudo -n -u postgres env PATH="$PATH" DATABASE_OWNER_URL="$OWNER_URL" "$NODE_DIR/bin/node" node_modules/prisma/build/index.js migrate deploy)

step "4/7 start or reload the services"
pm2 startOrReload infra/vps/ecosystem.config.cjs --update-env
pm2 save

step "5/7 wait until each service is ready"
for svc in api:4510 worker:4520 voice:4530; do
  name="${svc%%:*}"; port="${svc##*:}"; ok=0
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 3 "http://127.0.0.1:$port/api/v1/ready" >/dev/null 2>&1; then ok=1; break; fi
    sleep 3
  done
  [[ "$ok" == 1 ]] || { echo "salon-$name is not ready: pm2 logs salon-$name --lines 80" >&2; exit 1; }
  echo "salon-$name ready"
done

step "6/7 nginx site"
CERT="/etc/letsencrypt/live/$WEB_HOST/fullchain.pem"
SITE=/etc/nginx/sites-available/salon-crm
render() {
  WEB_HOST="$WEB_HOST" API_HOST="$API_HOST" BOOKING_HOST="$BOOKING_HOST" VOICE_HOST="$VOICE_HOST" \
    APP_DIR="$APP_DIR" CERT_NAME="$WEB_HOST" TLS="$1" node infra/vps/nginx-site.mjs
}
if sudo -n test -f "$CERT"; then render on > /tmp/salon-crm.nginx; else render off > /tmp/salon-crm.nginx; fi
sudo -n install -m 644 /tmp/salon-crm.nginx "$SITE.new"
sudo -n mv "$SITE" "$SITE.prev" 2>/dev/null || true
sudo -n mv "$SITE.new" "$SITE"
sudo -n ln -sfn "$SITE" /etc/nginx/sites-enabled/salon-crm
if ! sudo -n nginx -t; then
  echo "!! nginx rejected the new site: putting the previous one back (the other sites keep running)" >&2
  if sudo -n test -f "$SITE.prev"; then sudo -n mv "$SITE.prev" "$SITE"; else sudo -n rm -f "$SITE" /etc/nginx/sites-enabled/salon-crm; fi
  exit 1
fi
sudo -n systemctl reload nginx
if ! sudo -n test -f "$CERT"; then
  # First deploy: one certificate for the four hosts, through the server's existing certbot account (HTTP-01 over the
  # site just loaded). certonly leaves the nginx file alone; the re-render below turns on HTTPS.
  sudo -n certbot certonly --nginx --non-interactive --cert-name "$WEB_HOST" \
    -d "$WEB_HOST" -d "$API_HOST" -d "$BOOKING_HOST" -d "$VOICE_HOST"
  render on > /tmp/salon-crm.nginx
  sudo -n install -m 644 /tmp/salon-crm.nginx "$SITE"
  sudo -n nginx -t && sudo -n systemctl reload nginx
fi
rm -f /tmp/salon-crm.nginx

step "7/7 smoke test"
API_URL="https://$API_HOST" WEB_URL="https://$WEB_HOST" BOOKING_URL="https://$BOOKING_HOST" VOICE_URL="https://$VOICE_HOST" \
  SMOKE_EXPECT_METRICS_404=1 SMOKE_SLUG="$(envval SMOKE_SLUG)" bash infra/smoke-test.sh

echo "$RELEASE" > .release
echo; echo "deployed $RELEASE"
