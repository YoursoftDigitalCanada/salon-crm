import type { PrismaClient } from "@salon/db";

/** How long the WhatsApp bot stays quiet in a chat after a hand-off or a team reply, counted from the last message. */
export const BOT_PAUSE_MS = 24 * 3_600_000;

/** Sets (or clears, with null) the bot's pause in a WhatsApp chat, making its session when it has none. */
export async function setPause(tx: { $executeRaw: PrismaClient["$executeRaw"] }, tenantId: string, conversationId: string, until: Date | null) {
  await tx.$executeRaw`
    INSERT INTO wa_sessions (tenant_id, conversation_id, client_id, bot_paused_until)
    SELECT ${tenantId}::uuid, c.id, c.client_id, ${until} FROM conversations c WHERE c.id = ${conversationId}::uuid AND c.tenant_id = ${tenantId}::uuid
    ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET bot_paused_until = EXCLUDED.bot_paused_until, updated_at = now()`;
}
