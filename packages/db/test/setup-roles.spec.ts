// Phase 17 review (item 3, D68): scripts/setup-local.mjs in production: every role's password required, existing
// passwords kept unless ROTATE_ROLE_PASSWORDS=1, app_monitor only with its password. Dry runs only (SETUP_DRY_RUN=1
// reads pg_roles and changes nothing): the roles are shared by the whole Postgres server.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const SCRIPT = resolve(__dirname, "../scripts/setup-local.mjs");
const PASSWORDS = { APP_USER_PASSWORD: "u-pw", APP_ADMIN_PASSWORD: "a-pw", APP_PLATFORM_PASSWORD: "p-pw", APP_WORKER_PASSWORD: "w-pw" };
const run = (env: Record<string, string>) => {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^APP_\w+_PASSWORD$|^ROTATE_ROLE_PASSWORDS$/.test(k)));
  const r = spawnSync("node", [SCRIPT], { env: { ...base, SETUP_DATABASES: "", ...env }, encoding: "utf8", timeout: 30_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe("setup-local.mjs in production", () => {
  it("refuses to run (before connecting) unless all four role passwords are set", () => {
    const r = run({ NODE_ENV: "production", SETUP_URL: "postgresql://127.0.0.1:1/postgres", APP_USER_PASSWORD: "x" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("missing: APP_ADMIN_PASSWORD, APP_PLATFORM_PASSWORD, APP_WORKER_PASSWORD");
  });

  it("keeps existing roles' passwords; ROTATE_ROLE_PASSWORDS=1 changes them; app_monitor only with its password", () => {
    const url = process.env.TEST_OWNER_URL!;
    const keep = run({ NODE_ENV: "production", SETUP_URL: url, SETUP_DRY_RUN: "1", ...PASSWORDS });
    expect(keep.code).toBe(0);
    for (const role of ["app_user", "app_admin", "app_platform", "app_worker"]) expect(keep.out).toContain(`kept role ${role} (password unchanged`);
    expect(keep.out).not.toContain("PASSWORD '");
    expect(keep.out).not.toContain("app_monitor");
    expect(keep.out).toContain("dry run: nothing changed");
    const rotate = run({ NODE_ENV: "production", SETUP_URL: url, SETUP_DRY_RUN: "1", ROTATE_ROLE_PASSWORDS: "1", APP_MONITOR_PASSWORD: "m-pw", ...PASSWORDS });
    expect(rotate.code).toBe(0);
    expect(rotate.out).toMatch(/would run: ALTER ROLE app_user WITH .* PASSWORD '\*\*\*'/);
    expect(rotate.out).toMatch(/would run: (CREATE|ALTER) ROLE app_monitor WITH LOGIN .* PASSWORD '\*\*\*'/);
    expect(rotate.out).not.toMatch(/u-pw|m-pw/);
  });
});
