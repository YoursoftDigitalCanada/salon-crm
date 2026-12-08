// The Calls page and a client's Calls tab (Phase 13; PLAN.md §2O, §8). Reading calls needs calls.listen (PLAN.md §7:
// owners, managers and the front desk; staff only have calls.own, which this page doesn't serve yet).
//
// POST /clients/:id/outbound-calls is the client profile's "Call with AI" (PLAN.md §8: "pick a reason → queue an
// outbound call"): it only queues the call, through the outbound module's queueOutboundCall (the worker's voice.dial
// places it, within calling hours and the client's wishes). It needs calls.trigger (PLAN.md §7: owners, managers and
// the front desk) and is audited in the same transaction. A call already waiting for the same client and reason (pending,
// scheduled or dialing: packages/db OutboundStatus) is returned with 200 and `alreadyQueued`, and nothing new is queued.
import { Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Query, Res } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { Public, ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { queueOutboundCallTx } from "../outbound/outbound.service";
import { type CallListQuery, callListQuerySchema, type ClientCallsQuery, clientCallsQuerySchema, type OutboundCallBody, outboundCallSchema, WAITING_OUTBOUND } from "./calls.schemas";
import { CallsService } from "./calls.service";
import { assertPlanRoom } from "../billing/limits";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;

@Controller()
export class CallsController {
  constructor(
    private readonly calls: CallsService,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  @RequirePerm("calls.listen")
  @Get("calls")
  list(@Auth() a: AuthContext, @Query(new ZodPipe(callListQuerySchema)) q: CallListQuery) {
    return this.calls.list(t(a), q);
  }

  @RequirePerm("calls.listen")
  @Get("calls/:id")
  one(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.calls.get(t(a), cid);
  }

  @RequirePerm("calls.listen")
  @Get("clients/:id/calls")
  forClient(@Auth() a: AuthContext, @Param("id", id) cid: string, @Query(new ZodPipe(clientCallsQuerySchema)) q: ClientCallsQuery) {
    return this.calls.forClient(t(a), cid, q);
  }

  @RequirePerm("calls.trigger")
  @Post("clients/:id/outbound-calls")
  async callWithAi(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(outboundCallSchema)) body: OutboundCallBody, @Res({ passthrough: true }) reply: FastifyReply) {
    const tt = t(a);
    const result = await withTenant(
      this.prisma,
      tt.tenantId,
      async (tx) => {
        // The client first (a deleted one's waiting call isn't returned): queueOutboundCallTx says why it can't be called.
        const client = await tx.client.findFirst({ where: { tenantId: tt.tenantId, id: cid, deletedAt: null }, select: { id: true } });
        // Two clicks at once queue one call.
        if (client) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tt.tenantId}:outbound:${cid}:${body.reason}`}, 0))`;
        const waiting = client && (await tx.outboundCall.findFirst({
          where: { tenantId: tt.tenantId, clientId: cid, reason: body.reason, deletedAt: null, status: { in: [...WAITING_OUTBOUND] } },
          orderBy: { createdAt: "asc" },
          select: { id: true, status: true, scheduledAt: true },
        }));
        if (waiting) return { ...waiting, alreadyQueued: true };
        // Phase 16: the plan's AI call minutes this month (none on a plan without the AI receptionist).
        if (client) await assertPlanRoom(tx, tt.tenantId, "aiMinutes");
        const queued = await queueOutboundCallTx(tx, tt.tenantId, { clientId: cid, reason: body.reason, scheduledAt: body.scheduledAt, source: "manual" });
        await this.audit.write(tx, { tenantId: tt.tenantId, userId: tt.userId, action: "outbound_call.queue", entity: "outbound_call", entityId: queued.id, ip: tt.ip, diff: { clientId: cid, reason: body.reason } });
        return { id: queued.id, status: queued.status, scheduledAt: queued.scheduledAt, alreadyQueued: false };
      },
      { userId: tt.userId },
    );
    void reply.status(result.alreadyQueued ? 200 : 201);
    return { id: result.id, status: result.status, scheduledAt: result.scheduledAt, reason: body.reason, alreadyQueued: result.alreadyQueued };
  }

  /** Plays a stored recording from a signed link (an <audio> can't send a token). Private cache only; never sniffed. */
  @Public()
  @Get("call-recordings/:id")
  async recording(@Param("id", id) rid: string, @Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    const r = await this.calls.openRecording(rid, q);
    if (!r) throw new NotFoundException({ code: "NOT_FOUND", message: "No such recording" });
    return reply
      .header("content-type", r.type)
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-site")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("referrer-policy", "no-referrer")
      .header("cache-control", "private, max-age=3600")
      .send(r.body);
  }
}
