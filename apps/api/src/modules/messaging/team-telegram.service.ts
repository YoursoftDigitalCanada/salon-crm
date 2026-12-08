// A team member's own Telegram chat with the salon's Telegram bot (Phase 17, PLAN.md §13 acceptance #8: "the owner gets
// a Telegram alert" for low stock; review log #37 had it MOCKED). Linking copies Pronto's owner-chat link
// (lib/owner-chat-link.ts, MIT): the member gets a one-time link from Settings → Notifications, `t.me/<bot>?start=own_<code>`;
// Telegram sends `/start own_<code>` from their chat, and only that binds the chat. A bare /start, or a code that is
// wrong, used or run out, binds nobody. The code is hashed, works once and runs out after 15 minutes (the team bot's
// TEAM_CODE_*), and two chats racing for one code can't both win (a row lock, as the WhatsApp team bot's claim).
// What it carries today: low-stock alerts for owners and managers (low-stock.service.ts).
import { createHash, randomInt } from "node:crypto";
import { Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { messageLocale, renderTemplate, TEAM_CODE_ALPHABET, TEAM_CODE_LENGTH, TEAM_CODE_MINUTES, TEAM_TELEGRAM_REPLIES, TELEGRAM_LINK_PREFIX, telegramLinkCode } from "@salon/domain";
import { type PrismaClient, withTenant } from "@salon/db";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { ChannelsService } from "../channels/channels.service";
import { NotifyService } from "./notify.service";

/** The event the bot's answers to a link are logged under. */
export const TEAM_TELEGRAM_EVENT = "team_telegram";
const hashCode = (tenantId: string, code: string) => createHash("sha256").update(`team-telegram-link:${tenantId}:${code.toUpperCase()}`).digest("hex");

@Injectable()
export class TeamTelegramService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly channels: ChannelsService,
    private readonly notify: NotifyService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** GET /me/telegram-alerts */
  view(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.channels.account(tx, a.tenantId, "telegram");
        const row = await tx.teamTelegram.findUnique({ where: { membershipId: a.membershipId } });
        return {
          available: acct?.cfg.channel === "telegram",
          bot: acct?.cfg.channel === "telegram" ? `@${acct.cfg.username}` : null,
          linked: row?.linkedAt ? { at: row.linkedAt.toISOString() } : null,
          lowStock: row?.lowStock ?? true,
          // Low-stock alerts are the owner's and managers'.
          canLowStock: a.role === "owner" || a.role === "manager",
        };
      },
      { userId: a.userId },
    );
  }

  /** POST /me/telegram-alerts/code: a new one-time start link (any earlier one stops working). */
  code(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.channels.account(tx, a.tenantId, "telegram");
        if (acct?.cfg.channel !== "telegram") throw new ConflictException({ code: "TELEGRAM_NOT_CONNECTED", message: "Connect the salon's Telegram bot first (Settings → Channels)" });
        const code = Array.from({ length: TEAM_CODE_LENGTH }, () => TEAM_CODE_ALPHABET[randomInt(TEAM_CODE_ALPHABET.length)]).join("");
        const expiresAt = new Date(Date.now() + TEAM_CODE_MINUTES * 60_000);
        const data = { codeHash: hashCode(a.tenantId, code), codeExpiresAt: expiresAt };
        await tx.teamTelegram.upsert({ where: { membershipId: a.membershipId }, create: { tenantId: a.tenantId, membershipId: a.membershipId, ...data }, update: data });
        const start = `${TELEGRAM_LINK_PREFIX}${code}`;
        return { code, text: `/start ${start}`, expiresAt: expiresAt.toISOString(), bot: `@${acct.cfg.username}`, link: `https://t.me/${acct.cfg.username}?start=${start}` };
      },
      { userId: a.userId },
    );
  }

  /** PATCH /me/telegram-alerts */
  async prefs(a: TenantAuth, d: { lowStock?: boolean }) {
    await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => tx.teamTelegram.upsert({ where: { membershipId: a.membershipId }, create: { tenantId: a.tenantId, membershipId: a.membershipId, ...d }, update: d }),
      { userId: a.userId },
    );
    return this.view(a);
  }

  /** DELETE /me/telegram-alerts: the bot forgets the member's chat. */
  async unlink(a: TenantAuth) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const row = await tx.teamTelegram.findUnique({ where: { membershipId: a.membershipId } });
        if (!row?.linkedAt) return;
        await tx.teamTelegram.update({ where: { id: row.id }, data: { chatId: null, linkedAt: null, codeHash: null, codeExpiresAt: null } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "team_telegram.unlink", entity: "membership", entityId: a.membershipId, ip: a.ip, diff: { via: "app" } });
      },
      { userId: a.userId },
    );
    return this.view(a);
  }

  /**
   * A message to the salon's Telegram bot: handled here (true) when it is a team link (`/start own_<code>`), which never
   * reaches the Inbox. Anything else goes on as a client's message.
   */
  async onMessage(tenantId: string, m: { chatId: string; text: string; updateId: number }): Promise<boolean> {
    const code = telegramLinkCode(m.text);
    if (!code) return false;
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true } });
      const row = await tx.teamTelegram.findFirst({
        where: { tenantId, codeHash: hashCode(tenantId, code), codeExpiresAt: { gt: new Date() }, membership: { status: "active" } },
        select: { id: true, membershipId: true, membership: { select: { userId: true, user: { select: { name: true, locale: true } } } } },
      });
      if (!row) return { tenant, row: null };
      const [held] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM team_telegram WHERE id = ${row.id}::uuid AND code_hash = ${hashCode(tenantId, code)} FOR UPDATE`;
      if (!held) return { tenant, row: null };
      // The chat leaves anyone else in the salon who had it.
      await tx.teamTelegram.updateMany({ where: { tenantId, chatId: m.chatId, NOT: { id: row.id } }, data: { chatId: null, linkedAt: null } });
      await tx.teamTelegram.update({ where: { id: row.id }, data: { chatId: m.chatId, linkedAt: new Date(), codeHash: null, codeExpiresAt: null } });
      await this.audit.write(tx, { tenantId, userId: row.membership.userId, action: "team_telegram.link", entity: "membership", entityId: row.membershipId, diff: { via: "telegram" } });
      return { tenant, row };
    });
    const locale = messageLocale(out.row?.membership.user.locale, out.tenant.locale);
    const r = TEAM_TELEGRAM_REPLIES[locale];
    const body = out.row ? renderTemplate(r.linked, { name: out.row.membership.user.name?.split(" ")[0] ?? "", salon: out.tenant.name }) : r.badCode;
    if (out.row) this.realtime.toTenant(tenantId, "team_telegram.changed", { membershipId: out.row.membershipId });
    await this.notify.notify(tenantId, { event: TEAM_TELEGRAM_EVENT, channel: "telegram", recipient: m.chatId, dedupeKey: `team-telegram:${m.updateId}:${m.chatId}`, body });
    return true;
  }
}

const prefsSchema = z.object({ lowStock: z.boolean().optional() }).strict();

/** Settings → Notifications → Telegram alerts: each owner or manager links their own Telegram chat. For themselves only. */
@Controller("me/telegram-alerts")
export class TeamTelegramController {
  constructor(private readonly bot: TeamTelegramService) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.bot.view(a as TenantAuth);
  }

  @NoImpersonation()
  @Post("code")
  @HttpCode(200)
  code(@Auth() a: AuthContext) {
    return this.bot.code(a as TenantAuth);
  }

  @NoImpersonation()
  @Patch()
  prefs(@Auth() a: AuthContext, @Body(new ZodPipe(prefsSchema)) d: z.infer<typeof prefsSchema>) {
    return this.bot.prefs(a as TenantAuth, d);
  }

  @NoImpersonation()
  @Delete()
  unlink(@Auth() a: AuthContext) {
    return this.bot.unlink(a as TenantAuth);
  }
}
