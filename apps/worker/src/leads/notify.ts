// Copied from apps/api/src/modules/notify-user/notify-user.service.ts (NotifyUserService.notify, Dev B, Phase 14): the
// worker has no Nest container, so it writes the same in_app_notifications rows for active members and the same
// pg_notify('user_notice', …) payload in its transaction; the API's listener then updates the bell and sends the push
// after commit, as for a notice made in the API.
import { randomUUID } from "node:crypto";
import type { Tx } from "@salon/db";
// Dev B's shared check (one "/", no backslash, no control characters), as NotifyUserService uses.
import { safeLink } from "@salon/shared";

const NOTICE_CHANNEL = "user_notice";
const USERS_PER_NOTICE = 150;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface WorkerNotice {
  tenantId: string;
  userIds: string[];
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
}

export async function notifyUsers(tx: Tx, n: WorkerNotice): Promise<{ userIds: string[] }> {
  const wanted = [...new Set(n.userIds)];
  if (!wanted.length) return { userIds: [] };
  const active = await tx.membership.findMany({ where: { tenantId: n.tenantId, userId: { in: wanted }, status: "active" }, select: { userId: true } });
  const userIds = wanted.filter((u) => active.some((m) => m.userId === u));
  if (!userIds.length) return { userIds: [] };
  const type = cut(n.type, 40);
  const link = safeLink(n.link);
  await tx.inAppNotification.createMany({
    data: userIds.map((userId) => ({ tenantId: n.tenantId, userId, type, title: cut(n.title, 200), body: n.body ? cut(n.body, 1000) : null, link })),
  });
  for (let i = 0; i < userIds.length; i += USERS_PER_NOTICE) {
    // The same payload as the API's (bell and push on), checked by apps/api/test/lead-copies-parity.spec.ts.
    const notice = { tenantId: n.tenantId, userIds: userIds.slice(i, i + USERS_PER_NOTICE), type, link, bell: true, push: true, id: randomUUID() };
    await tx.$executeRaw`SELECT pg_notify(${NOTICE_CHANNEL}, ${JSON.stringify(notice)})`;
  }
  return { userIds };
}

/** The salon's active owners and managers. */
export async function heads(tx: Tx, tenantId: string): Promise<string[]> {
  const rows = await tx.membership.findMany({ where: { tenantId, status: "active", role: { in: ["owner", "manager"] } }, select: { userId: true } });
  return rows.map((r) => r.userId);
}
