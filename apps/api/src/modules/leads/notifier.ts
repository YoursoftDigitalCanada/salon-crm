// The in-app notices Phase 14 sends (lead_new, lead_assigned, task_assigned), through Dev B's NotifyUserService
// (apps/api/src/modules/notify-user/notify-user.service.ts; contract in the Phase 14 decisions). Built behind this small
// interface so leads and tasks don't depend on how notices are stored or pushed: app.module.ts provides USER_NOTIFIER
// with Dev B's service (which writes in_app_notifications rows for active members and, after commit, the bell and push).
import type { Tx } from "@salon/db";

export interface UserNotice {
  tenantId: string;
  userIds: string[];
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
}

export interface UserNotifier {
  /** Inside the caller's transaction. Returns the users actually notified. */
  notify(tx: Tx, n: UserNotice): Promise<{ userIds: string[] }>;
}

export const USER_NOTIFIER = Symbol("USER_NOTIFIER");
