import { call, DEMO, freshIp, type Harness, login, loginAs, openHarness, PASSWORD, register, setDemoPasswords, tokenFromLink, uniqueEmail, waitForMail } from "./support";

let h: Harness;
const GLOW = DEMO.glow.id;
const URBAN = DEMO.urban.id;

beforeAll(async () => {
  h = await openHarness();
  await setDemoPasswords(h);
});
afterAll(() => h.close());

async function invite(token: string, email: string, role: string) {
  const r = await call(h, "POST", "/invitations", { token, body: { email, role } });
  const mail = r.status === 201 ? await waitForMail(h, email, "invitation") : null;
  return { ...r, link: mail?.link, inviteToken: mail ? tokenFromLink(mail.link) : undefined };
}

describe("me + salon switching", () => {
  it("GET /me shows the user, the current salon and every salon they belong to", async () => {
    const t = await loginAs(h, DEMO.users.multi, GLOW);
    const me = await call(h, "GET", "/me", { token: t });
    expect(me.status).toBe(200);
    expect(me.body.accessToken).toBeUndefined();
    expect(me.body.tenant).toMatchObject({ id: GLOW, role: "manager" });
    expect(me.body.tenants.map((x: { slug: string }) => x.slug)).toEqual(["glow-studio", "urban-edge"]);
    const list = await call(h, "GET", "/me/tenants", { token: t });
    expect(list.body.data.find((x: { current: boolean }) => x.current).id).toBe(GLOW);
  });

  it("switches to another salon of theirs, with that salon's role, but never into a stranger's", async () => {
    const t = await loginAs(h, DEMO.users.multi, GLOW);
    const sw = await call(h, "POST", "/me/switch-tenant", { token: t, body: { tenantId: URBAN } });
    expect(sw.status).toBe(200);
    expect(sw.body.tenant).toMatchObject({ id: URBAN, role: "receptionist" });
    // Receptionist in Urban: no team access there; manager in Glow: yes.
    expect((await call(h, "GET", "/members", { token: sw.body.accessToken })).status).toBe(403);
    expect((await call(h, "GET", "/members", { token: t })).status).toBe(200);

    const glowOwner = await loginAs(h, DEMO.users.glowOwner);
    const denied = await call(h, "POST", "/me/switch-tenant", { token: glowOwner, body: { tenantId: URBAN } });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("NO_ACCESS");
    expect((await call(h, "POST", "/me/switch-tenant", { token: glowOwner, body: { tenantId: "nope" } })).status).toBe(400);
  });

  it("updates profile; changing password needs the current one and signs out other devices", async () => {
    const r = await register(h);
    const other = await login(h, r.email);
    expect((await call(h, "PATCH", "/me", { token: r.token, body: { name: "  Renamed  ", locale: "hi", phone: "+919811112222" } })).body.user).toMatchObject({ name: "Renamed", locale: "hi", phone: "+919811112222" });
    expect((await call(h, "PATCH", "/me", { token: r.token, body: { phone: "98111" } })).status).toBe(400);
    const bad = await call(h, "PATCH", "/me", { token: r.token, body: { currentPassword: "wrong one!", newPassword: "next password 1" } });
    expect(bad.body.error.code).toBe("INVALID_PASSWORD");
    expect((await call(h, "PATCH", "/me", { token: r.token, body: { currentPassword: PASSWORD, newPassword: "next password 1" } })).status).toBe(200);
    expect((await call(h, "GET", "/me", { token: other.token })).status).toBe(401);
    expect((await call(h, "GET", "/me", { token: r.token })).status).toBe(200);
    expect((await login(h, r.email, "next password 1")).status).toBe(200);
  });

  it("a user with no salon can use /me and create one, but salon routes say NO_TENANT", async () => {
    const r = await register(h);
    // Remove their only membership (as if they had been removed from the team).
    await h.owner.query(`DELETE FROM memberships WHERE user_id = $1`, [r.body.user.id]);
    const fresh = await login(h, r.email);
    expect(fresh.body.tenant).toBeNull();
    expect(fresh.body.tenants).toEqual([]);
    expect((await call(h, "GET", "/me", { token: fresh.token })).status).toBe(200);
    expect((await call(h, "GET", "/roles/permissions", { token: fresh.token })).body.error.code).toBe("NO_TENANT");
    const created = await call(h, "POST", "/tenants", { token: fresh.token, body: { businessName: "Second Start", businessType: "spa" } });
    expect(created.status).toBe(201);
    expect(created.body.tenant).toMatchObject({ name: "Second Start", role: "owner", modules: ["bookings", "crm", "pos", "notifications"] });
    expect((await call(h, "GET", "/members", { token: created.body.accessToken })).status).toBe(200);
  });
});

describe("salon status and membership status", () => {
  it("suspended salon → 402 on salon routes (but /me still works); read-only → reads OK, writes 402", async () => {
    const r = await register(h);
    const tid = r.body.tenant.id as string;
    await h.owner.query(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [tid]);
    await h.redis.del(`mc:${tid}:${r.body.user.id}`);
    const sus = await call(h, "GET", "/members", { token: r.token });
    expect(sus.status).toBe(402);
    expect(sus.body.error.code).toBe("TENANT_SUSPENDED");
    expect((await call(h, "GET", "/me", { token: r.token })).status).toBe(200);

    await h.owner.query(`UPDATE tenants SET status = 'read_only' WHERE id = $1`, [tid]);
    await h.redis.del(`mc:${tid}:${r.body.user.id}`);
    expect((await call(h, "GET", "/members", { token: r.token })).status).toBe(200);
    const write = await call(h, "POST", "/invitations", { token: r.token, body: { email: uniqueEmail("ro"), role: "staff" } });
    expect(write.status).toBe(402);
    expect(write.body.error.code).toBe("TENANT_READ_ONLY");
  });

  it("disabling a member takes effect on their next request", async () => {
    const owner = await register(h);
    const email = uniqueEmail("staff");
    const inv = await invite(owner.token, email, "receptionist");
    const acc = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "Rita", password: PASSWORD }, ip: freshIp() });
    expect(acc.status).toBe(200);
    expect((await call(h, "GET", "/roles/permissions", { token: acc.body.accessToken })).status).toBe(200);
    const members = (await call(h, "GET", "/members", { token: owner.token })).body.data;
    const rita = members.find((m: { email: string }) => m.email === email);
    expect((await call(h, "PATCH", `/members/${rita.id}`, { token: owner.token, body: { status: "disabled" } })).status).toBe(200);
    const blocked = await call(h, "GET", "/roles/permissions", { token: acc.body.accessToken });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("MEMBER_DISABLED");
  });
});

describe("RBAC on team routes", () => {
  it.each([
    ["owner", DEMO.users.glowOwner, GLOW, 200],
    ["manager", DEMO.users.multi, GLOW, 200],
    ["receptionist", DEMO.users.multi, URBAN, 403],
  ])("%s → GET /members is %i", async (_role, email, tid, status) => {
    const t = await loginAs(h, email, tid);
    const r = await call(h, "GET", "/members", { token: t });
    expect(r.status).toBe(status);
    if (status === 403) expect(r.body.error).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("team.manage") });
  });

  it("any member can read the role catalogue", async () => {
    const t = await loginAs(h, DEMO.users.multi, URBAN);
    const r = await call(h, "GET", "/roles/permissions", { token: t });
    expect(r.body.permissions).toContain("pos.sell");
    expect(r.body.roles.receptionist).toContain("pos.sell");
  });

  it("staff role: no team access even with a valid session", async () => {
    const owner = await register(h);
    const email = uniqueEmail("stylist");
    const inv = await invite(owner.token, email, "staff");
    const acc = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "Sam", password: PASSWORD }, ip: freshIp() });
    expect(acc.body.tenant.role).toBe("staff");
    expect(acc.body.tenant.permissions).toEqual(["appointments.own", "clients.own", "reports.own", "calls.own", "tasks.use", "chat.use"]);
    for (const [m, u, b] of [
      ["GET", "/members", undefined],
      ["GET", "/invitations", undefined],
      ["POST", "/invitations", { email: uniqueEmail("x"), role: "staff" }],
    ] as const) {
      expect((await call(h, m, u, { token: acc.body.accessToken, body: b })).status).toBe(403);
    }
  });
});

describe("cross-tenant: another salon's ids are 404", () => {
  it("members and invitations of Urban are invisible to Glow's owner", async () => {
    const urbanOwner = await loginAs(h, DEMO.users.urbanOwner);
    const glowOwner = await loginAs(h, DEMO.users.glowOwner);
    const urbanMembers = (await call(h, "GET", "/members", { token: urbanOwner })).body.data as { id: string; email: string }[];
    expect(urbanMembers.length).toBeGreaterThan(0);
    const glowMembers = (await call(h, "GET", "/members", { token: glowOwner })).body.data as { id: string }[];
    // The two lists share no membership row (the multi-salon user has a separate membership in each).
    const urbanIds = new Set(urbanMembers.map((m) => m.id));
    expect(glowMembers.filter((m) => urbanIds.has(m.id))).toEqual([]);
    expect(glowMembers.length).toBeGreaterThan(0);
    const target = urbanMembers.find((m) => m.email === DEMO.users.urbanOwner)!;
    expect((await call(h, "PATCH", `/members/${target.id}`, { token: glowOwner, body: { role: "staff" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/members/${target.id}`, { token: glowOwner })).status).toBe(404);
    const inv = await invite(urbanOwner, uniqueEmail("urban"), "staff");
    expect((await call(h, "DELETE", `/invitations/${inv.body.id}`, { token: glowOwner })).status).toBe(404);
    expect((await call(h, "GET", "/invitations", { token: glowOwner })).body.data.some((i: { id: string }) => i.id === inv.body.id)).toBe(false);
    // Still intact for Urban.
    expect((await call(h, "GET", "/invitations", { token: urbanOwner })).body.data.some((i: { id: string }) => i.id === inv.body.id)).toBe(true);
  });

  it("random and malformed ids", async () => {
    const t = await loginAs(h, DEMO.users.glowOwner);
    expect((await call(h, "PATCH", `/members/11111111-2222-4333-8444-555555555555`, { token: t, body: { role: "staff" } })).status).toBe(404);
    expect((await call(h, "PATCH", `/members/../../etc`, { token: t, body: { role: "staff" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/members/123`, { token: t })).status).toBe(400);
  });
});

describe("invitations", () => {
  it("new person: describe → accept with name + password → signed in to that salon with the invited role", async () => {
    const owner = await register(h, { businessName: "Invite Test Salon" });
    const email = uniqueEmail("newbie");
    const inv = await invite(owner.token, email, "receptionist");
    expect(inv.status).toBe(201);
    expect(inv.link).toContain("/invite?token=");
    const info = await call(h, "GET", `/invitations/${inv.inviteToken}`);
    expect(info.body).toMatchObject({ salonName: "Invite Test Salon", email, role: "receptionist", invitedBy: "Test Owner", accountExists: false });
    const missing = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: {}, ip: freshIp() });
    expect(missing.status).toBe(400);
    expect(Object.keys(missing.body.error.fields).sort()).toEqual(["name", "password"]);
    const acc = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "Neha", password: PASSWORD }, ip: freshIp() });
    expect(acc.status).toBe(200);
    expect(acc.body).toMatchObject({ user: { email, emailVerified: true }, tenant: { id: owner.body.tenant.id, role: "receptionist" } });
    expect(acc.cookies.rt?.value).toBeTruthy();
    // Single use.
    expect((await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "Neha", password: PASSWORD } })).status).toBe(404);
    expect((await call(h, "GET", `/invitations/${inv.inviteToken}`)).body.error.code).toBe("INVITE_INVALID");
  });

  it("existing account: must sign in, and only with the invited email", async () => {
    const owner = await register(h);
    const existing = await register(h);
    const someoneElse = await register(h);
    const inv = await invite(owner.token, existing.email, "manager");
    const anon = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "X", password: PASSWORD }, ip: freshIp() });
    expect(anon.body.error.code).toBe("LOGIN_REQUIRED");
    const wrong = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { token: someoneElse.token });
    expect(wrong.body.error.code).toBe("INVITE_EMAIL_MISMATCH");
    const ok = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { token: existing.token });
    expect(ok.status).toBe(200);
    expect(ok.body.tenant).toMatchObject({ id: owner.body.tenant.id, role: "manager" });
    expect(ok.body.tenants).toHaveLength(2);
  });

  it("re-inviting resends with a new link (old one dies); members can't be invited again", async () => {
    const owner = await register(h);
    const email = uniqueEmail("again");
    const first = await invite(owner.token, email, "staff");
    const second = await call(h, "POST", "/invitations", { token: owner.token, body: { email: email.toUpperCase(), role: "receptionist" } });
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    const mail2 = await waitForMail(h, email, "invitation", first.link);
    expect((await call(h, "GET", `/invitations/${first.inviteToken}`)).status).toBe(404);
    const acc = await call(h, "POST", `/invitations/${tokenFromLink(mail2.link)}/accept`, { body: { name: "A", password: PASSWORD }, ip: freshIp() });
    expect(acc.body.tenant.role).toBe("receptionist");
    const dup = await call(h, "POST", "/invitations", { token: owner.token, body: { email, role: "staff" } });
    expect(dup.body.error.code).toBe("ALREADY_MEMBER");
    expect((await call(h, "POST", "/invitations", { token: owner.token, body: { email: owner.email, role: "staff" } })).body.error.code).toBe("ALREADY_MEMBER");
  });

  it("revoked and expired invitations can't be used", async () => {
    const owner = await register(h);
    const a = await invite(owner.token, uniqueEmail("rev"), "staff");
    expect((await call(h, "DELETE", `/invitations/${a.body.id}`, { token: owner.token })).status).toBe(204);
    expect((await call(h, "POST", `/invitations/${a.inviteToken}/accept`, { body: { name: "A", password: PASSWORD } })).status).toBe(404);
    expect((await call(h, "DELETE", `/invitations/${a.body.id}`, { token: owner.token })).status).toBe(404);
    const b = await invite(owner.token, uniqueEmail("exp"), "staff");
    await h.owner.query(`UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1`, [b.body.id]);
    expect((await call(h, "POST", `/invitations/${b.inviteToken}/accept`, { body: { name: "B", password: PASSWORD } })).status).toBe(404);
    const listed = (await call(h, "GET", "/invitations", { token: owner.token })).body.data.find((i: { id: string }) => i.id === b.body.id);
    expect(listed.expired).toBe(true);
  });

  it("parallel accepts of one invitation: exactly one wins", async () => {
    const owner = await register(h);
    const email = uniqueEmail("par");
    const inv = await invite(owner.token, email, "staff");
    const rs = await Promise.all(Array.from({ length: 4 }, () => call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: "P", password: PASSWORD }, ip: freshIp() })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await h.owner.query(`SELECT count(*)::int n FROM users WHERE email = $1`, [email])).rows[0].n).toBe(1);
    expect((await h.owner.query(`SELECT count(*)::int n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [email])).rows[0].n).toBe(1);
  });

  it("garbage tokens are 400/404, never 500", async () => {
    expect((await call(h, "GET", `/invitations/short`)).status).toBe(400);
    expect((await call(h, "GET", `/invitations/${"x".repeat(43)}`)).status).toBe(404);
    expect((await call(h, "POST", `/invitations/${"x".repeat(43)}/accept`, { body: { name: "a", password: PASSWORD } })).status).toBe(404);
  });
});

describe("role rules", () => {
  async function teamOf() {
    const owner = await register(h);
    const join = async (role: string) => {
      const email = uniqueEmail(role);
      const inv = await invite(owner.token, email, role);
      const acc = await call(h, "POST", `/invitations/${inv.inviteToken}/accept`, { body: { name: role, password: PASSWORD }, ip: freshIp() });
      return { email, token: acc.body.accessToken as string };
    };
    const manager = await join("manager");
    const receptionist = await join("receptionist");
    const members = (await call(h, "GET", "/members", { token: owner.token })).body.data as { id: string; email: string; role: string }[];
    const id = (email: string) => members.find((m) => m.email === email)!.id;
    return { owner, manager, receptionist, ownerId: id(owner.email), managerId: id(manager.email), receptionistId: id(receptionist.email) };
  }

  it("managers manage lower roles only and can't hand out manager or owner", async () => {
    const t = await teamOf();
    expect((await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.manager.token, body: { role: "staff" } })).status).toBe(200);
    expect((await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.manager.token, body: { role: "manager" } })).status).toBe(403);
    expect((await call(h, "PATCH", `/members/${t.ownerId}`, { token: t.manager.token, body: { status: "disabled" } })).status).toBe(403);
    expect((await call(h, "DELETE", `/members/${t.ownerId}`, { token: t.manager.token })).status).toBe(403);
    expect((await call(h, "POST", "/invitations", { token: t.manager.token, body: { email: uniqueEmail("m"), role: "manager" } })).status).toBe(403);
    expect((await call(h, "POST", "/invitations", { token: t.manager.token, body: { email: uniqueEmail("m"), role: "owner" } })).status).toBe(403);
    expect((await call(h, "POST", "/invitations", { token: t.manager.token, body: { email: uniqueEmail("m"), role: "staff" } })).status).toBe(201);
  });

  it("nobody edits or removes themselves", async () => {
    const t = await teamOf();
    expect((await call(h, "PATCH", `/members/${t.ownerId}`, { token: t.owner.token, body: { role: "staff" } })).body.error.code).toBe("CANNOT_EDIT_SELF");
    expect((await call(h, "DELETE", `/members/${t.ownerId}`, { token: t.owner.token })).body.error.code).toBe("CANNOT_EDIT_SELF");
  });

  it("a salon always keeps an active owner", async () => {
    const t = await teamOf();
    // Promote the manager to co-owner; the new co-owner demotes the original owner: allowed (one owner remains).
    expect((await call(h, "PATCH", `/members/${t.managerId}`, { token: t.owner.token, body: { role: "owner" } })).status).toBe(200);
    const coOwner = await loginAs(h, t.manager.email, t.owner.body.tenant.id);
    expect((await call(h, "PATCH", `/members/${t.ownerId}`, { token: coOwner, body: { role: "manager" } })).status).toBe(200);
    // Now the co-owner is the only owner: the demoted original (manager) can't touch them, and the data says so.
    const ex = await loginAs(h, t.owner.email, t.owner.body.tenant.id);
    expect((await call(h, "PATCH", `/members/${t.managerId}`, { token: ex, body: { role: "staff" } })).status).toBe(403);
    const owners = await h.owner.query(`SELECT count(*)::int n FROM memberships WHERE tenant_id = $1 AND role = 'owner' AND status = 'active'`, [t.owner.body.tenant.id]);
    expect(owners.rows[0].n).toBe(1);
  });

  it("two owners demoting each other at the same time can't leave the salon ownerless", async () => {
    const t = await teamOf();
    await call(h, "PATCH", `/members/${t.managerId}`, { token: t.owner.token, body: { role: "owner" } });
    const coOwner = await loginAs(h, t.manager.email, t.owner.body.tenant.id);
    const [a, b] = await Promise.all([
      call(h, "PATCH", `/members/${t.managerId}`, { token: t.owner.token, body: { role: "manager" } }),
      call(h, "PATCH", `/members/${t.ownerId}`, { token: coOwner, body: { role: "manager" } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const owners = await h.owner.query(`SELECT count(*)::int n FROM memberships WHERE tenant_id = $1 AND role = 'owner' AND status = 'active'`, [t.owner.body.tenant.id]);
    expect(owners.rows[0].n).toBe(1);
  });

  it("permission overrides: grant within limits, takes effect at once, audit-logged", async () => {
    const t = await teamOf();
    const before = await call(h, "GET", "/members", { token: t.receptionist.token });
    expect(before.status).toBe(403);
    const upd = await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.owner.token, body: { permissions: { grant: ["team.manage", "pos.refund"], revoke: ["inbox.use"] } } });
    expect(upd.status).toBe(200);
    expect(upd.body.effectivePermissions).toEqual(expect.arrayContaining(["team.manage", "pos.refund"]));
    expect(upd.body.effectivePermissions).not.toContain("inbox.use");
    expect((await call(h, "GET", "/members", { token: t.receptionist.token })).status).toBe(200);
    expect((await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.owner.token, body: { permissions: { grant: ["billing.manage"], revoke: [] } } })).status).toBe(403);
    const unknown = await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.owner.token, body: { permissions: { grant: ["root.all"], revoke: [] } } });
    expect(unknown.status).toBe(400);
    expect((await call(h, "PATCH", `/members/${t.receptionistId}`, { token: t.owner.token, body: {} })).status).toBe(400);
    const audit = await h.owner.query(`SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'member.updated' ORDER BY created_at DESC LIMIT 1`, [t.owner.body.tenant.id]);
    expect(audit.rows[0].diff.after.permissions.grant).toEqual(["team.manage", "pos.refund"]);
  });

  it("removing a member ends their access to that salon only", async () => {
    const t = await teamOf();
    expect((await call(h, "DELETE", `/members/${t.receptionistId}`, { token: t.owner.token })).status).toBe(204);
    const r = await call(h, "GET", "/roles/permissions", { token: t.receptionist.token });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("NO_ACCESS");
    expect((await call(h, "GET", "/me", { token: t.receptionist.token })).status).toBe(200);
  });
});
