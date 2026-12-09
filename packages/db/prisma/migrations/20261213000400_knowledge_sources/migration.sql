-- Phase 18D: owners add their own knowledge for the AI, besides what the CRM gives it: uploaded documents (PDF, Word
-- .docx, text, Markdown; the original in private storage, its text here), the salon's website (one per salon, its pages
-- here) and free-text notes. The knowledge sync turns each into knowledge documents like the CRM's. Per salon with the
-- standard row-level security (app_secure_all at the end); limits are the API's (modules/knowledge), the checks here
-- only keep the rows sane.
CREATE TABLE "knowledge_uploads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'queued',
    "error" TEXT,
    "text" TEXT,
    "chars" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_uploads_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "knowledge_uploads_kind_check" CHECK ("kind" IN ('pdf', 'docx', 'txt', 'md')),
    CONSTRAINT "knowledge_uploads_size_check" CHECK ("size_bytes" > 0 AND "size_bytes" <= 10485760),
    CONSTRAINT "knowledge_uploads_name_check" CHECK (length("file_name") BETWEEN 1 AND 255),
    CONSTRAINT "knowledge_uploads_chars_check" CHECK ("chars" >= 0)
);
CREATE INDEX "knowledge_uploads_tenant_id_idx" ON "knowledge_uploads"("tenant_id");
CREATE UNIQUE INDEX "knowledge_uploads_tenant_id_id_key" ON "knowledge_uploads"("tenant_id", "id");

CREATE TABLE "website_sources" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "site_url" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'queued',
    "error" TEXT,
    "pages_found" INTEGER NOT NULL DEFAULT 0,
    "limited" TEXT,
    "imported_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_sources_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "website_sources_url_check" CHECK (length("url") BETWEEN 1 AND 2000 AND "url" ~* '^https?://'),
    CONSTRAINT "website_sources_limited_check" CHECK ("limited" IS NULL OR "limited" IN ('pages', 'chars', 'time'))
);
CREATE INDEX "website_sources_tenant_id_idx" ON "website_sources"("tenant_id");
CREATE UNIQUE INDEX "website_sources_tenant_id_id_key" ON "website_sources"("tenant_id", "id");
-- One website per salon.
CREATE UNIQUE INDEX "website_sources_tenant_id_key" ON "website_sources"("tenant_id");

CREATE TABLE "website_pages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "website_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_pages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "website_pages_tenant_id_idx" ON "website_pages"("tenant_id");
CREATE UNIQUE INDEX "website_pages_tenant_id_id_key" ON "website_pages"("tenant_id", "id");
CREATE INDEX "website_pages_website_id_idx" ON "website_pages"("website_id");
ALTER TABLE "website_pages" ADD CONSTRAINT "website_pages_website_id_fkey" FOREIGN KEY ("website_id") REFERENCES "website_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "knowledge_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "knowledge_notes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "knowledge_notes_tenant_id_idx" ON "knowledge_notes"("tenant_id");
CREATE UNIQUE INDEX "knowledge_notes_tenant_id_id_key" ON "knowledge_notes"("tenant_id", "id");

SELECT app_secure_all();
