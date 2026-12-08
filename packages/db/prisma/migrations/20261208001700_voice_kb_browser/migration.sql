-- Phase 12 (PLAN.md §5.11, review log #74 steps 5 and 6). The knowledge base's embeddings, as the AI calling agent
-- keeps them (its knowledge_embeddings: one per chunk, the model that made it, 1536 dimensions, an HNSW cosine
-- index; migrations 20260609050000_realtime_latency_architecture), on pgvector (review log #19). And the browser test
-- call: a call from the dashboard is saved like a phone call, with "browser" as its provider.
CREATE EXTENSION IF NOT EXISTS vector;

ALTER TYPE "PhoneProvider" ADD VALUE IF NOT EXISTS 'browser';

CREATE TABLE "knowledge_embeddings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "chunk_id" UUID NOT NULL,
    "model" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "embedding" vector(1536) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "knowledge_embeddings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "knowledge_embeddings_chunk_id_key" ON "knowledge_embeddings"("chunk_id");
CREATE UNIQUE INDEX "knowledge_embeddings_tenant_id_id_key" ON "knowledge_embeddings"("tenant_id", "id");
CREATE INDEX "knowledge_embeddings_tenant_id_model_idx" ON "knowledge_embeddings"("tenant_id", "model");
CREATE INDEX "knowledge_embeddings_embedding_hnsw_idx" ON "knowledge_embeddings" USING hnsw ("embedding" vector_cosine_ops);
ALTER TABLE "knowledge_embeddings" ADD CONSTRAINT "knowledge_embeddings_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "knowledge_chunks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

SELECT app_secure_all();
