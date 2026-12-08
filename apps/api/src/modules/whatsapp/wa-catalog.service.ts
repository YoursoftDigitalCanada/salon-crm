// The salon's WhatsApp catalog and the orders clients send from it (PLAN.md §2I "Catalog: sync products/services into
// the WhatsApp catalog; customers order retail products in chat → POS sale"; review log #72).
// - The salon makes a catalog in Meta's Commerce Manager and connects it to its WhatsApp account in WhatsApp Manager
//   (Meta has no API for that step), then gives us the catalog's id. We check it with Meta, show the catalog and cart on
//   the number (whatsapp_commerce_settings) and keep its items in step with ours (items_batch): retail products with a
//   price, as "in stock" or "out of stock" by the branches' stock, and online-bookable services, as "available for
//   order", each linking to the booking page. Every hour, on "Sync now", and when the catalog is set. Only changes are
//   sent (we remember what Meta has), and items no longer sold are removed. Meta needs a picture for every item: the
//   item's own, else the salon's logo; an item with neither is listed for the salon to fix, not sent.
// - An order (the `order` webhook message) is taken once per Meta message id. Its products become an open POS sale for
//   the client (found by their WhatsApp number, or added), at our own prices: Meta's item_price is kept on the order
//   for the record only (its units aren't stated in Meta's docs). The client gets an answer with the total and, when the
//   salon takes online payments, a "Pay balance" link; services in the cart get the booking link instead. The order
//   shows in the Inbox and on Settings → Channels → WhatsApp; the till finds the sale with its other open sales.
import { BadRequestException, ConflictException, HttpException, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ChannelError } from "@salon/channels";
import { PG, pgErrorCode, Prisma, type PrismaClient, withTenant } from "@salon/db";
import { messageLocale, parseWaRetailerId, renderTemplate, WA_ORDER_REPLIES, waRetailerId } from "@salon/domain";
import { WA_CATALOG_BATCH_MAX, waCatalogBatch, waCatalogInfo, waCatalogItem, type WaCatalogItem, waCatalogPrice, type WaCatalogRequest, waCommerceSettings, type WaIncoming } from "@salon/whatsapp";
import { createHash } from "node:crypto";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { InboxService } from "../messaging/inbox.service";
import { NotifyService } from "../messaging/notify.service";
import { PayLinksService } from "../payments/pay-links.service";
import { SalesService } from "../sales/sales.service";
import { WhatsAppService } from "./whatsapp.service";

const QUEUE = "wa-catalog";
const EVERY_MS = 60 * 60_000;
/** The free-text answers' event (as the other answers to what a client sends). */
const REPLY_EVENT = "whatsapp_reply";
const system = (tenantId: string) => ({ userId: "", sessionId: "", tenantId, membershipId: "", role: "owner", perms: [], staffId: null, modules: [], ip: "" }) as unknown as TenantAuth;
const hashOf = (i: WaCatalogItem) => createHash("sha1").update(JSON.stringify(i)).digest("hex").slice(0, 16);
const isUrl = (u: string | null | undefined): u is string => !!u && /^https?:\/\/\S+$/.test(u);

export interface WaCatalogProblem {
  retailerId: string;
  name: string;
  /** "photo": no picture of its own and no logo; "meta": Meta refused it (its words in `message`). */
  kind: "photo" | "meta";
  message: string | null;
}
export interface WaOrderLine {
  retailerId: string;
  quantity: number;
  /** As Meta sent it (units not stated by Meta). */
  price: number | null;
  currency: string | null;
  name: string | null;
  kind: "product" | "service" | null;
}
export interface WaCatalogView {
  catalogId: string | null;
  syncedAt: string | null;
  items: number;
  problems: WaCatalogProblem[];
  orders: Array<{ id: string; at: string; client: { id: string; name: string } | null; status: string; reason: string | null; saleId: string | null; total: string | null; lines: WaOrderLine[] }>;
}

@Injectable()
export class WaCatalogService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("WaCatalog");
  private q?: OpenQueue<Record<string, never>>;
  private stopping = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly wa: WhatsAppService,
    private readonly channels: ChannelsService,
    private readonly sales: SalesService,
    private readonly payLinks: PayLinksService,
    private readonly notify: NotifyService,
    private readonly inbox: InboxService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Record<string, never>>(this.env, QUEUE, () => this.syncAll().then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("wa-catalog-sync", { every: EVERY_MS }, { name: "sync", data: {} });
    } catch (err) {
      this.log.warn(`WhatsApp catalog sync not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    // As WaCostsService: closing the queue waits for the running sync, so it stops at the next salon instead of going on.
    this.stopping = true;
    await this.q?.close();
  }

  /* ---------------- settings ---------------- */

  /** GET /whatsapp/catalog */
  async view(a: TenantAuth): Promise<WaCatalogView> {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await tx.waAccount.findFirst({ where: { tenantId: a.tenantId, status: "connected", deletedAt: null }, select: { catalogId: true, catalogItems: true, catalogSyncedAt: true, catalogProblems: true } });
        const orders = await tx.waOrder.findMany({
          where: { tenantId: a.tenantId },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { id: true, createdAt: true, status: true, reason: true, saleId: true, items: true, client: { select: { id: true, firstName: true, lastName: true } }, sale: { select: { total: true } } },
        });
        return {
          catalogId: acct?.catalogId ?? null,
          syncedAt: acct?.catalogSyncedAt?.toISOString() ?? null,
          items: Object.keys((acct?.catalogItems ?? {}) as Record<string, string>).length,
          problems: ((acct?.catalogProblems ?? []) as unknown as WaCatalogProblem[]).slice(0, 50),
          orders: orders.map((o) => ({
            id: o.id,
            at: o.createdAt.toISOString(),
            client: o.client ? { id: o.client.id, name: [o.client.firstName, o.client.lastName].filter(Boolean).join(" ") } : null,
            status: o.status,
            reason: o.reason,
            saleId: o.saleId,
            total: o.sale ? o.sale.total.toFixed(2) : null,
            lines: o.items as unknown as WaOrderLine[],
          })),
        };
      },
      { userId: a.userId },
    );
  }

  /** PUT /whatsapp/catalog: the catalog connected in WhatsApp Manager. Checked with Meta, shown on the number, filled. */
  async connect(a: TenantAuth, catalogId: string): Promise<WaCatalogView> {
    const acct = await this.wa.account(a.tenantId);
    if (!acct) throw new ConflictException({ code: "WHATSAPP_NOT_CONNECTED", message: "Connect WhatsApp first" });
    try {
      await waCatalogInfo(this.channels.fetch, acct.accessToken, catalogId);
    } catch (err) {
      if (!(err instanceof ChannelError)) throw err;
      const message = `Meta doesn't know this catalog, or hasn't shared it with your WhatsApp account (${err.message}). Connect it in WhatsApp Manager → Catalog first.`;
      throw new BadRequestException({ code: "CATALOG_NOT_FOUND", message, fields: { catalogId: [message] } });
    }
    await waCommerceSettings(this.channels.fetch, acct.accessToken, acct.phoneNumberId, true);
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const before = await tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { catalogId: true } });
        // Another catalog: what we sent the old one isn't in this one.
        await tx.waAccount.update({ where: { id: acct.id }, data: { catalogId, ...(before.catalogId !== catalogId ? { catalogItems: {}, catalogProblems: [], catalogSyncedAt: null } : {}) } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.catalog.set", entity: "wa_account", entityId: acct.id, ip: a.ip, diff: { catalogId: { from: before.catalogId, to: catalogId } } });
      },
      { userId: a.userId },
    );
    await this.sync(a.tenantId);
    return this.view(a);
  }

  /** DELETE /whatsapp/catalog: our items come out of the catalog and it is hidden on the number (the catalog stays the salon's). */
  async disconnect(a: TenantAuth): Promise<WaCatalogView> {
    const acct = await this.wa.account(a.tenantId);
    if (!acct) throw new ConflictException({ code: "WHATSAPP_NOT_CONNECTED", message: "Connect WhatsApp first" });
    const row = await withTenant(this.prisma, a.tenantId, (tx) => tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { catalogId: true, catalogItems: true } }));
    if (row.catalogId) {
      try {
        const ids = Object.keys(row.catalogItems as Record<string, string>);
        for (let i = 0; i < ids.length; i += WA_CATALOG_BATCH_MAX)
          await waCatalogBatch(this.channels.fetch, acct.accessToken, row.catalogId, ids.slice(i, i + WA_CATALOG_BATCH_MAX).map((id) => ({ method: "DELETE", data: { id } })));
        await waCommerceSettings(this.channels.fetch, acct.accessToken, acct.phoneNumberId, false);
      } catch (err) {
        // Meta not answering: we forget the catalog anyway; WhatsApp Manager can tidy it.
        this.log.warn(`WhatsApp catalog not cleared for ${a.tenantId}: ${String(err)}`);
      }
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.waAccount.update({ where: { id: acct.id }, data: { catalogId: null, catalogItems: {}, catalogProblems: [], catalogSyncedAt: null } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.catalog.remove", entity: "wa_account", entityId: acct.id, ip: a.ip, diff: { catalogId: row.catalogId } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /** POST /whatsapp/catalog/sync */
  async syncNow(a: TenantAuth): Promise<WaCatalogView> {
    try {
      if (!(await this.sync(a.tenantId))) throw new ConflictException({ code: "CATALOG_NOT_SET", message: "Add your catalog first" });
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.log.warn(`WhatsApp catalog sync failed for ${a.tenantId}: ${String(err)}`);
      throw new ConflictException({ code: "CATALOG_SYNC_FAILED", message: "Meta didn't take the changes just now. Try again in a few minutes." });
    }
    return this.view(a);
  }

  /* ---------------- keeping the catalog in step ---------------- */

  /** Every hour: each salon with a catalog. One failing doesn't stop the rest. */
  async syncAll(): Promise<{ synced: number }> {
    const tenants = await this.prisma.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM app_wa_cost_tenants()`;
    let synced = 0;
    for (const t of tenants) {
      if (this.stopping) break;
      try {
        if (await this.sync(t.tenant_id)) synced++;
      } catch (err) {
        this.log.warn(`WhatsApp catalog not synced for ${t.tenant_id}: ${String(err)}`);
      }
    }
    return { synced };
  }

  /** What the catalog should hold now, and the items that can't go (no picture). */
  private async wanted(tenantId: string) {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, currency: true, logoUrl: true } });
      const link = `${this.env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}`;
      const products = await tx.product.findMany({
        where: { tenantId, isRetail: true, isActive: true, deletedAt: null, sellPrice: { gt: 0 } },
        select: { id: true, name: true, brand: true, sellPrice: true, photoUrl: true, stockLevels: { select: { qty: true } } },
        orderBy: { name: "asc" },
      });
      const services = await tx.service.findMany({
        where: { tenantId, isActive: true, deletedAt: null, onlineBookable: true, price: { gt: 0 } },
        select: { id: true, name: true, description: true, price: true, imageUrl: true },
        orderBy: { name: "asc" },
      });
      const items: WaCatalogItem[] = [];
      const problems: WaCatalogProblem[] = [];
      const logo = isUrl(t.logoUrl) ? t.logoUrl : null;
      for (const p of products) {
        const id = waRetailerId("product", p.id);
        const image = isUrl(p.photoUrl) ? p.photoUrl : logo;
        if (!image) {
          problems.push({ retailerId: id, name: p.name, kind: "photo", message: null });
          continue;
        }
        const stock = p.stockLevels.reduce((s, l) => s + Number(l.qty), 0);
        items.push(waCatalogItem({ id, title: p.name, description: p.brand ? `${p.name} by ${p.brand}` : p.name, availability: stock > 0 ? "in stock" : "out of stock", brand: p.brand || t.name, link, image, price: waCatalogPrice(p.sellPrice.toString(), t.currency) }));
      }
      for (const s of services) {
        const id = waRetailerId("service", s.id);
        const image = isUrl(s.imageUrl) ? s.imageUrl : logo;
        if (!image) {
          problems.push({ retailerId: id, name: s.name, kind: "photo", message: null });
          continue;
        }
        items.push(waCatalogItem({ id, title: s.name, description: s.description || s.name, availability: "available for order", brand: t.name, link, image, price: waCatalogPrice(s.price.toString(), t.currency) }));
      }
      return { items, problems, names: new Map([...products.map((p) => [waRetailerId("product", p.id), p.name] as const), ...services.map((s) => [waRetailerId("service", s.id), s.name] as const)]) };
    });
  }

  /** One salon: only what changed goes to Meta; items it refused are tried again next time. False: no catalog set. */
  async sync(tenantId: string): Promise<boolean> {
    const acct = await this.wa.account(tenantId);
    if (!acct) return false;
    const row = await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { catalogId: true, catalogItems: true } }));
    if (!row.catalogId) return false;
    const had = row.catalogItems as Record<string, string>;
    const { items, problems, names } = await this.wanted(tenantId);
    const now: Record<string, string> = {};
    const requests: WaCatalogRequest[] = [];
    for (const i of items) {
      const h = hashOf(i);
      now[i.id] = h;
      if (had[i.id] !== h) requests.push({ method: "UPDATE", data: i });
    }
    for (const id of Object.keys(had)) if (!(id in now)) requests.push({ method: "DELETE", data: { id } });
    const refused = new Map<string, string>();
    for (let i = 0; i < requests.length; i += WA_CATALOG_BATCH_MAX) {
      const r = await waCatalogBatch(this.channels.fetch, acct.accessToken, row.catalogId, requests.slice(i, i + WA_CATALOG_BATCH_MAX));
      for (const e of r.errors) refused.set(e.retailerId, refused.has(e.retailerId) ? `${refused.get(e.retailerId)}; ${e.message}` : e.message);
    }
    for (const [id, message] of refused) {
      delete now[id];
      problems.push({ retailerId: id, name: names.get(id) ?? id, kind: "meta", message: message.slice(0, 300) });
    }
    await withTenant(this.prisma, tenantId, (tx) =>
      tx.waAccount.update({ where: { id: acct.id }, data: { catalogItems: now, catalogProblems: problems as unknown as Prisma.InputJsonValue, catalogSyncedAt: new Date() } }),
    );
    this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
    return true;
  }

  /* ---------------- orders ---------------- */

  /** Finds the client by their WhatsApp number, or adds them under their WhatsApp name. */
  private async clientFor(tenantId: string, phone: string, name: string | null) {
    const find = () => withTenant(this.prisma, tenantId, (tx) => tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true, firstName: true, locale: true } }));
    const found = await find();
    if (found) return found;
    const [firstName, ...rest] = (name ?? "").trim().split(/\s+/);
    try {
      return await withTenant(this.prisma, tenantId, async (tx) => {
        const c = await tx.client.create({ data: { tenantId, firstName: (firstName || "WhatsApp").slice(0, 80), lastName: rest.join(" ").slice(0, 80) || null, phoneE164: phone, source: "whatsapp order" }, select: { id: true, firstName: true, locale: true } });
        await this.audit.write(tx, { tenantId, userId: null, action: "client.create", entity: "client", entityId: c.id, diff: { source: "whatsapp order" } });
        return c;
      });
    } catch (err) {
      // The same number writing twice at once: one client.
      if (pgErrorCode(err) !== PG.uniqueViolation) throw err;
      const again = await find();
      if (!again) throw err;
      return again;
    }
  }

  /** Meta's `order` message. Never throws for the client's sake: whatever happens, they get an answer. */
  async order(tenantId: string, m: WaIncoming): Promise<void> {
    const o = m.order;
    if (!o) return;
    const acct = await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { catalogId: true } }));
    const t = await withTenant(this.prisma, tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, currency: true, locale: true } }));
    // What each line is, by our retailer ids.
    const refs = o.items.map((i) => ({ ...i, ref: parseWaRetailerId(i.retailerId) }));
    const { products, services } = await withTenant(this.prisma, tenantId, async (tx) => ({
      products: await tx.product.findMany({
        where: { tenantId, id: { in: refs.filter((r) => r.ref?.kind === "product").map((r) => r.ref!.id) } },
        select: { id: true, name: true, isRetail: true, isActive: true, deletedAt: true, sellPrice: true },
      }),
      services: await tx.service.findMany({ where: { tenantId, id: { in: refs.filter((r) => r.ref?.kind === "service").map((r) => r.ref!.id) } }, select: { id: true, name: true } }),
    }));
    const lines: WaOrderLine[] = refs.map((r) => ({
      retailerId: r.retailerId,
      quantity: r.quantity,
      price: r.price,
      currency: r.currency,
      kind: r.ref?.kind ?? null,
      name: (r.ref?.kind === "product" ? products.find((p) => p.id === r.ref!.id)?.name : r.ref?.kind === "service" ? services.find((s) => s.id === r.ref!.id)?.name : null) ?? null,
    }));
    // Once per Meta message: a webhook Meta sends again finds the row.
    const made = await withTenant(this.prisma, tenantId, (tx) =>
      tx.waOrder.createMany({ data: [{ tenantId, providerMessageId: m.id, catalogId: o.catalogId, items: lines as unknown as Prisma.InputJsonValue, text: o.text?.slice(0, 1000) ?? null }], skipDuplicates: true }),
    );
    if (!made.count) return;
    const setOrder = (data: Prisma.WaOrderUpdateManyMutationInput & { clientId?: string; saleId?: string }) =>
      withTenant(this.prisma, tenantId, (tx) => tx.waOrder.updateMany({ where: { tenantId, providerMessageId: m.id }, data }));

    // For the team: the order in the client's chat.
    const words = lines.map((l) => `${l.quantity} × ${l.name ?? l.retailerId}`).join(", ");
    const address = m.from ?? m.userId;
    if (address) await this.inbox.receive(tenantId, "whatsapp", { externalId: address, name: m.name, text: `🛒 ${words}${o.text ? `\n${o.text}` : ""}`, providerId: m.id, type: "text", attachments: [] }, m.at);

    const fail = async (reason: string) => {
      await setOrder({ status: "failed", reason });
      this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
    };
    // Only a client we can write back to by number gets a sale (a hidden number can't be matched to a client).
    if (!m.from) return fail("The client's WhatsApp number is hidden");
    const client = await this.clientFor(tenantId, m.from, m.name);
    await setOrder({ clientId: client.id });
    const locale = messageLocale(client.locale, t.locale);
    const r = WA_ORDER_REPLIES[locale];
    const reply = (body: string) => this.notify.notify(tenantId, { event: REPLY_EVENT, channel: "whatsapp", recipient: m.from!, dedupeKey: `wa-order:${m.id}`, body, clientId: client.id });
    const bookingLink = `${this.env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}`;
    const vars = { first_name: client.firstName, salon: t.name };

    if (acct?.catalogId !== o.catalogId) {
      await fail("The order came from a catalog that isn't this salon's");
      await reply(renderTemplate(r.failed, vars));
      return;
    }
    const sellable = refs.filter((x) => x.ref?.kind === "product" && products.some((p) => p.id === x.ref!.id && p.isRetail && p.isActive && !p.deletedAt && Number(p.sellPrice) > 0));
    const missing = lines.filter((l, i) => l.kind !== "service" && !sellable.includes(refs[i]!));
    const hasServices = lines.some((l) => l.kind === "service");
    if (!sellable.length) {
      await fail(hasServices ? "Only services: answered with the booking link" : "Nothing in the order is sold any more");
      await reply(renderTemplate(hasServices ? r.services : r.failed, { ...vars, link: bookingLink }));
      return;
    }
    // Our prices, our taxes: the till's own sale, left open for payment.
    let sale;
    try {
      // One line per product (the same product twice in a cart adds up).
      const qty = new Map<string, number>();
      for (const x of sellable) qty.set(x.ref!.id, Math.min(999, (qty.get(x.ref!.id) ?? 0) + x.quantity));
      sale = await this.sales.create(system(tenantId), {
        clientId: client.id,
        items: [...qty].map(([refId, n]) => ({ type: "product" as const, refId, qty: n })),
        payments: [],
        note: `WhatsApp order${o.text ? `: ${o.text}` : ""}`.slice(0, 500),
      });
    } catch (err) {
      this.log.warn(`WhatsApp order ${m.id} not made a sale: ${String(err)}`);
      await fail(err instanceof HttpException ? String((err.getResponse() as { message?: string }).message ?? err.message).slice(0, 300) : "The sale couldn't be made");
      await reply(renderTemplate(r.failed, vars));
      return;
    }
    await setOrder({ status: "sale", saleId: sale.id, reason: null });
    let link: string | null = null;
    try {
      link = (await this.payLinks.create(system(tenantId), sale.id, {})).url;
    } catch (err) {
      // No online payments (or the provider is down): they pay at the salon.
      if (!(err instanceof HttpException)) this.log.warn(`WhatsApp order ${m.id}: no pay link: ${String(err)}`);
    }
    const money = (v: string | number) => new Intl.NumberFormat(locale === "hi" ? "hi-IN" : locale, { style: "currency", currency: t.currency }).format(Number(v));
    const itemLines = sale.items.map((i) => `${Number(i.qty)} × ${i.name} — ${money(i.total)}`).join("\n");
    const parts = [renderTemplate(r.received, { ...vars, items: itemLines, total: money(sale.total) }), link ? renderTemplate(r.payHere, { link }) : r.payAtSalon];
    const notSold = missing.map((l) => l.name ?? l.retailerId);
    if (notSold.length) parts.push(renderTemplate(r.missing, { items: notSold.join(", ") }));
    if (hasServices) parts.push(renderTemplate(r.services, { ...vars, link: bookingLink }));
    await reply(parts.join("\n\n"));
    this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
  }
}
