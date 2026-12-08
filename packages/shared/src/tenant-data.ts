import { z } from "zod";

/**
 * Phase 17 (Dev B): a salon's own data (PLAN.md §L "Data export (GDPR/DPDP): full tenant export; account deletion";
 * §7 `GET /tenant/export`, `DELETE /tenant`). Owners only (permission tenant.delete).
 */

/** Days between deleting a salon and erasing it for good (the API's TENANT_PURGE_DAYS; this is its default). */
export const TENANT_PURGE_DAYS_DEFAULT = 30;

/**
 * Phase 17 review (item 6): who asks to delete the salon or take all of its data out proves it is them again: the
 * password when they have one, else a 6-digit code emailed to them (POST /tenant/reauth-code; 10 minutes, 5 tries), and
 * the code of their authenticator app when two-factor sign-in is on.
 */
export const tenantReauthSchema = z.object({
  password: z.string().max(200).optional(),
  /** The authenticator app's code (two-factor sign-in on). */
  code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code").optional(),
  /** The code emailed by POST /tenant/reauth-code (people who sign in with Google only). */
  emailCode: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code").optional(),
});
export type TenantReauth = z.infer<typeof tenantReauthSchema>;

/** POST /tenant/export: the same proof as deleting (all of the salon's data leaves the system). */
export const tenantExportSchema = tenantReauthSchema.default({});
export type TenantExport = TenantReauth;

/** DELETE /tenant: type the salon's web address name (slug) to confirm, plus the proof above. */
export const tenantDeleteSchema = tenantReauthSchema.extend({
  confirm: z.string().trim().min(1, "Type the salon's booking address name to confirm").max(100),
});
export type TenantDelete = z.infer<typeof tenantDeleteSchema>;

/** GET /me/deleted-tenants: the salons the signed-in owner deleted and can still restore. */
export interface DeletedTenant {
  id: string;
  name: string;
  slug: string;
  deletedAt: string;
  restoreUntil: string;
}
