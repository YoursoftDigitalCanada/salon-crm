/**
 * Permission keys and the default role matrix from PLAN.md §7. Owners can grant or revoke single permissions per member
 * (memberships.permissions = { grant: [...], revoke: [...] }). Used by the API guard and by the web app to hide UI.
 */
export const PERMISSIONS = [
  // Owner only
  "billing.manage",
  "tenant.delete",
  "tenant.domains",
  // Team & roles, modules, integrations
  "team.manage",
  "modules.manage",
  "integrations.manage",
  // Services, staff, hours, settings
  "settings.manage",
  // Appointments: all, or only the member's own (staff)
  "appointments.all",
  "appointments.own",
  // Clients
  "clients.view",
  "clients.edit",
  "clients.export",
  "clients.own",
  // POS
  "pos.sell",
  "pos.refund",
  "pos.void",
  // Inventory
  "inventory.view",
  "inventory.manage",
  // Reports
  "reports.all",
  "reports.own",
  // Inbox, campaigns, workflows
  "inbox.use",
  "campaigns.manage",
  "workflows.manage",
  // AI agent config, phone numbers, WhatsApp setup
  "ai.manage",
  // Calls
  "calls.listen",
  "calls.trigger",
  "calls.own",
  // Tasks, team chat
  "tasks.use",
  "chat.use",
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export const ROLES = ["owner", "manager", "receptionist", "staff"] as const;
export type Role = (typeof ROLES)[number];

const OWNER_ONLY: Permission[] = ["billing.manage", "tenant.delete", "tenant.domains"];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  manager: PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p)),
  receptionist: [
    "appointments.all",
    "clients.view",
    "clients.edit",
    "pos.sell",
    "inventory.view",
    "inbox.use",
    "calls.listen",
    "calls.trigger",
    "tasks.use",
    "chat.use",
  ],
  staff: ["appointments.own", "clients.own", "reports.own", "calls.own", "tasks.use", "chat.use"],
};

/** Permissions a role may never receive through overrides (owner-only stays owner-only). */
export function grantable(role: Role): Permission[] {
  return role === "owner" ? [...PERMISSIONS] : PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p));
}

export interface PermissionOverrides {
  grant?: string[];
  revoke?: string[];
}

const KNOWN = new Set<string>(PERMISSIONS);

export function isPermission(p: string): p is Permission {
  return KNOWN.has(p);
}

/** Effective permissions: role defaults + grants − revokes. Unknown keys and owner-only grants to non-owners are ignored. */
export function effectivePermissions(role: Role, overrides: PermissionOverrides | null | undefined): Permission[] {
  const set = new Set<Permission>(ROLE_PERMISSIONS[role]);
  const allowed = new Set(grantable(role));
  for (const p of overrides?.grant ?? []) if (isPermission(p) && allowed.has(p)) set.add(p);
  // Owners keep everything: an owner cannot be locked out of their own salon.
  if (role !== "owner") for (const p of overrides?.revoke ?? []) if (isPermission(p)) set.delete(p);
  return PERMISSIONS.filter((p) => set.has(p));
}

/** Role rank for "may this member manage that member" checks. */
export const ROLE_RANK: Record<Role, number> = { owner: 3, manager: 2, receptionist: 1, staff: 0 };
