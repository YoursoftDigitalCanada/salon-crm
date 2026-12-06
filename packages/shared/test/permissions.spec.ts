import { effectivePermissions, grantable, PERMISSIONS, ROLE_PERMISSIONS, type Permission, type Role } from "../src/permissions";

const has = (role: Role, p: Permission) => ROLE_PERMISSIONS[role].includes(p);

describe("default role matrix (PLAN.md §7)", () => {
  it.each([
    // [permission, owner, manager, receptionist, staff]
    ["billing.manage", true, false, false, false],
    ["tenant.delete", true, false, false, false],
    ["tenant.domains", true, false, false, false],
    ["team.manage", true, true, false, false],
    ["modules.manage", true, true, false, false],
    ["integrations.manage", true, true, false, false],
    ["settings.manage", true, true, false, false],
    ["appointments.all", true, true, true, false],
    ["appointments.own", true, true, false, true],
    ["clients.view", true, true, true, false],
    ["clients.edit", true, true, true, false],
    ["clients.export", true, true, false, false],
    ["clients.own", true, true, false, true],
    ["pos.sell", true, true, true, false],
    ["pos.refund", true, true, false, false],
    ["pos.void", true, true, false, false],
    ["inventory.view", true, true, true, false],
    ["inventory.manage", true, true, false, false],
    ["reports.all", true, true, false, false],
    ["reports.own", true, true, false, true],
    ["inbox.use", true, true, true, false],
    ["campaigns.manage", true, true, false, false],
    ["workflows.manage", true, true, false, false],
    ["ai.manage", true, true, false, false],
    ["calls.listen", true, true, true, false],
    ["calls.trigger", true, true, true, false],
    ["calls.own", true, true, false, true],
    ["tasks.use", true, true, true, true],
    ["chat.use", true, true, true, true],
  ] as const)("%s", (p, o, m, r, s) => {
    expect([has("owner", p), has("manager", p), has("receptionist", p), has("staff", p)]).toEqual([o, m, r, s]);
  });

  it("covers every permission key exactly once in the table above", () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    expect(PERMISSIONS).toHaveLength(29);
  });
});

describe("effectivePermissions", () => {
  it("returns role defaults with no overrides", () => {
    expect(effectivePermissions("staff", null)).toEqual(ROLE_PERMISSIONS.staff.slice().sort((a, b) => PERMISSIONS.indexOf(a) - PERMISSIONS.indexOf(b)));
  });

  it("applies grants and revokes", () => {
    const p = effectivePermissions("receptionist", { grant: ["pos.refund"], revoke: ["inbox.use"] });
    expect(p).toContain("pos.refund");
    expect(p).not.toContain("inbox.use");
  });

  it("never grants owner-only permissions to non-owners", () => {
    expect(effectivePermissions("manager", { grant: ["billing.manage", "tenant.delete"] })).not.toContain("billing.manage");
    expect(grantable("manager")).not.toContain("tenant.delete");
  });

  it("ignores unknown keys and cannot revoke from owners", () => {
    expect(effectivePermissions("staff", { grant: ["root.everything", "__proto__"] })).toEqual(effectivePermissions("staff", {}));
    expect(effectivePermissions("owner", { revoke: ["billing.manage", "team.manage"] })).toEqual([...PERMISSIONS]);
  });
});
