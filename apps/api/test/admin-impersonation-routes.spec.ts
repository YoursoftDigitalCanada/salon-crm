// Phase 16 (Dev B, review fix): an impersonation token can't reach the dangerous routes. Walks every registered route
// and fails if a write under the sensitive areas (credentials, the admin panel, team and invitations, billing, payments,
// domain, integrations, WhatsApp connect, phone numbers, exports, API keys, push, staff calendar links) is not refused
// to an impersonation token, either by @NoImpersonation() or by the guard's own list. A new route in these areas must
// be marked, or this test fails.
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { ModulesContainer, Reflector } from "@nestjs/core";
import { createPrisma, type PrismaClient } from "@salon/db";
import { impersonationBlocked, NO_IMPERSONATION } from "../src/common/impersonation";
import { IS_PUBLIC } from "@salon/server-kit";
import { call, DEMO, type Harness, login, openHarness, PASSWORD, setDemoPasswords } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminId: string;

interface Route {
  method: string;
  path: string;
  name: string;
  flagged: boolean;
  isPublic: boolean;
}

const SENSITIVE = /^\/(auth|admin|me|team|members|invitations|billing|payments|domain|integrations|whatsapp\/(embedded-signup|account|catalog)|phone-numbers|api-keys|push|staff\/:[^/]+\/(ics|gcal))(\/|$)|\/exports?(\/|$)/;

/**
 * Public routes in these areas that an impersonation token never reaches as the member: provider webhooks and the
 * sign-in steps before any session exists. Each is public (no token needed), so the token adds nothing; the ones that
 * do read an optional token (invitation accept, every /auth route) are on the guard's list anyway.
 */
const PUBLIC_WEBHOOKS = /^\/payments\/webhooks\//;

function routes(): Route[] {
  const reflector = h.app.get(Reflector);
  const out: Route[] = [];
  for (const mod of h.app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as (new (...a: unknown[]) => unknown) | null;
      if (!ctrl) continue;
      const base = ([] as string[]).concat(Reflect.getMetadata(PATH_METADATA, ctrl) ?? "")[0] ?? "";
      for (const key of Object.getOwnPropertyNames(ctrl.prototype)) {
        const fn = (ctrl.prototype as Record<string, unknown>)[key];
        if (key === "constructor" || typeof fn !== "function") continue;
        const m = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        if (m === undefined) continue;
        for (const p of ([] as string[]).concat(Reflect.getMetadata(PATH_METADATA, fn) ?? "")) {
          const path = `/${[base, p].map((s) => s.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")}`;
          out.push({
            method: RequestMethod[m]!,
            path,
            name: `${ctrl.name}.${key}`,
            flagged: reflector.getAllAndOverride<boolean>(NO_IMPERSONATION, [fn, ctrl]) ?? false,
            isPublic: reflector.getAllAndOverride<boolean>(IS_PUBLIC, [fn, ctrl]) ?? false,
          });
        }
      }
    }
  }
  return out;
}

const blocked = (r: Route) => r.flagged || impersonationBlocked(r.method, `/api/v1${r.path}`);

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  platform = createPrisma({ url: process.env.TEST_PLATFORM_URL!, poolMax: 2 });
  await setDemoPasswords(h);
  const hash = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash;
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: hash } });
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  admin = (await login(h, DEMO.platformAdmin, PASSWORD)).token;
  await h.redis.del(`bf:admin:${adminId}`, `bf:admin-impersonate:${adminId}`);
});
afterAll(async () => {
  await platform?.$disconnect();
  await h?.close();
});

describe("impersonation: route coverage", () => {
  it("the walk finds the app's routes (sanity: it is really looking)", () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(300);
    expect(all).toEqual(expect.arrayContaining([expect.objectContaining({ method: "POST", path: "/invitations", name: "TeamController.invite" })]));
  });

  it("every write under the sensitive areas is refused to an impersonation token", () => {
    const missing = routes()
      .filter((r) => !["GET", "HEAD", "OPTIONS"].includes(r.method) && SENSITIVE.test(r.path))
      .filter((r) => !(r.isPublic && PUBLIC_WEBHOOKS.test(r.path)))
      .filter((r) => !blocked(r))
      .map((r) => `${r.method} ${r.path} (${r.name})`);
    expect(missing).toEqual([]);
  });

  it("every export download (read or write) is refused too", () => {
    const missing = routes()
      .filter((r) => /\/exports?(\/|$)/.test(r.path))
      .filter((r) => !blocked(r))
      .map((r) => `${r.method} ${r.path} (${r.name})`);
    expect(missing).toEqual([]);
  });

  it("over HTTP: team, alerts link, calendar links, payments, billing, domain, integrations, WhatsApp, phone numbers, exports → 403, audited", async () => {
    const r = await call(h, "POST", `/admin/tenants/${DEMO.glow.id}/impersonate`, { token: admin, body: { reason: "route coverage" } });
    expect(r.status).toBe(201);
    const tok = r.body.accessToken as string;
    // Read across RLS with the platform client (safe columns only): any staff member and any other membership.
    const staff = await platform.staff.findFirstOrThrow({ where: { tenantId: DEMO.glow.id }, select: { id: true } });
    const member = await platform.membership.findFirstOrThrow({ where: { tenantId: DEMO.glow.id }, select: { id: true } });
    const phone = "00000000-0000-4000-8000-000000000000";
    const refused: Array<[string, string, unknown?]> = [
      ["POST", "/invitations", { email: "someone@example.test", role: "receptionist" }],
      ["PATCH", `/members/${member.id}`, { role: "manager" }],
      ["DELETE", `/members/${member.id}`],
      ["POST", "/me/whatsapp-alerts/code"],
      ["POST", `/staff/${staff.id}/ics`],
      ["POST", `/staff/${staff.id}/gcal/connect`],
      ["PUT", "/payments/connection", { provider: "stripe", secretKey: "sk_test_x" }],
      ["POST", "/billing/checkout", { planCode: "pro" }],
      ["PUT", "/billing/addons", {}],
      ["PUT", "/domain", { domain: "book.example.test" }],
      ["POST", "/integrations/meta-leads", {}],
      ["POST", "/whatsapp/embedded-signup", {}],
      ["DELETE", "/whatsapp/account"],
      ["PATCH", `/phone-numbers/${phone}`, {}],
      ["POST", "/clients/export", { format: "csv" }],
      ["GET", "/inventory/export"],
      ["GET", "/reports/no-shows?format=csv"],
    ];
    for (const [m, p, body] of refused) {
      const res = await call(h, m as "GET", p, { token: tok, body });
      expect([m, p, res.status, res.body?.error?.code]).toEqual([m, p, 403, "IMPERSONATION_FORBIDDEN"]);
    }
    // Reads stay open (support needs to see the salon), including a report on screen.
    expect((await call(h, "GET", "/reports/no-shows", { token: tok })).status).toBe(200);
    expect((await call(h, "GET", "/members", { token: tok })).status).toBe(200);
    const audited = await platform.auditLog.findMany({ where: { action: "impersonation.request", entityId: r.body.impersonation.sessionId } });
    expect(audited.map((x) => x.diff)).toEqual(expect.arrayContaining([expect.objectContaining({ method: "POST", route: "/api/v1/clients/export", outcome: 403 })]));
    await call(h, "POST", "/impersonation/stop", { token: tok });
  });
});
