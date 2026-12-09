// Tenant isolation through the real app_user role: the guarantee every later API test relies on.
import { createHash } from "node:crypto";
import { createPrisma } from "../src/client";
import { PG } from "../src/errors";
import { myTenants, releaseUnverifiedDomain, tenantByHost, tenantByInvitation, tenantByManageToken, tenantByPhoneNumber, tenantBySlug, tenantByWaPhoneId } from "../src/lookups";
import { DEMO } from "../src/seed/demo";
import { assertTenantId, InvalidTenantError, withTenant, withUser } from "../src/tenant";
import { closeHarness, expectPgError, openHarness, PLATFORM_TABLES, tenantColumnTables, type Harness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => closeHarness(h));

const A = DEMO.glow.id;
const B = DEMO.urban.id;

describe("withTenant", () => {
  it("sees only its own rows in every tenant table", async () => {
    const tables = (await tenantColumnTables(h.owner)).filter((t) => !PLATFORM_TABLES.includes(t));
    for (const tid of [A, B]) {
      const leaks = await withTenant(h.app, tid, async (tx) => {
        const out: string[] = [];
        for (const t of tables) {
          const r = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id <> $1::uuid`, tid);
          if (r[0]!.n > 0) out.push(t);
        }
        return out;
      }, { timeout: 60_000 });
      expect(leaks).toEqual([]);
    }
  });

  it("sees the seeded data of its own tenant", async () => {
    const counts = await withTenant(h.app, A, async (tx) => ({
      clients: await tx.client.count(),
      staff: await tx.staff.count(),
      services: await tx.service.count(),
      tenants: await tx.tenant.findMany({ select: { slug: true } }),
    }));
    expect(counts).toEqual({ clients: 3, staff: 3, services: 5, tenants: [{ slug: "glow-studio" }] });
  });

  it("sees nothing at all without a tenant context", async () => {
    expect(await h.app.client.count()).toBe(0);
    expect(await h.app.tenant.count()).toBe(0);
    expect(await h.app.appointment.count()).toBe(0);
  });

  it("returns null for another tenant's record by id (the API turns this into 404)", async () => {
    const aClient = h.ids.glow.clientIds[0]!;
    expect(await withTenant(h.app, B, (tx) => tx.client.findUnique({ where: { id: aClient } }))).toBeNull();
    expect(await withTenant(h.app, A, (tx) => tx.client.findUnique({ where: { id: aClient } }))).not.toBeNull();
  });

  it("cannot update or delete another tenant's rows", async () => {
    const aClient = h.ids.glow.clientIds[0]!;
    const res = await withTenant(h.app, B, async (tx) => ({
      upd: await tx.client.updateMany({ where: { id: aClient }, data: { firstName: "hacked" } }),
      del: await tx.client.deleteMany({ where: { id: aClient } }),
      raw: await tx.$executeRaw`UPDATE clients SET first_name = 'hacked' WHERE id = ${aClient}::uuid`,
    }));
    expect(res).toEqual({ upd: { count: 0 }, del: { count: 0 }, raw: 0 });
    const still = await withTenant(h.app, A, (tx) => tx.client.findUnique({ where: { id: aClient } }));
    expect(still?.firstName).toBe("Ananya");
  });

  it("cannot insert a row for another tenant", async () => {
    await expectPgError(withTenant(h.app, B, (tx) => tx.client.create({ data: { tenantId: A, firstName: "Intruder" } })), PG.rlsViolation);
  });

  it("messaging rules (Phase 18F, tenant_settings.messaging_rules): a salon reads and changes only its own", async () => {
    const off = { automatedOn: false };
    await withTenant(h.app, A, (tx) => tx.tenantSettings.upsert({ where: { tenantId: A }, create: { tenantId: A, messagingRules: off }, update: { messagingRules: off } }));
    expect(await withTenant(h.app, B, (tx) => tx.tenantSettings.findFirst({ where: { tenantId: A }, select: { messagingRules: true } }))).toBeNull();
    expect(await withTenant(h.app, B, (tx) => tx.tenantSettings.updateMany({ where: { tenantId: A }, data: { messagingRules: { automatedOn: true } } }))).toEqual({ count: 0 });
    await expectPgError(withTenant(h.app, B, (tx) => tx.tenantSettings.upsert({ where: { tenantId: A }, create: { tenantId: A, messagingRules: {} }, update: {} })), PG.rlsViolation);
    expect((await withTenant(h.app, A, (tx) => tx.tenantSettings.findFirst({ where: { tenantId: A }, select: { messagingRules: true } })))?.messagingRules).toEqual(off);
  });

  it("cannot move its own row into another tenant", async () => {
    const bClient = h.ids.urban.clientIds[0]!;
    await expectPgError(withTenant(h.app, B, (tx) => tx.client.update({ where: { id: bClient }, data: { tenantId: A } })), PG.rlsViolation);
  });

  it("cannot reference another tenant's record from its own row (composite FK)", async () => {
    const aClient = h.ids.glow.clientIds[0]!;
    await expectPgError(
      withTenant(h.app, B, (tx) =>
        tx.clientNote.create({ data: { tenantId: B, clientId: aClient, body: "points at tenant A" } }),
      ),
      PG.foreignKeyViolation,
    );
    // Even with RLS bypassed (admin), the composite FK still refuses the cross-tenant link.
    await expectPgError(
      h.admin.clientNote.create({ data: { tenantId: B, clientId: aClient, body: "admin cross link" } }),
      PG.foreignKeyViolation,
    );
  });

  it("does not leak the tenant setting to the next transaction on the same pooled connection", async () => {
    const one = createPrisma({ url: process.env.TEST_APP_URL!, poolMax: 1 });
    try {
      expect(await withTenant(one, A, (tx) => tx.client.count())).toBe(3);
      expect(await one.client.count()).toBe(0);
      expect(await withTenant(one, B, (tx) => tx.client.count())).toBe(2);
      const setting = await one.$queryRaw<{ v: string | null }[]>`SELECT current_setting('app.tenant_id', true) AS v`;
      expect(setting[0]!.v ?? "").toBe("");
    } finally {
      await one.$disconnect();
    }
  });

  it("rolls the whole transaction back on error", async () => {
    await expect(
      withTenant(h.app, A, async (tx) => {
        await tx.tag.create({ data: { tenantId: A, name: "rollback-me" } });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await withTenant(h.app, A, (tx) => tx.tag.count({ where: { name: "rollback-me" } }))).toBe(0);
  });

  it("runs parallel transactions for different tenants without crossing over", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const tid = i % 2 ? A : B;
        return withTenant(h.app, tid, async (tx) => {
          await tx.$executeRaw`SELECT pg_sleep(0.01)`;
          const rows = await tx.client.findMany({ select: { tenantId: true } });
          return rows.every((r) => r.tenantId === tid) && rows.length === (tid === A ? 3 : 2);
        });
      }),
    );
    expect(results.every(Boolean)).toBe(true);
  });

  it.each([["not-a-uuid"], [""], ["' OR 1=1 --"], [`${A}'; SET app.tenant_id='${B}`], [A.toUpperCase().replace(/-/g, "")]])(
    "rejects invalid tenant id %j before touching the database",
    async (bad) => {
      await expect(withTenant(h.app, bad, async () => 1)).rejects.toBeInstanceOf(InvalidTenantError);
    },
  );

  it("accepts an upper-case uuid", () => {
    expect(() => assertTenantId(A.toUpperCase())).not.toThrow();
  });

  it("an unknown but valid tenant id sees an empty world", async () => {
    const ghost = "11111111-2222-4333-8444-555555555555";
    expect(await withTenant(h.app, ghost, (tx) => tx.client.count())).toBe(0);
    await expectPgError(withTenant(h.app, ghost, (tx) => tx.tag.create({ data: { tenantId: ghost, name: "x" } })), PG.foreignKeyViolation);
  });

  it("audit log: written per salon or with no salon, read only inside its salon, never rewritten", async () => {
    const u = h.ids.userIds.glowOwner;
    const log = await withTenant(h.app, A, (tx) => tx.auditLog.create({ data: { tenantId: A, userId: u, action: "client.update", entity: "client" } }));
    const login = await withUser(h.app, u, (tx) => tx.auditLog.create({ data: { tenantId: null, userId: u, action: "auth.login", entity: "user" } }));
    expect(await withUser(h.app, u, (tx) => tx.auditLog.count({ where: { id: login.id } }))).toBe(1);
    expect(await withUser(h.app, h.ids.userIds.urbanOwner, (tx) => tx.auditLog.count({ where: { id: login.id } }))).toBe(0);
    await expectPgError(withUser(h.app, u, (tx) => tx.auditLog.create({ data: { tenantId: null, userId: h.ids.userIds.multi, action: "forged", entity: "user" } })), PG.rlsViolation);
    await expectPgError(h.app.auditLog.create({ data: { tenantId: A, action: "forged", entity: "x" } }), PG.rlsViolation);
    await expectPgError(withTenant(h.app, B, (tx) => tx.auditLog.create({ data: { tenantId: A, action: "forged", entity: "x" } })), PG.rlsViolation);
    expect(await withTenant(h.app, B, (tx) => tx.auditLog.count({ where: { id: log.id } }))).toBe(0);
    expect(await withTenant(h.app, A, (tx) => tx.auditLog.count({ where: { id: log.id } }))).toBe(1);
    await expectPgError(withTenant(h.app, A, (tx) => tx.auditLog.update({ where: { id: log.id }, data: { action: "tampered" } })), PG.rlsViolation);
    await expectPgError(withTenant(h.app, A, (tx) => tx.auditLog.delete({ where: { id: log.id } })), PG.rlsViolation);
  });

  it("memberships: a salon sees its own members; a user sees their own salons; nobody sees the rest", async () => {
    const { multi, glowOwner, urbanOwner } = h.ids.userIds;
    const inA = await withTenant(h.app, A, (tx) => tx.membership.findMany({ select: { userId: true } }));
    expect(inA.map((m) => m.userId).sort()).toEqual([glowOwner, multi].sort());
    const mine = await withUser(h.app, multi, (tx) => tx.membership.findMany({ select: { tenantId: true, role: true }, orderBy: { role: "asc" } }));
    expect(mine).toEqual([
      { tenantId: A, role: "manager" },
      { tenantId: B, role: "receptionist" },
    ]);
    // Inside salon A, the A owner sees A's members plus only their own rows elsewhere (none).
    const ownerView = await withTenant(h.app, A, (tx) => tx.membership.count({ where: { userId: urbanOwner } }), { userId: glowOwner });
    expect(ownerView).toBe(0);
    expect(await h.app.membership.count()).toBe(0);
    // A user context alone cannot create memberships (joining a salon needs that salon's context).
    await expectPgError(withUser(h.app, urbanOwner, (tx) => tx.membership.create({ data: { tenantId: A, userId: urbanOwner, role: "owner" } })), PG.rlsViolation);
  });

  it("knowledge sources (Phase 18D): uploads, the website and its pages, and notes stay in their salon", async () => {
    const made = await withTenant(h.app, A, async (tx) => {
      const upload = await tx.knowledgeUpload.create({
        data: {
          tenantId: A,
          fileName: "menu.pdf",
          kind: "pdf",
          sizeBytes: 100,
          storageKey: `private/tenants/${A}/knowledge/x.pdf`,
          status: "completed",
          text: "Prices",
          chars: 6,
        },
      });
      const site = await tx.websiteSource.create({
        data: { tenantId: A, url: "https://glow.example/" },
      });
      const page = await tx.websitePage.create({
        data: {
          tenantId: A,
          websiteId: site.id,
          url: "https://glow.example/",
          title: "Home",
          text: "Welcome",
        },
      });
      const note = await tx.knowledgeNote.create({
        data: { tenantId: A, title: "Parking", body: "Behind the salon" },
      });
      return { upload, site, page, note };
    });
    try {
      // B sees none of them, can't change or remove them, and can't write rows for A.
      const seen = await withTenant(h.app, B, async (tx) => [
        await tx.knowledgeUpload.count(),
        await tx.websiteSource.count(),
        await tx.websitePage.count(),
        await tx.knowledgeNote.count(),
      ]);
      expect(seen).toEqual([0, 0, 0, 0]);
      const changed = await withTenant(h.app, B, async (tx) => [
        (
          await tx.knowledgeUpload.updateMany({
            where: { id: made.upload.id },
            data: { text: "hacked" },
          })
        ).count,
        (await tx.websitePage.deleteMany({ where: { id: made.page.id } })).count,
        (
          await tx.knowledgeNote.updateMany({
            where: { id: made.note.id },
            data: { body: "hacked" },
          })
        ).count,
        (await tx.websiteSource.deleteMany({ where: { id: made.site.id } })).count,
      ]);
      expect(changed).toEqual([0, 0, 0, 0]);
      await expectPgError(
        withTenant(h.app, B, (tx) =>
          tx.knowledgeNote.create({ data: { tenantId: A, title: "Intruder", body: "x" } }),
        ),
        PG.rlsViolation,
      );
      await expectPgError(
        withTenant(h.app, B, (tx) =>
          tx.knowledgeUpload.create({
            data: { tenantId: A, fileName: "x.txt", kind: "txt", sizeBytes: 1, storageKey: "k" },
          }),
        ),
        PG.rlsViolation,
      );
      // A page of B can't hang off A's website (composite key), nor can B add a second website row for A.
      await expectPgError(
        withTenant(h.app, B, (tx) =>
          tx.websitePage.create({
            data: {
              tenantId: B,
              websiteId: made.site.id,
              url: "https://x.example/",
              title: "x",
              text: "x",
            },
          }),
        ),
        PG.foreignKeyViolation,
      );
      // One website per salon.
      await expectPgError(
        withTenant(h.app, A, (tx) =>
          tx.websiteSource.create({ data: { tenantId: A, url: "https://second.example/" } }),
        ),
        PG.uniqueViolation,
      );
      // The rows themselves keep to their own rules.
      await expectPgError(
        withTenant(h.app, A, (tx) =>
          tx.knowledgeUpload.create({
            data: { tenantId: A, fileName: "x.exe", kind: "exe", sizeBytes: 1, storageKey: "k" },
          }),
        ),
        PG.checkViolation,
      );
      await expectPgError(
        withTenant(h.app, B, (tx) =>
          tx.websiteSource.create({ data: { tenantId: B, url: "file:///etc/passwd" } }),
        ),
        PG.checkViolation,
      );
      const mine = await withTenant(h.app, A, async (tx) => [
        await tx.knowledgeUpload.count({ where: { id: made.upload.id, text: "Prices" } }),
        await tx.websitePage.count({ where: { id: made.page.id } }),
        await tx.knowledgeNote.count({ where: { id: made.note.id, body: "Behind the salon" } }),
      ]);
      expect(mine).toEqual([1, 1, 1]);
    } finally {
      await withTenant(h.app, A, async (tx) => {
        await tx.knowledgeUpload.delete({ where: { id: made.upload.id } });
        await tx.websiteSource.delete({ where: { id: made.site.id } });
        await tx.knowledgeNote.delete({ where: { id: made.note.id } });
      });
    }
    expect(
      await withTenant(h.app, A, (tx) => tx.websitePage.count({ where: { id: made.page.id } })),
    ).toBe(0);
  });
});

describe("tenant lookups (no tenant context needed)", () => {
  it("finds a tenant by slug, case-insensitively and trimmed", async () => {
    expect(await tenantBySlug(h.app, "glow-studio")).toBe(A);
    expect(await tenantBySlug(h.app, "  Glow-Studio ")).toBe(A);
    expect(await tenantBySlug(h.app, "urban-edge")).toBe(B);
  });

  it.each([["nope-nope"], [""], ["a"], ["-bad"], ["bad-"], ["x".repeat(49)], ["glow_studio"], ["glow studio"], ["'; drop table tenants; --"]])(
    "returns null for slug %j",
    async (slug) => {
      expect(await tenantBySlug(h.app, slug)).toBeNull();
    },
  );

  it("ignores soft-deleted tenants", async () => {
    await h.admin.tenant.update({ where: { id: B }, data: { deletedAt: new Date() } });
    try {
      expect(await tenantBySlug(h.app, "urban-edge")).toBeNull();
    } finally {
      await h.admin.tenant.update({ where: { id: B }, data: { deletedAt: null } });
    }
  });

  it("finds by custom domain only once verified, ignoring port and trailing dot", async () => {
    await h.admin.tenant.update({ where: { id: A }, data: { customDomain: "book.glowstudio.in", domainVerifiedAt: null } });
    expect(await tenantByHost(h.app, "book.glowstudio.in")).toBeNull();
    await h.admin.tenant.update({ where: { id: A }, data: { domainVerifiedAt: new Date() } });
    expect(await tenantByHost(h.app, "BOOK.glowstudio.in:443")).toBe(A);
    expect(await tenantByHost(h.app, "book.glowstudio.in.")).toBe(A);
    expect(await tenantByHost(h.app, "")).toBeNull();
    expect(await tenantByHost(h.app, "other.example.com")).toBeNull();
  });

  it("another salon's claim on a domain is let go only while unverified; never its own, never a verified one", async () => {
    await h.admin.tenant.update({ where: { id: A }, data: { customDomain: "book.claimed.example", domainVerifiedAt: null } });
    // From B's own context (the app role can't see or change A's row directly).
    const seen = await withTenant(h.app, B, (tx) => tx.tenant.findMany({ where: { customDomain: "book.claimed.example" } }));
    expect(seen).toEqual([]);
    // Its own claim is kept.
    await withTenant(h.app, A, (tx) => releaseUnverifiedDomain(tx, "book.claimed.example", A));
    expect((await h.admin.tenant.findUniqueOrThrow({ where: { id: A } })).customDomain).toBe("book.claimed.example");
    // Verified: kept.
    await h.admin.tenant.update({ where: { id: A }, data: { domainVerifiedAt: new Date() } });
    await withTenant(h.app, B, (tx) => releaseUnverifiedDomain(tx, "BOOK.claimed.example", B));
    expect((await h.admin.tenant.findUniqueOrThrow({ where: { id: A } })).customDomain).toBe("book.claimed.example");
    // Unverified: let go, and nothing else changes.
    await h.admin.tenant.update({ where: { id: A }, data: { domainVerifiedAt: null } });
    await withTenant(h.app, B, (tx) => releaseUnverifiedDomain(tx, "book.claimed.example", B));
    const a = await h.admin.tenant.findUniqueOrThrow({ where: { id: A } });
    expect(a.customDomain).toBeNull();
    expect(a.slug).toBe("glow-studio");
    await h.admin.tenant.update({ where: { id: A }, data: { customDomain: null, domainVerifiedAt: null } });
  });

  it("finds by inbound phone number and WhatsApp phone_number_id", async () => {
    await withTenant(h.app, B, async (tx) => {
      const agent = await tx.agent.create({ data: { tenantId: B, name: "Receptionist" } });
      await tx.phoneNumber.create({ data: { tenantId: B, e164: "+14165550199", provider: "twilio", agentId: agent.id } });
      await tx.waAccount.create({ data: { tenantId: B, wabaId: "1029384756", phoneNumberId: "998877665544", displayNumber: "+1 416 555 0199" } });
    });
    expect(await tenantByPhoneNumber(h.app, "+14165550199")).toBe(B);
    expect(await tenantByPhoneNumber(h.app, "4165550199")).toBeNull();
    expect(await tenantByPhoneNumber(h.app, "+10000000000")).toBeNull();
    expect(await tenantByWaPhoneId(h.app, "998877665544")).toBe(B);
    expect(await tenantByWaPhoneId(h.app, "abc")).toBeNull();
  });

  it("finds by manage-booking token hash", async () => {
    const hash = createHash("sha256").update("raw-token-from-link").digest("hex");
    await withTenant(h.app, A, (tx) => tx.appointment.update({ where: { id: h.ids.glow.appointmentId }, data: { manageTokenHash: hash } }));
    expect(await tenantByManageToken(h.app, hash)).toBe(A);
    expect(await tenantByManageToken(h.app, hash.toUpperCase())).toBeNull();
    expect(await tenantByManageToken(h.app, "short")).toBeNull();
  });
});

describe("my salons (app_my_tenants)", () => {
  it("lists only the signed-in user's salons, with role, and nothing without a user", async () => {
    const { multi, glowOwner } = h.ids.userIds;
    const mine = await withUser(h.app, multi, (tx) => myTenants(tx));
    expect(mine.map((t) => [t.slug, t.role])).toEqual([
      ["glow-studio", "manager"],
      ["urban-edge", "receptionist"],
    ]);
    expect((await withUser(h.app, glowOwner, (tx) => myTenants(tx))).map((t) => t.slug)).toEqual(["glow-studio"]);
    expect(await myTenants(h.app)).toEqual([]);
    // Inside salon A with no user set, still nothing: the function keys on the user, not the salon.
    expect(await withTenant(h.app, A, (tx) => myTenants(tx))).toEqual([]);
  });

  it("hides soft-deleted salons", async () => {
    await h.admin.tenant.update({ where: { id: B }, data: { deletedAt: new Date() } });
    try {
      expect((await withUser(h.app, h.ids.userIds.multi, (tx) => myTenants(tx))).map((t) => t.slug)).toEqual(["glow-studio"]);
    } finally {
      await h.admin.tenant.update({ where: { id: B }, data: { deletedAt: null } });
    }
  });
});

describe("invitation lookup", () => {
  it("finds open, unexpired invitations only", async () => {
    const hash = createHash("sha256").update("invite-token").digest("hex");
    const inv = await withTenant(h.app, A, (tx) =>
      tx.invitation.create({ data: { tenantId: A, email: "new.staff@demo.test", role: "staff", tokenHash: hash, expiresAt: new Date(Date.now() + 86_400_000) } }),
    );
    expect(await tenantByInvitation(h.app, hash)).toBe(A);
    await expectPgError(
      withTenant(h.app, A, (tx) => tx.invitation.create({ data: { tenantId: A, email: "NEW.staff@demo.test", role: "staff", tokenHash: "x".repeat(64), expiresAt: new Date() } })),
      PG.uniqueViolation,
    );
    await withTenant(h.app, A, (tx) => tx.invitation.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() - 1000) } }));
    expect(await tenantByInvitation(h.app, hash)).toBeNull();
    await withTenant(h.app, A, (tx) => tx.invitation.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() + 86_400_000), acceptedAt: new Date() } }));
    expect(await tenantByInvitation(h.app, hash)).toBeNull();
    expect(await tenantByInvitation(h.app, "not-a-hash")).toBeNull();
  });
});

describe("tenant deletion", () => {
  it("removes every row of that tenant and nothing of the other", async () => {
    const tables = await tenantColumnTables(h.owner);
    const countAll = async (tid: string) => {
      let n = 0;
      for (const t of tables) n += (await h.owner.query(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [tid])).rows[0].n;
      return n;
    };
    const beforeA = await countAll(A);
    expect(beforeA).toBeGreaterThan(20);
    await h.admin.tenant.delete({ where: { id: B } });
    expect(await countAll(B)).toBe(0);
    expect(await countAll(A)).toBe(beforeA);
  });
});
