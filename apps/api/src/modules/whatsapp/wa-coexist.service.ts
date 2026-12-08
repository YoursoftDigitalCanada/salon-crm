// What comes from the WhatsApp Business app on a coexistence number (PLAN.md §2N "coexistence onboarding"; review log
// #73). The salon keeps answering clients in the app; Meta tells us:
// - smb_message_echoes: each message the salon sent from the app. It joins the chat in the Inbox as the salon's (not
//   unread); an edit changes its words, a deletion shows it deleted. The salon is talking to that client itself, so the
//   AI and the menu stay out of that chat for a while, as when the team answers from the Inbox.
// - history: the app's past 1:1 chats (up to 180 days), in chunks, once, after we asked. Each message is kept once at
//   its own time, the client's and the salon's, without unread counts or answers; how far the copy got is shown.
// - smb_app_state_sync: the app's contacts, once, after we asked, then as they change. A contact with a number no client
//   has becomes a client (source "whatsapp_app"); nothing else of a client is changed, and no consent is assumed.
//   A contact removed in the app stays a client here.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import type { WaContactSync, WaEcho, WaHistory } from "@salon/whatsapp";
import { AuditService } from "../../common/audit.service";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { WaAiService } from "../ai/wa-ai.service";
import { type InboxCopyType, InboxService } from "../messaging/inbox.service";
import { INBOX_TYPE } from "./wa-inbound.service";
import { WhatsAppService } from "./whatsapp.service";

/** Meta's history_context.status, as the Inbox's ticks. */
const HISTORY_STATUS: Record<string, "sent" | "delivered" | "read" | "failed"> = { PENDING: "sent", SENT: "sent", DELIVERED: "delivered", READ: "read", PLAYED: "read", ERROR: "failed" };
const E164 = /^\+[1-9]\d{6,14}$/;

/** A message's type and what it carries, as the Inbox keeps WhatsApp messages. */
function shape(type: string): { type: InboxCopyType; attachments: unknown[] } {
  if (type === "text") return { type: "text", attachments: [] };
  return { type: INBOX_TYPE[type] ?? "text", attachments: [{ kind: type }] };
}

@Injectable()
export class WaCoexistService {
  private readonly log = new Logger("WaCoexist");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly wa: WhatsAppService,
    private readonly inbox: InboxService,
    private readonly ai: WaAiService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  async handle(items: Array<{ tenantId: string; item: WaEcho | WaHistory | WaContactSync }>) {
    for (const { tenantId, item } of items) {
      try {
        if (item.kind === "echo") await this.echo(tenantId, item);
        else if (item.kind === "history") await this.history(tenantId, item);
        else await this.contacts(tenantId, item);
      } catch (err) {
        this.log.warn(`WhatsApp app ${item.kind} not handled for ${tenantId}: ${String(err)}`);
      }
    }
  }

  /** A message the salon sent from the app, or an edit or deletion of one. */
  private async echo(tenantId: string, e: WaEcho) {
    if (e.type === "revoke" && e.original) return void (await this.inbox.changeWa(tenantId, e.original, null));
    if (e.type === "edit" && e.original) return void (await this.inbox.changeWa(tenantId, e.original, e.text ?? ""));
    const address = e.to ?? e.toUserId;
    if (!address) return;
    const { conversationId, added } = await this.inbox.copyWa(tenantId, address, [{ id: e.id, outbound: true, at: e.at, text: e.text, status: "sent", ...shape(e.type) }]);
    if (added) await this.ai.pause(tenantId, conversationId, { reason: "Answered in the WhatsApp Business app", by: null });
  }

  /** A chunk of the app's past chats, or the salon declining to share them. */
  private async history(tenantId: string, h: WaHistory) {
    let added = 0;
    for (const t of h.threads) {
      const address = t.wa ?? t.userId;
      if (!address || !t.messages.length) continue;
      const msgs = t.messages.map((m) => ({
        id: m.id,
        outbound: m.fromBusiness,
        at: m.at,
        text: m.text,
        status: m.fromBusiness ? (HISTORY_STATUS[m.status ?? ""] ?? "sent") : ("received" as const),
        ...shape(m.type),
      }));
      added += (await this.inbox.copyWa(tenantId, address, msgs)).added;
    }
    await this.wa.onHistoryProgress(tenantId, h, added);
  }

  /** The app's contacts: new numbers become clients. */
  private async contacts(tenantId: string, c: WaContactSync) {
    const adds = c.contacts.filter((x) => x.action === "add" && x.phone && E164.test(x.phone));
    if (!adds.length) return;
    const created = await withTenant(this.prisma, tenantId, async (tx) => {
      const ids: string[] = [];
      for (const x of adds) {
        const full = (x.name ?? "").trim();
        const first = (x.firstName ?? full.split(/\s+/)[0] ?? "").trim() || x.phone!;
        const last = full.startsWith(first) ? full.slice(first.length).trim() || null : null;
        const rows = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO clients (tenant_id, first_name, last_name, phone_e164, source)
          VALUES (${tenantId}::uuid, ${first.slice(0, 100)}, ${last?.slice(0, 100) ?? null}, ${x.phone}, 'whatsapp_app')
          ON CONFLICT (tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL AND deleted_at IS NULL DO NOTHING
          RETURNING id`;
        if (!rows[0]) continue;
        ids.push(rows[0].id);
        // A chat already with that number is now that client's.
        await tx.$executeRaw`UPDATE conversations SET client_id = ${rows[0].id}::uuid WHERE tenant_id = ${tenantId}::uuid AND channel = 'whatsapp' AND external_id = ${x.phone} AND client_id IS NULL AND deleted_at IS NULL`;
      }
      if (ids.length) await this.audit.write(tx, { tenantId, userId: null, action: "client.import", entity: "client", diff: { source: "whatsapp_app", count: ids.length } });
      return ids;
    });
    if (created.length) {
      this.realtime.toTenant(tenantId, "clients.changed", {});
      await this.wa.onContactsCopied(tenantId, created.length);
    }
  }
}
