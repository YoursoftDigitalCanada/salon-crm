# Deploying to a shared VPS without Docker

The production compose setup (`infra/docker-compose.prod.yml`, `infra/deploy.sh`) is for a server of Salon's own. This
folder runs the same apps on a server that already hosts other sites behind nginx, using what that server has:
Postgres 16 (with pgvector), Redis, nginx + certbot and pm2. Nothing here touches the other sites' files, databases,
Redis keys, Node version or pm2 processes.

| Piece     | Where                                                                                                           |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| Code      | `/var/www/salon-crm/app` (uploaded with rsync, no git on the server)                                            |
| Settings  | `/var/www/salon-crm/shared/.env` (mode 600), linked as `app/.env`; never in git                                 |
| Node 22   | `/opt/salon-node` (the server's own Node stays as it is)                                                        |
| pnpm      | downloaded by corepack into `/var/www/salon-crm/corepack`                                                       |
| Processes | pm2: `salon-api` (port 4510), `salon-worker` (health 4520), `salon-voice` (4530), all on 127.0.0.1 behind nginx |
| Database  | `salon_crm` on the server's Postgres, roles `app_user`, `app_admin`, `app_platform`, `app_worker`               |
| Redis     | database 5 of the server's Redis, key prefix `salon`                                                            |
| nginx     | `/etc/nginx/sites-available/salon-crm`, written by `nginx-site.mjs`; one certificate for the four hosts         |

## Settings that differ from the compose setup

- `DATABASE_URL`, `DATABASE_PLATFORM_URL`, `DATABASE_WORKER_URL`: `@localhost:5432` instead of `@postgres:5432`.
- `REDIS_URL=redis://localhost:6379/5`, `API_INTERNAL_URL=http://127.0.0.1:4510`.
- `DOMAIN` unset: the four hosts (`WEB_URL`, `API_PUBLIC_URL`, `BOOKING_URL`, `VOICE_PUBLIC_URL`) can have any names.
- Migrations run as the `postgres` superuser over the local socket (`sudo -u postgres`), so no owner password is stored.

## First setup (done once)

1. Node 22: the official `linux-x64` tarball from nodejs.org, checksum checked against `SHASUMS256.txt`, unpacked
   into `/opt/salon-node`.
2. `mkdir -p /var/www/salon-crm/{app,shared}`, owned by the deploy user; `.env` in `shared/`, `ln -s ../shared/.env app/.env`.
3. DNS: an A record for each of the four hosts, pointing at the server.
4. Upload the code and run `bash infra/vps/deploy.sh` in `app/` (the GitHub Action does both).
5. `pm2 save` is run by the deploy; `pm2 startup` must already be set up on the server so pm2 comes back after a reboot.

## Every deploy

`.github/workflows/deploy-vps.yml` runs after CI passes on `main` (or by hand: Actions → Deploy to VPS → Run
workflow). It needs the four `VPS_*` repository secrets listed at the top of that file. `deploy.sh` then:
install → build (front ends get `VITE_*` from `.env`) → roles + migrations → `pm2 startOrReload` → waits for each
service's `/api/v1/ready` → nginx site (checked with `nginx -t`, the previous file put back if it fails) → smoke test.

## Known limits on this setup

- **Salons' own booking domains** (`book.glowstudio.ca`): Caddy issued their certificates on demand; nginx can't.
  Each one needs `certbot` run for it and a server block, by hand, until this is automated.
- **No separate tenant-worker**: salon exports and purges run inside `salon-api` (`TENANT_JOBS_IN_API=true`).
- **No Prometheus/Grafana** and no nightly backup cron yet: the backup needs a working object-storage bucket.
- **Shared resources**: CPU, memory and disk are shared with the other sites; each Salon process restarts above 700 MB.
