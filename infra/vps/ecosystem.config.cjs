// pm2 processes for a Docker-less deploy on a shared VPS (infra/vps/README.md). Started by infra/vps/deploy.sh with
// `pm2 startOrReload infra/vps/ecosystem.config.cjs`. Each process runs on Salon's own Node 22 (/opt/salon-node), reads
// the app's .env with --env-file, and gets its port from here: the env set below wins over the file (Node never lets an
// --env-file value replace one already in the environment), so the server's other apps keep 3000/4000.
const path = require("node:path");

const APP_DIR = path.resolve(__dirname, "../..");
const NODE = process.env.SALON_NODE ?? "/opt/salon-node/bin/node";
const ENV_FILE = path.join(APP_DIR, ".env");

// As infra/docker-compose.prod.yml's x-no-ops-secrets: the running services never see the owner login, the role
// passwords or the backup key; only deploy.sh's migration step reads them.
const noOpsSecrets = {
  DATABASE_OWNER_URL: "",
  DATABASE_ADMIN_URL: "",
  POSTGRES_PASSWORD: "",
  GRAFANA_ADMIN_PASSWORD: "",
  BACKUP_ENCRYPTION_KEY: "",
  BACKUP_DATABASE_URL: "",
  APP_USER_PASSWORD: "",
  APP_ADMIN_PASSWORD: "",
  APP_PLATFORM_PASSWORD: "",
  APP_WORKER_PASSWORD: "",
  APP_MONITOR_PASSWORD: "",
};

const PORTS = { api: "4510", worker: "4520", voice: "4530" };

const service = (name, script, env, extra = {}) => ({
  name: `salon-${name}`,
  cwd: path.join(APP_DIR, "apps", name),
  script,
  interpreter: NODE,
  node_args: [`--env-file=${ENV_FILE}`],
  exec_mode: "fork",
  instances: 1,
  autorestart: true,
  max_memory_restart: "700M",
  kill_timeout: 30000,
  time: true,
  env: { ...noOpsSecrets, NODE_ENV: "production", RELEASE: process.env.RELEASE ?? "", ...env },
  ...extra,
});

module.exports = {
  apps: [
    // TENANT_JOBS_IN_API=true: salon exports and purges run inside the API (no separate tenant-worker process, to save
    // memory on a shared server).
    service("api", "dist/main.js", {
      API_PORT: PORTS.api,
      API_INTERNAL_URL: `http://127.0.0.1:${PORTS.api}`,
      TENANT_JOBS_IN_API: "true",
    }),
    service("worker", "dist/main.js", {
      WORKER_HEALTH_PORT: PORTS.worker,
      API_INTERNAL_URL: `http://127.0.0.1:${PORTS.api}`,
    }),
    // Calls in progress get two minutes to finish on a reload (compose: stop_grace_period 120s).
    service(
      "voice",
      "dist/main.js",
      { VOICE_PORT: PORTS.voice, API_INTERNAL_URL: `http://127.0.0.1:${PORTS.api}` },
      { kill_timeout: 120000 },
    ),
  ],
};
