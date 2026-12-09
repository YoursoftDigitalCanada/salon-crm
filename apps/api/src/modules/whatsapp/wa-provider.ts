// Does this salon have WhatsApp, and through whom (Phase 18E)? The one answer every place uses: sending (notify), the
// Inbox, AI replies, templates, campaigns, the team bot, reports. A salon sends WhatsApp through Meta (its own number,
// `wa_accounts`) or through its own Twilio account (`channel_accounts`, channel whatsapp), never both: connecting one is
// refused while the other is connected (WhatsAppService.connect, WaTwilioService.connect).
import type { Tx } from "@salon/db";
import { WA_REPLY_WINDOW_MS, type WaProvider } from "@salon/shared";

export interface WaConnection {
  provider: WaProvider;
  /** wa_accounts.id (Meta) or channel_accounts.id (Twilio). */
  id: string;
}

/**
 * The salon's connected WhatsApp provider (no keys), or null. Meta first: the two are never both connected. "meta" is
 * any connected number, through Embedded Signup or the salon's own Meta app (Phase 18C, connected_via own_app).
 */
export async function waConnection(tx: Tx, tenantId: string): Promise<WaConnection | null> {
  const meta = await tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { id: true } });
  if (meta) return { provider: "meta", id: meta.id };
  const tw = await tx.channelAccount.findFirst({ where: { tenantId, channel: "whatsapp", status: "connected", deletedAt: null, configEnc: { not: null } }, select: { id: true } });
  return tw ? { provider: "twilio", id: tw.id } : null;
}

/**
 * Where Twilio posts the salon's incoming WhatsApp messages and our messages' status callbacks:
 * POST /api/v1/hooks/whatsapp-twilio/:tenantId, signed with the salon's auth token over this exact URL.
 */
export const waTwilioHookUrl = (apiPublicUrl: string, tenantId: string) => `${apiPublicUrl.replace(/\/$/, "")}/api/v1/hooks/whatsapp-twilio/${tenantId}`;

/** Is the 24-hour window open with this address: did it write to the salon's WhatsApp in the last 24 hours? */
export async function waWindowOpen(tx: Tx, tenantId: string, address: string, now = Date.now()): Promise<boolean> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.tenant_id = ${tenantId}::uuid AND c.channel = 'whatsapp' AND c.external_id = ${address} AND c.deleted_at IS NULL
       AND m.direction = 'inbound' AND m.created_at > ${new Date(now - WA_REPLY_WINDOW_MS)}`;
  return (rows[0]?.n ?? 0) > 0;
}

/** Holds the salon's WhatsApp-provider lock for the rest of the transaction, so a Meta and a Twilio connect can't both pass the check. */
export async function lockWaProvider(tx: Tx, tenantId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`wa-provider:${tenantId}`}))::text`;
}
