// The salon's AI receptionists and the dashboard's browser test call (PLAN.md §5 "AI agent: CRUD /agents (+
// /:id/test-call …)", §8 "AI Agent … browser test call"; review log #74, step 6). Neither the AI calling agent
// (ai-agent-platform, commit 00bfc6a) nor Pronto has a browser test call, so this is ours, built from our own pieces:
// settings.manage as the other Settings endpoints (channels.controller.ts), the salon's rows read inside the salon
// (withTenant, RLS), the audit log (AuditService), the VOICE_INTERNAL_TOKEN secret already shared with the voice
// service (voice-tools.controller.ts), and the voice service's own call flow (apps/voice incoming-calls.ts: a call is
// saved ringing, then the voice service answers it). The list the Settings card needs is GET /agents; the AI Agent
// page (Phase 13) reads one receptionist in full (GET /agents/:id), adds, changes and removes them (POST, PATCH,
// DELETE /agents/:id, a soft delete: deleted_at; refused (409) while a number the AI answers uses it, and numbers that
// only forward are left without a receptionist). The fields and
// their rules are agent-schema.ts. Every change is audited.
//
// POST /agents/:id/test-call saves a call (provider `browser`, inbound, ringing, "browser" for both numbers: there is
// no phone, so the caller is unknown and the booking tools refuse to book, as for a hidden number) and returns a
// one-time WebSocket URL on the voice service (VOICE_PUBLIC_URL) carrying a ticket signed with VOICE_INTERNAL_TOKEN
// (@salon/server-kit browser-test-token.ts) that names the salon and the call and expires in a minute. The voice service
// trusts it by its signature; it is used once because only a call still ringing can be started. A test call nobody
// joined is marked cancelled the next time the salon starts one (to be confirmed once the Calls page shows them, Phase 13).
import { Body, ConflictException, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, ServiceUnavailableException } from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { browserTestUrl, signBrowserTestTicket, ZodPipe } from "@salon/server-kit";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { AuditService } from "../../common/audit.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type AgentCreate, agentCreateSchema, type AgentUpdate, agentUpdateSchema } from "./agent-schema";

/** How long the browser has to open the call's WebSocket (it does so straight away). */
export const TEST_CALL_TICKET_MS = 60_000;
/**
 * When a test call nobody joined is given up: the ticket's minute, the voice service's 10 s to send `start` after the
 * socket opens (apps/voice media-streams.ts START_WITHIN_MS), and 5 s for clocks and the network.
 */
export const TEST_CALL_ABANDONED_MS = TEST_CALL_TICKET_MS + 10_000 + 5_000;

const id = new ParseUUIDPipe();
/** Everything the AI Agent page shows and edits. */
const full = {
  id: true,
  name: true,
  kind: true,
  voice: true,
  language: true,
  persona: true,
  greeting: true,
  transferNumber: true,
  afterHoursMode: true,
  enabledTools: true,
  vadConfig: true,
  reminderCallAfterHours: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;
/** The salon's numbers the AI answers (every mode but forward_only) with this receptionist. */
async function answering(tx: Tx, tenantId: string, agentId: string): Promise<string[]> {
  const rows = await tx.phoneNumber.findMany({ where: { tenantId, agentId, deletedAt: null, mode: { not: "forward_only" } }, select: { e164: true }, orderBy: { createdAt: "asc" } });
  return rows.map((n) => n.e164);
}
/** 409 naming the numbers that would be left answering nobody. */
function inUse(name: string, numbers: string[], doing: string) {
  return new ConflictException({
    code: "AGENT_IN_USE",
    message: `${name} still answers ${numbers.join(", ")}. Pick another receptionist for ${numbers.length === 1 ? "that number" : "those numbers"} before ${doing}.`,
    details: { numbers },
  });
}
const missing = () => new NotFoundException({ code: "NOT_FOUND", message: "Receptionist not found" });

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

  /** One receptionist, everything the AI Agent page edits, with the numbers it answers. */
  @RequirePerm("settings.manage")
  @Get(":id")
  async one(@Auth() a: AuthContext, @Param("id", id) agentId: string) {
    const t = a as TenantAuth;
    return withTenant(this.prisma, t.tenantId, async (tx) => {
      const agent = await tx.agent.findFirst({ where: { tenantId: t.tenantId, id: agentId, deletedAt: null }, select: { ...full, phoneNumbers: { where: { deletedAt: null }, select: { id: true, e164: true, mode: true }, orderBy: { createdAt: "asc" } } } });
      if (!agent) throw missing();
      return agent;
    });
  }

  @RequirePerm("settings.manage")
  @Post()
  @HttpCode(201)
  async create(@Auth() a: AuthContext, @Body(new ZodPipe(agentCreateSchema)) body: AgentCreate) {
    const t = a as TenantAuth;
    return withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const agent = await tx.agent.create({ data: { tenantId: t.tenantId, ...body, vadConfig: body.vadConfig ?? {} }, select: full });
        await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "agent.create", entity: "agent", entityId: agent.id, ip: t.ip, diff: { name: agent.name } });
        return agent;
      },
      { userId: t.userId },
    );
  }

  @RequirePerm("settings.manage")
  @Patch(":id")
  async update(@Auth() a: AuthContext, @Param("id", id) agentId: string, @Body(new ZodPipe(agentUpdateSchema)) body: AgentUpdate) {
    const t = a as TenantAuth;
    return withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const before = await tx.agent.findFirst({ where: { tenantId: t.tenantId, id: agentId, deletedAt: null }, select: full });
        if (!before) throw missing();
        // Only a live receptionist answers: pausing or drafting one that numbers rely on would leave them unanswered.
        if (body.status && body.status !== "live" && before.status === "live") {
          const numbers = await answering(tx, t.tenantId, before.id);
          if (numbers.length) throw inUse(before.name, numbers, `setting it to ${body.status}`);
        }
        const agent = await tx.agent.update({ where: { id: before.id }, data: body, select: full });
        const changed = Object.keys(body).filter((k) => JSON.stringify(before[k as keyof typeof before]) !== JSON.stringify(agent[k as keyof typeof agent]));
        await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "agent.update", entity: "agent", entityId: agent.id, ip: t.ip, diff: { changed } });
        return agent;
      },
      { userId: t.userId },
    );
  }

  @RequirePerm("settings.manage")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) agentId: string) {
    const t = a as TenantAuth;
    await withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const agent = await tx.agent.findFirst({ where: { tenantId: t.tenantId, id: agentId, deletedAt: null }, select: { id: true, name: true } });
        if (!agent) throw missing();
        // A number the AI answers would be left answering nobody: those must get another receptionist first.
        const numbers = await answering(tx, t.tenantId, agent.id);
        if (numbers.length) throw inUse(agent.name, numbers, "removing it");
        await tx.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
        // Its numbers that only forward stay the salon's, without a receptionist.
        const freed = await tx.phoneNumber.updateMany({ where: { tenantId: t.tenantId, agentId: agent.id, deletedAt: null }, data: { agentId: null } });
        await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "agent.delete", entity: "agent", entityId: agent.id, ip: t.ip, diff: { name: agent.name, numbersFreed: freed.count } });
      },
      { userId: t.userId },
    );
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
        if (!agent) throw missing();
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
