-- Canada first, India second (PLAN.md §0, review log #25): defaults for new rows. Existing salons keep their values.
-- AlterTable
ALTER TABLE "plans" ALTER COLUMN "currency" SET DEFAULT 'CAD';

-- AlterTable
ALTER TABLE "tenants" ALTER COLUMN "country" SET DEFAULT 'CA',
ALTER COLUMN "currency" SET DEFAULT 'CAD',
ALTER COLUMN "timezone" SET DEFAULT 'America/Toronto';

-- AlterTable
ALTER TABLE "platform_invoices" ALTER COLUMN "currency" SET DEFAULT 'CAD';

-- AlterTable
ALTER TABLE "branches" ALTER COLUMN "timezone" SET DEFAULT 'America/Toronto';


SELECT app_secure_all();
