// The salon's phone numbers (Phase 13; PLAN.md §2O "Phone numbers: buy, forward an existing number, port in", §8
// "Phone numbers"): the list, and per number how calls are answered (mode), where they are put through (forward_to)
// and which AI receptionist answers. After ai-agent-platform's phone numbers (voice/phone-number.service.ts: list,
// assign an agent; e164.ts: numbers in E.164). Buying, forwarding set-up and porting are not here yet (see the Phase 13
// decisions); numbers are added by the admin seed for now. Owners and managers only (settings.manage), as the other
// settings and the AI receptionist's test call; every change is audited.
//
// Modes (packages/db NumberMode): ai_always (the AI answers every call), after_hours (the AI answers when the salon is
// closed), overflow (the AI answers when the salon's line is busy), no_answer (the AI answers when nobody picks up),
// forward_only (calls go straight to the salon's line). Every mode that rings the salon's line first or only
// (overflow, no_answer, forward_only) needs that line: forward_to, in E.164. Every mode but forward_only has the AI
// answer, so it needs a live receptionist. forward_to is never one of the salon's own numbers (no A→B→A loops).
import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { e164Schema } from "@salon/shared";
import { ZodPipe } from "@salon/server-kit";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { PRISMA } from "../../infra/infra.module";

export const NUMBER_MODES = ["ai_always", "after_hours", "overflow", "no_answer", "forward_only"] as const;
/** The modes that ring the salon's own line (forward_to). */
export const NEEDS_FORWARD: ReadonlyArray<(typeof NUMBER_MODES)[number]> = ["overflow", "no_answer", "forward_only"];

export const phoneNumberUpdateSchema = z
  .object({
    mode: z.enum(NUMBER_MODES, { message: "Pick how calls are answered" }),
    forwardTo: z.union([e164Schema, z.literal("").transform(() => null)]).nullable(),
    agentId: z.string().uuid("Pick a receptionist").nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type PhoneNumberUpdate = z.infer<typeof phoneNumberUpdateSchema>;

const id = new ParseUUIDPipe();
const select = {
  id: true,
  e164: true,
  provider: true,
  mode: true,
  forwardTo: true,
  status: true,
  monthlyCost: true,
  createdAt: true,
  agent: { select: { id: true, name: true, deletedAt: true } },
} as const;
/** The modes where the AI answers (all but forward_only): they need a live receptionist. */
export const aiAnswers = (mode: string) => mode !== "forward_only";
/** Digits only, for comparing numbers however they were written. */
const digits = (v: string) => v.replace(/\D/g, "");
const fieldError = (field: string, message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

function out(n: { id: string; e164: string; provider: string; mode: string; forwardTo: string | null; status: string; monthlyCost: { toFixed(d: number): string }; createdAt: Date; agent: { id: string; name: string; deletedAt: Date | null } | null }) {
  return { ...n, monthlyCost: n.monthlyCost.toFixed(2), agent: n.agent && !n.agent.deletedAt ? { id: n.agent.id, name: n.agent.name } : null };
}

@RequirePerm("settings.manage")
@Controller("phone-numbers")
export class PhoneNumbersController {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list(@Auth() a: AuthContext) {
    const t = a as TenantAuth;
    const rows = await withTenant(this.prisma, t.tenantId, (tx) => tx.phoneNumber.findMany({ where: { tenantId: t.tenantId, deletedAt: null }, orderBy: { createdAt: "asc" }, select }));
    return { data: rows.map(out) };
  }

  @NoImpersonation()
  @Patch(":id")
  async update(@Auth() a: AuthContext, @Param("id", id) nid: string, @Body(new ZodPipe(phoneNumberUpdateSchema)) body: PhoneNumberUpdate) {
    const t = a as TenantAuth;
    return withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const n = await tx.phoneNumber.findFirst({ where: { tenantId: t.tenantId, id: nid, deletedAt: null }, select });
        if (!n) throw new NotFoundException({ code: "NOT_FOUND", message: "Phone number not found" });
        const mode = body.mode ?? n.mode;
        const forwardTo = body.forwardTo !== undefined ? body.forwardTo : n.forwardTo;
        if (NEEDS_FORWARD.includes(mode) && !forwardTo) throw fieldError("forwardTo", "Enter the salon's number to put calls through to");
        if (forwardTo) {
          const own = await tx.phoneNumber.findMany({ where: { tenantId: t.tenantId, deletedAt: null }, select: { e164: true } });
          if (own.some((o) => digits(o.e164) === digits(forwardTo)))
            throw fieldError("forwardTo", digits(forwardTo) === digits(n.e164) ? "Calls can't be put through to this same number" : "Calls can't be put through to another of the salon's own numbers");
        }
        const agentId = body.agentId !== undefined ? body.agentId : n.agent && !n.agent.deletedAt ? n.agent.id : null;
        if (aiAnswers(mode) && !agentId) throw fieldError("agentId", "Pick a receptionist to answer calls");
        if (agentId && (body.agentId !== undefined || body.mode !== undefined)) {
          const agent = await tx.agent.findFirst({ where: { tenantId: t.tenantId, id: agentId, deletedAt: null }, select: { id: true, status: true } });
          if (!agent) throw fieldError("agentId", "Receptionist not found");
          if (aiAnswers(mode) && agent.status !== "live") throw fieldError("agentId", "Only a live receptionist can answer calls; set it live first");
        }
        const data = { ...(body.mode !== undefined ? { mode: body.mode } : {}), ...(body.forwardTo !== undefined ? { forwardTo: body.forwardTo } : {}), ...(body.agentId !== undefined ? { agentId: body.agentId } : {}) };
        const saved = await tx.phoneNumber.update({ where: { id: n.id }, data, select });
        await this.audit.write(tx, {
          tenantId: t.tenantId,
          userId: t.userId,
          action: "phone_number.update",
          entity: "phone_number",
          entityId: n.id,
          ip: t.ip,
          diff: { before: { mode: n.mode, forwardTo: n.forwardTo, agentId: n.agent?.id ?? null }, after: { mode: saved.mode, forwardTo: saved.forwardTo, agentId: saved.agent?.id ?? null } },
        });
        return out(saved);
      },
      { userId: t.userId },
    );
  }
}
