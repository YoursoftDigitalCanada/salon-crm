// Low-stock alerts (PLAN.md §2H "Low-stock alerts", §5.8, acceptance #8; review log #37). The stock ledger trigger
// writes an alert when a movement takes an active product at a branch from above its low-stock level to at or below
// it, and tells the API on commit (`pg_notify('low_stock', tenant)`). Here that becomes a job per salon, which sends
// every alert not yet sent: a bell notification and one email to each owner and manager. Phase 17 (acceptance #8):
// also one message per run on Telegram to each owner and manager who linked their own chat to the salon's Telegram bot
// (team-telegram.service.ts), and on WhatsApp to each who linked their phone to the team bot (team-bot.service.ts),
// when the salon's low_stock template is approved (Meta's rule for a message nobody has just written for). Each only
// when that person keeps low-stock alerts on.
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { messageLocale, renderTemplate, waParams } from "@salon/domain";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { Client } from "pg";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { MailService } from "../mail/mail.service";
import { mails } from "../mail/templates";
import { NotifyService } from "../messaging/notify.service";
import { TemplatesService } from "../messaging/templates.service";
import { NotifyUserService } from "../notify-user/notify-user.service";
import { WaTemplatesService } from "../whatsapp/wa-templates.service";
import { qtyText } from "./inventory.service";

const QUEUE = "inventory-low-stock";
type Job = { tenantId: string };

@Injectable()
export class LowStockService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("LowStock");
  private q?: OpenQueue<Job>;
  private listener?: Client;
  private closing = false;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly mail: MailService,
    private readonly notifier: NotifyUserService,
    private readonly notify: NotifyService,
    private readonly templates: TemplatesService,
    private readonly waTemplates: WaTemplatesService,
  ) {}

  onModuleInit() {
    this.q = openQueue<Job>(
      this.env,
      QUEUE,
      async (d) => {
        await this.deliver(d.tenantId);
      },
      this.log,
    );
    void this.listen();
  }

  async onModuleDestroy() {
    this.closing = true;
    await this.listener?.end().catch(() => undefined);
    await this.q?.close();
  }

  /** One connection listening for the trigger's word; if it drops it is opened again (alerts wait in the table). */
  private async listen() {
    if (this.closing) return;
    const c = new Client({
      connectionString: this.env.DATABASE_URL,
      application_name: "salon-api-low-stock",
    });
    c.on("notification", (m) => {
      if (m.channel === "low_stock" && m.payload) void this.kick(m.payload);
    });
    c.on("error", (err) => {
      this.log.warn(`listener: ${String(err)}`);
      this.listener = undefined;
      if (!this.closing) setTimeout(() => void this.listen(), 5000).unref();
    });
    try {
      await c.connect();
      await c.query("LISTEN low_stock");
      if (this.closing) await c.end();
      else this.listener = c;
    } catch (err) {
      this.log.warn(`listener not started: ${String(err)}`);
      if (!this.closing) setTimeout(() => void this.listen(), 5000).unref();
    }
  }

  /** Send this salon's alerts soon (alerts of one sale or delivery go out together). Never throws. */
  async kick(tenantId: string): Promise<void> {
    try {
      await this.q?.queue.add(
        "low-stock",
        { tenantId },
        { delay: 500, jobId: `low-${tenantId}-${Math.floor(Date.now() / 2000)}` },
      );
    } catch (err) {
      this.log.warn(`low-stock not queued: ${String(err)}`);
    }
  }

  /** Every alert of the salon not sent yet: a bell notification and an email to each owner and manager. */
  async deliver(tenantId: string): Promise<{ alerts: number; people: number }> {
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || 'low_stock', 0))`;
      const alerts = await tx.lowStockAlert.findMany({
        where: { tenantId, sentAt: null },
        orderBy: { createdAt: "asc" },
        include: {
          product: {
            select: { id: true, name: true, unit: true, isActive: true, deletedAt: true },
          },
          branch: { select: { name: true } },
        },
      });
      if (!alerts.length) return null;
      await tx.lowStockAlert.updateMany({
        where: { tenantId, id: { in: alerts.map((a) => a.id) } },
        data: { sentAt: new Date() },
      });
      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true, enabledModules: true },
      });
      // A product deleted or switched off since, or the module turned off: nothing to say.
      const live = tenant?.enabledModules.includes("inventory")
        ? alerts.filter((a) => a.product.isActive && !a.product.deletedAt)
        : [];
      if (!live.length) return null;
      const people = await tx.membership.findMany({
        where: { tenantId, status: "active", role: { in: ["owner", "manager"] } },
        select: { userId: true, user: { select: { email: true, name: true } } },
      });
      const items = live.map((a) => ({
        productId: a.product.id,
        product: a.product.name,
        left: `${qtyText(new Prisma.Decimal(a.qty))} ${a.product.unit}`,
        branch: a.branch.name,
        threshold: a.threshold,
      }));
      // Each owner's and manager's bell, one row per item, once this commits (Phase 14: through the notifier). Their
      // devices get ONE push for the run ("N items are low"), not one per item.
      for (const i of items)
        await this.notifier.notify(tx, {
          tenantId,
          userIds: people.map((p) => p.userId),
          type: "low_stock",
          title: `${i.product} is running low`,
          body: `${i.left} left at ${i.branch} (low at ${i.threshold})`,
          link: `/inventory/${i.productId}`,
          push: false,
        });
      if (items.length)
        await this.notifier.pushSummary(tx, {
          tenantId,
          userIds: people.map((p) => p.userId),
          type: "low_stock",
          link: items.length === 1 ? `/inventory/${items[0]!.productId}` : "/inventory",
          lowStockCount: items.length,
        });
      const chats = await this.chats(tx, tenantId, tenant!.name, alerts[0]!.id, items);
      return { salon: tenant!.name, items, people, chats };
    });
    if (!out) return { alerts: 0, people: 0 };
    for (const id of out.chats) await this.notify.kick(tenantId, id);
    for (const p of out.people) {
      if (!p.user.email) continue;
      this.mail.sendInBackground(
        mails.lowStock(this.env.APP_NAME, p.user.email, {
          name: p.user.name,
          salon: out.salon,
          items: out.items,
          link: `${this.env.WEB_URL}/inventory/orders`,
        }),
      );
    }
    return { alerts: out.items.length, people: out.people.length };
  }

  /**
   * The run's one message on Telegram and on the WhatsApp team bot to each active owner and manager who linked one and
   * keeps low-stock alerts on, in their language (else the salon's). Once per run and person (the run's first alert id).
   */
  private async chats(tx: Tx, tenantId: string, salon: string, runId: string, items: { product: string; left: string; branch: string }[]): Promise<string[]> {
    const ids: string[] = [];
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { locale: true } });
    const vars = { salon, items: items.map((i) => `${i.product} (${i.left} left, ${i.branch})`).join("; ") };
    const who = { status: "active" as const, role: { in: ["owner" as const, "manager" as const] } };
    const tg = await this.telegramOn(tx, tenantId);
    if (tg) {
      const chats = await tx.teamTelegram.findMany({ where: { tenantId, linkedAt: { not: null }, lowStock: true, membership: who }, select: { chatId: true, membershipId: true, membership: { select: { user: { select: { locale: true } } } } } });
      for (const c of chats) {
        const locale = messageLocale(c.membership.user.locale, t.locale);
        const text = await this.templates.compose(tx, tenantId, "low_stock", "telegram", locale, vars);
        const id = await this.notify.add(tx, tenantId, { event: "low_stock", channel: "telegram", recipient: c.chatId!, dedupeKey: `low_stock:${runId}:tg:${c.membershipId}`, body: text.body, link: null });
        if (id) ids.push(id);
      }
    }
    const phones = await tx.teamWhatsapp.findMany({ where: { tenantId, linkedAt: { not: null }, lowStock: true, membership: who }, select: { phoneE164: true, membershipId: true, membership: { select: { user: { select: { locale: true } } } } } });
    for (const p of phones) {
      const locale = messageLocale(p.membership.user.locale, t.locale);
      const wa = await this.waTemplates.approved(tx, tenantId, "low_stock", locale);
      if (!wa) continue;
      const id = await this.notify.add(tx, tenantId, {
        event: "low_stock",
        channel: "whatsapp",
        recipient: p.phoneE164!,
        dedupeKey: `low_stock:${runId}:wa:${p.membershipId}`,
        body: renderTemplate(wa.text, vars),
        payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
      });
      if (id) ids.push(id);
    }
    return ids;
  }

  /** Whether the salon's Telegram bot is connected (the messages go out through it). */
  private async telegramOn(tx: Tx, tenantId: string) {
    return Boolean(await tx.channelAccount.findFirst({ where: { tenantId, channel: "telegram", status: "connected", deletedAt: null }, select: { id: true } }));
  }
}
