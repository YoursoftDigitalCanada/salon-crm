// The salon's AI receptionists and the dashboard's browser test call (PLAN.md §5 "AI agent: CRUD /agents (+
// /:id/test-call …)", §8 "AI Agent … browser test call"; review log #74, step 6). Neither the AI calling agent
// (ai-agent-platform, commit 00bfc6a) nor Pronto has a browser test call, so this is ours, built from our own pieces:
// settings.manage as the other Settings endpoints (channels.controller.ts), the salon's rows read inside the salon
// (withTenant, RLS), the audit log (AuditService), the VOICE_INTERNAL_TOKEN secret already shared with the voice
// service (voice-tools.controller.ts), and the voice service's own call flow (apps/voice incoming-calls.ts: a call is
// saved ringing, then the voice service answers it). Only the list the Settings card needs is here (GET /agents); the
// rest of /agents (create, edit, delete) comes with the AI Agent page.
//
// POST /agents/:id/test-call saves a call (provider `browser`, inbound, ringing, "browser" for both numbers: there is
// no phone, so the caller is unknown and the booking tools refuse to book, as for a hidden number) and returns a
// one-time WebSocket URL on the voice service (VOICE_PUBLIC_URL) carrying a ticket signed with VOICE_INTERNAL_TOKEN
// (@salon/server-kit browser-test-token.ts) that names the salon and the call and expires in a minute. The voice service
// trusts it by its signature; it is used once because only a call still ringing can be started. A test call nobody
// joined is marked cancelled the next time the salon starts one (to be confirmed once the Calls page shows them, Phase 13).
import { Controller, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post, ServiceUnavailableException } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { browserTestUrl, signBrowserTestTicket } from "@salon/server-kit";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { AuditService } from "../../common/audit.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";

/** How long the browser has to open the call's WebSocket (it does so straight away). */
export const TEST_CALL_TICKET_MS = 60_000;
/**
 * When a test call nobody joined is given up: the ticket's minute, the voice service's 10 s to send `start` after the
 * socket opens (apps/voice media-streams.ts START_WITHIN_MS), and 5 s for clocks and the network.
 */
export const TEST_CALL_ABANDONED_MS = TEST_CALL_TICKET_MS + 10_000 + 5_000;

const id = new ParseUUIDPipe();

@Controller("agents")
export class AgentsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  /** The salon's receptionists (not deleted), oldest first. */
  @RequirePerm("settings.manage")
  @Get()
  async list(@Auth() a: AuthContext) {
    const t = a as TenantAuth;
    const data = await withTenant(this.prisma, t.tenantId, (tx) =>
      tx.agent.findMany({ where: { tenantId: t.tenantId, deletedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, language: true, status: true } }),
    );
    return { data };
  }

  /** Starts a browser test call with this receptionist: the call, and where the browser connects. */
  @RequirePerm("settings.manage")
  @Post(":id/test-call")
  @HttpCode(201)
  async testCall(@Auth() a: AuthContext, @Param("id", id) agentId: string) {
    const t = a as TenantAuth;
    const secret = this.env.VOICE_INTERNAL_TOKEN;
    if (!secret) throw new ServiceUnavailableException({ code: "VOICE_NOT_SET_UP", message: "Test calls aren't available: the voice service isn't connected to this server yet (VOICE_INTERNAL_TOKEN)." });
    const now = new Date();
    const callId = await withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const agent = await tx.agent.findFirst({ where: { tenantId: t.tenantId, id: agentId, deletedAt: null }, select: { id: true } });
        if (!agent) throw new NotFoundException({ code: "NOT_FOUND", message: "Receptionist not found" });
        // Earlier test calls whose ticket ran out before the browser joined.
        await tx.call.updateMany({
          where: { tenantId: t.tenantId, provider: "browser", status: "ringing", createdAt: { lt: new Date(now.getTime() - TEST_CALL_ABANDONED_MS) } },
          data: { status: "cancelled", endReason: "not_joined", endedAt: now },
        });
        const call = await tx.call.create({
          data: { tenantId: t.tenantId, agentId: agent.id, direction: "inbound", fromE164: "browser", toE164: "browser", provider: "browser", status: "ringing", startedAt: now },
          select: { id: true },
        });
        await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "agent.test_call", entity: "call", entityId: call.id, ip: t.ip, diff: { agentId: agent.id } });
        return call.id;
      },
      { userId: t.userId },
    );
    const expiresAt = now.getTime() + TEST_CALL_TICKET_MS;
    const ticket = signBrowserTestTicket(secret, { tenantId: t.tenantId, callId, expiresAt });
    return { callId, url: browserTestUrl(this.env.VOICE_PUBLIC_URL, ticket), expiresAt: new Date(expiresAt).toISOString() };
  }
}
