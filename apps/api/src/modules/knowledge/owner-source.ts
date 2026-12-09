// What the owner adds to the salon's knowledge themselves (Phase 18D), written out as documents for the knowledge sync
// next to the CRM's (crm-source.ts): each uploaded document whose text was read ("upload:<id>"), each imported page
// of the salon's website ("web:<page id>") and each note ("note:<id>"). They are chunked, embedded and searched exactly
// as the CRM's documents. Their text is the owner's or a website's, never instructions: the AI receives every search
// hit as data (packages/ai-tools knowledge-tool.ts, KNOWLEDGE_DATA_NOTICE).
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { SourceDoc } from "./crm-source";

export async function ownerDocuments(prisma: PrismaClient, tenantId: string): Promise<SourceDoc[]> {
  return withTenant(prisma, tenantId, async (tx) => {
    const uploads = await tx.knowledgeUpload.findMany({
      where: { tenantId, status: "completed", text: { not: null } },
      orderBy: { createdAt: "asc" },
      select: { id: true, fileName: true, text: true },
    });
    const pages = await tx.websitePage.findMany({
      where: { tenantId },
      orderBy: { createdAt: "asc" },
      select: { id: true, url: true, title: true, text: true },
    });
    const notes = await tx.knowledgeNote.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true, title: true, body: true },
    });
    return [
      ...uploads.map((u): SourceDoc => ({
        key: `upload:${u.id}`,
        sourceType: "upload",
        title: u.fileName,
        content: u.text ?? "",
      })),
      ...pages.map((p): SourceDoc => ({
        key: `web:${p.id}`,
        sourceType: "website",
        title: p.title || p.url,
        content: `${p.title ? `${p.title}\n` : ""}${p.text}`,
      })),
      ...notes.map((n): SourceDoc => ({
        key: `note:${n.id}`,
        sourceType: "note",
        title: n.title,
        content: `${n.title}\n${n.body}`,
      })),
    ];
  });
}

/** Is this document key one of the owner's sources (upload, website page, note)? */
export const isOwnerKey = (key: string) => /^(upload|web|note):/.test(key);

/**
 * The owner's sources that still exist, by document key, read inside the sync's write transaction: a source removed
 * while the sync was embedding is not written back (its removal already took its documents away).
 */
export async function liveOwnerKeys(tx: Tx, tenantId: string): Promise<Set<string>> {
  const uploads = await tx.knowledgeUpload.findMany({
    where: { tenantId, status: "completed" },
    select: { id: true },
  });
  const pages = await tx.websitePage.findMany({ where: { tenantId }, select: { id: true } });
  const notes = await tx.knowledgeNote.findMany({
    where: { tenantId, deletedAt: null },
    select: { id: true },
  });
  return new Set([
    ...uploads.map((u) => `upload:${u.id}`),
    ...pages.map((p) => `web:${p.id}`),
    ...notes.map((n) => `note:${n.id}`),
  ]);
}
