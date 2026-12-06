/* Seed the two demo salons. Local dev: `pnpm --filter @salon/db seed` after `migrate:deploy`.
   SEED_ADMIN_URL connects as app_admin (BYPASSRLS), SEED_APP_URL as app_user (RLS applies). */
import { createPrisma } from "./client";
import { seedDemo } from "./seed/demo";

async function main(): Promise<void> {
  const db = process.env.SEED_DATABASE ?? "salon_crm";
  const admin = createPrisma({ url: process.env.SEED_ADMIN_URL ?? `postgresql://app_admin:app_admin_local@localhost:5432/${db}`, queryTimeoutMs: 30_000 });
  const app = createPrisma({ url: process.env.SEED_APP_URL ?? `postgresql://app_user:app_user_local@localhost:5432/${db}`, queryTimeoutMs: 30_000 });
  try {
    const ids = await seedDemo(admin, app);
    console.log(`seeded ${db}: glow-studio ${ids.glow.tenantId}, urban-edge ${ids.urban.tenantId}`);
  } finally {
    await Promise.all([admin.$disconnect(), app.$disconnect()]);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
