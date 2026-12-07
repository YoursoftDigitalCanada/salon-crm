-- Google Calendar two-way sync per stylist (PLAN.md §C, §7 `POST /staff/:id/gcal/connect`, `/webhooks/gcal`, §9 `gcal.sync`).
-- Our bookings go to the stylist's Google calendar (event id kept on the item / class); the stylist's own Google events come
-- back as busy blocks the slot engine avoids. Google tells us about changes through a watch channel (id + secret token).
-- AlterTable
ALTER TABLE "appointment_items" ADD COLUMN     "gcal_event_id" TEXT;

-- AlterTable
ALTER TABLE "class_sessions" ADD COLUMN     "gcal_event_id" TEXT;

-- AlterTable
ALTER TABLE "staff" ADD COLUMN     "gcal_channel_expires_at" TIMESTAMPTZ(3),
ADD COLUMN     "gcal_channel_id" TEXT,
ADD COLUMN     "gcal_channel_token_hash" TEXT,
ADD COLUMN     "gcal_error" TEXT,
ADD COLUMN     "gcal_resource_id" TEXT,
ADD COLUMN     "gcal_synced_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "staff_busy_blocks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "staff_id" UUID NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'gcal',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_busy_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "staff_busy_blocks_tenant_id_idx" ON "staff_busy_blocks"("tenant_id");

-- CreateIndex
CREATE INDEX "staff_busy_blocks_tenant_id_staff_id_starts_at_idx" ON "staff_busy_blocks"("tenant_id", "staff_id", "starts_at");

-- CreateIndex
CREATE UNIQUE INDEX "staff_busy_blocks_tenant_id_id_key" ON "staff_busy_blocks"("tenant_id", "id");

-- AddForeignKey
ALTER TABLE "staff_busy_blocks" ADD CONSTRAINT "staff_busy_blocks_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "staff_busy_blocks" ADD CONSTRAINT "staff_busy_blocks_range" CHECK ("ends_at" > "starts_at");
CREATE UNIQUE INDEX "staff_gcal_channel_id_key" ON "staff"("gcal_channel_id") WHERE "gcal_channel_id" IS NOT NULL;

-- Google's change notices arrive without a salon: find it from the channel id (connected, active, not removed stylists).
CREATE OR REPLACE FUNCTION app_tenant_by_gcal_channel(p_channel_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM staff
   WHERE gcal_channel_id = p_channel_id AND gcal_refresh_token_enc IS NOT NULL AND deleted_at IS NULL AND is_active
$$;
ALTER FUNCTION app_tenant_by_gcal_channel(text) OWNER TO app_admin;
REVOKE ALL ON FUNCTION app_tenant_by_gcal_channel(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_by_gcal_channel(text) TO app_user, app_admin;

SELECT app_secure_all();
