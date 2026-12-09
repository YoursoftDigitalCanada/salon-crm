import type { PrismaClient } from "../generated/client";
import type { Tx } from "./tenant";

/**
 * Find the tenant for requests that arrive without one (public booking page, custom domain, inbound call,
 * WhatsApp webhook, "manage my booking" link). Backed by SECURITY DEFINER functions that return only the id,
 * so the app role never needs to read other tenants' rows. PLAN.md §4.
 */
async function one(rows: Promise<{ id: string | null }[]>): Promise<string | null> {
  const r = await rows;
  return r[0]?.id ?? null;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;

export function tenantBySlug(prisma: PrismaClient, slug: string): Promise<string | null> {
  const s = slug.trim().toLowerCase();
  if (!SLUG_RE.test(s)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_slug(${s}) AS id`);
}

export function tenantByHost(prisma: PrismaClient, host: string): Promise<string | null> {
  const h = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!h || h.length > 253) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_host(${h}) AS id`);
}

/**
 * Let go of another salon's claim on `host` if it was never verified (PLAN.md §4 "Custom domains"): an unverified claim
 * gives no rights, so it can't block the salon that really owns the domain. A verified claim is never touched.
 */
export async function releaseUnverifiedDomain(db: PrismaClient | Tx, host: string, exceptTenantId: string): Promise<void> {
  await db.$executeRaw`SELECT app_release_unverified_domain(${host.toLowerCase()}, ${exceptTenantId}::uuid)`;
}

export function tenantByPhoneNumber(prisma: PrismaClient, e164: string): Promise<string | null> {
  if (!E164_RE.test(e164)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_phone_number(${e164}) AS id`);
}

/** The salons on a WhatsApp Business account (Meta's template webhooks name the account, not a number). */
export async function tenantsByWabaId(prisma: PrismaClient, wabaId: string): Promise<string[]> {
  if (!/^\d{5,32}$/.test(wabaId)) return [];
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT app_tenant_by_waba_id(${wabaId}) AS id`;
  return rows.map((r) => r.id);
}

export function tenantByWaPhoneId(prisma: PrismaClient, phoneNumberId: string): Promise<string | null> {
  if (!/^\d{5,32}$/.test(phoneNumberId)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_wa_phone_id(${phoneNumberId}) AS id`);
}

/** A salon on a WhatsApp number or account, and how it connected it (Phase 18C: embedded_signup, own_app…). */
export interface WaRoute {
  tenantId: string;
  connectedVia: string;
}

/** Who has this WhatsApp number (a live salon), and how it connected it: the platform hook's routing. */
export async function waRouteByPhoneId(prisma: PrismaClient, phoneNumberId: string): Promise<WaRoute | null> {
  if (!/^\d{5,32}$/.test(phoneNumberId)) return null;
  const rows = await prisma.$queryRaw<{ tenant_id: string; connected_via: string }[]>`SELECT tenant_id, connected_via FROM app_wa_route_by_phone_id(${phoneNumberId})`;
  return rows[0] ? { tenantId: rows[0].tenant_id, connectedVia: rows[0].connected_via } : null;
}

/** The live salons on a WhatsApp Business account, and how each connected. */
export async function waRoutesByWabaId(prisma: PrismaClient, wabaId: string): Promise<WaRoute[]> {
  if (!/^\d{5,32}$/.test(wabaId)) return [];
  const rows = await prisma.$queryRaw<{ tenant_id: string; connected_via: string }[]>`SELECT tenant_id, connected_via FROM app_wa_route_by_waba_id(${wabaId})`;
  return rows.map((r) => ({ tenantId: r.tenant_id, connectedVia: r.connected_via }));
}

/** The salon that connected a Facebook Page for Lead Ads (Meta's leadgen webhook names the Page; Phase 14). */
export function tenantByMetaPage(prisma: PrismaClient, pageId: string): Promise<string | null> {
  if (!/^\d{1,32}$/.test(pageId)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_meta_page(${pageId}) AS id`);
}

/** `tokenHash` is the sha256 hex of the token in the link; the raw token is never stored. */
export function tenantByManageToken(prisma: PrismaClient, tokenHash: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_manage_token(${tokenHash}) AS id`);
}

/** The salon of a stylist's calendar feed, by the sha256 hex of the token in the feed link. */
export function tenantByIcsToken(prisma: PrismaClient, tokenHash: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_ics_token(${tokenHash}) AS id`);
}

/** The salon of a stylist's Google Calendar watch channel, by the channel id we gave Google (a UUID). */
export function tenantByGcalChannel(prisma: PrismaClient, channelId: string): Promise<string | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(channelId)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_gcal_channel(${channelId}) AS id`);
}

/** Open, unexpired invitation by token hash (sha256 hex of the token in the invite link). */
export function tenantByInvitation(prisma: PrismaClient, tokenHash: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) return Promise.resolve(null);
  return one(prisma.$queryRaw`SELECT app_tenant_by_invitation(${tokenHash}) AS id`);
}

export interface MyTenant {
  tenant_id: string;
  name: string;
  slug: string;
  status: string;
  logo_url: string | null;
  role: "owner" | "manager" | "receptionist" | "staff";
  member_status: "active" | "disabled";
  joined_at: Date;
}

/** The signed-in user's salons. Call inside withUser()/withTenant(..., { userId }); returns [] without a user context. */
export function myTenants(tx: Tx | PrismaClient): Promise<MyTenant[]> {
  return tx.$queryRaw<MyTenant[]>`SELECT * FROM app_my_tenants()`;
}
