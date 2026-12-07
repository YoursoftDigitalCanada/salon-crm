import { Body, Controller, Get, HttpCode, Inject, Post } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import { type NotificationsRead, notificationsReadSchema } from "@salon/shared";
import { Auth, type AuthContext, type TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

/**
 * The bell (PLAN.md §2 "notifications"): what the app told me in this salon, newest first (low stock since Phase 9;
 * more kinds come with messaging in Phase 10). Each person sees only their own.
 */
@Controller("notifications")
export class NotificationsController {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  @Get()
  list(@Auth() auth: AuthContext) {
    const a = auth as TenantAuth;
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const where = { tenantId: a.tenantId, userId: a.userId };
        const [rows, unread] = [
          await tx.inAppNotification.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 50,
          }),
          await tx.inAppNotification.count({ where: { ...where, readAt: null } }),
        ];
        return {
          unread,
          data: rows.map((n) => ({
            id: n.id,
            type: n.type,
            title: n.title,
            body: n.body,
            link: n.link,
            read: n.readAt !== null,
            at: n.createdAt.toISOString(),
          })),
        };
      },
      { userId: a.userId },
    );
  }

  @Post("read")
  @HttpCode(204)
  async read(
    @Auth() auth: AuthContext,
    @Body(new ZodPipe(notificationsReadSchema)) d: NotificationsRead,
  ) {
    const a = auth as TenantAuth;
    await withTenant(
      this.prisma,
      a.tenantId,
      (tx) =>
        tx.inAppNotification.updateMany({
          where: {
            tenantId: a.tenantId,
            userId: a.userId,
            readAt: null,
            ...(d.ids ? { id: { in: d.ids } } : {}),
          },
          data: { readAt: new Date() },
        }),
      { userId: a.userId },
    );
  }
}
