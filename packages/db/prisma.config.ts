import { defineConfig } from "prisma/config";

// Migrations run as the database owner (superuser locally, the owner role in production), never as app_user.
const url = process.env.DATABASE_OWNER_URL ?? "postgresql://localhost:5432/salon_crm";

export default defineConfig({
  schema: "prisma/schema",
  migrations: { path: "prisma/migrations" },
  datasource: { url },
});
