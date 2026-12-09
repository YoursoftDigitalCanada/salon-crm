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
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from "@nestjs/common";
import { pgErrorCode, PG, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { e164Schema, type PhoneNumberAdd, phoneNumberAddSchema } from "@salon/shared";
import { ZodPipe } from "@salon/server-kit";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { PRISMA } from "../../infra/infra.module";
import { assertPlanRoom } from "../billing/limits";
import { VoiceAccountService } from "./voice-account.service";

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
/** A call on a number still holds it this long after its last change at most (as the dialler's sweep: IN_PROGRESS_STALE_MS). */
const CALL_IN_USE_MS = 4 * 60 * 60_000;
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
type NumberModeName = (typeof NUMBER_MODES)[number];
/** A number connected to another salon: never which one. */
const taken = () =>
  new ConflictException({
    code: "NUMBER_TAKEN",
    message: "This number is already connected to another salon. If it's yours, contact support.",
    fields: { e164: ["This number is already connected to another salon. If it's yours, contact support."] },
  });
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
    private readonly voice: VoiceAccountService,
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
        await this.answering(tx, t.tenantId, n.e164, body, { mode: n.mode, forwardTo: n.forwardTo, agentId: n.agent && !n.agent.deletedAt ? n.agent.id : null });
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

  /**
   * How a number is answered, checked as PATCH always has: a mode that rings the salon's line needs it (never one of the
   * salon's own numbers), a mode where the AI answers needs a live receptionist. `body` is what changes; `current` what
   * the number has now (a new number: the defaults).
   */
  private async answering(
    tx: Tx,
    tenantId: string,
    e164: string,
    body: { mode?: NumberModeName; forwardTo?: string | null; agentId?: string | null },
    current: { mode: NumberModeName; forwardTo: string | null; agentId: string | null },
  ): Promise<{ mode: NumberModeName; forwardTo: string | null; agentId: string | null }> {
    const mode = body.mode ?? current.mode;
    const forwardTo = body.forwardTo !== undefined ? body.forwardTo : current.forwardTo;
    if (NEEDS_FORWARD.includes(mode) && !forwardTo) throw fieldError("forwardTo", "Enter the salon's number to put calls through to");
    if (forwardTo) {
      const own = await tx.phoneNumber.findMany({ where: { tenantId, deletedAt: null }, select: { e164: true } });
      if (digits(forwardTo) === digits(e164)) throw fieldError("forwardTo", "Calls can't be put through to this same number");
      if (own.some((o) => digits(o.e164) === digits(forwardTo))) throw fieldError("forwardTo", "Calls can't be put through to another of the salon's own numbers");
    }
    const agentId = body.agentId !== undefined ? body.agentId : current.agentId;
    if (aiAnswers(mode) && !agentId) throw fieldError("agentId", "Pick a receptionist to answer calls");
    if (agentId && (body.agentId !== undefined || body.mode !== undefined)) {
      const agent = await tx.agent.findFirst({ where: { tenantId, id: agentId, deletedAt: null }, select: { id: true, status: true } });
      if (!agent) throw fieldError("agentId", "Receptionist not found");
      if (aiAnswers(mode) && agent.status !== "live") throw fieldError("agentId", "Only a live receptionist can answer calls; set it live first");
    }
    return { mode, forwardTo, agentId };
  }

  /**
   * Phase 18A: one of the salon's own Twilio numbers. Only with the salon's own Twilio account connected for calls
   * (Settings → Channels → Phone calls), and only a number that is in that account (Twilio is asked, and the number's
   * sid kept). A number is one salon's: one connected elsewhere is refused without saying where. Counts against the
   * plan's phone numbers. The answer carries the URL to set as the number's "A call comes in" webhook in Twilio.
   */
  @NoImpersonation()
  @Post()
  async add(@Auth() a: AuthContext, @Body(new ZodPipe(phoneNumberAddSchema)) body: PhoneNumberAdd) {
    const t = a as TenantAuth;
    const e164 = body.e164;
    const how0 = { mode: body.mode, forwardTo: body.forwardTo, agentId: body.agentId };
    const none = { mode: "ai_always" as const, forwardTo: null, agentId: null };
    // What the salon itself decides is checked first (its receptionist, its line), so another salon's id is refused as
    // not found before Twilio is asked anything; it is checked again inside the save.
    const mine = await withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        const row = await tx.phoneNumber.findFirst({ where: { tenantId: t.tenantId, e164 }, select: { id: true, deletedAt: true } });
        if (row && !row.deletedAt) throw fieldError("e164", "This number is already one of the salon's numbers");
        await this.answering(tx, t.tenantId, e164, how0, none);
        return row;
      },
      { userId: t.userId },
    );
    // Asked of Twilio outside the transaction (a slow answer must not hold it).
    const found = await this.voice.numberInAccount(t, e164);
    return withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        await this.voice.lock(tx, t.tenantId);
        await this.voice.stillAccount(tx, t.tenantId, found.accountSid);
        const how = await this.answering(tx, t.tenantId, e164, how0, none);
        await assertPlanRoom(tx, t.tenantId, "phoneNumbers");
        const data = { provider: "twilio" as const, providerSid: found.providerSid, ownAccount: true, status: "active", mode: how.mode, forwardTo: how.forwardTo, agentId: how.agentId };
        // A number the salon had before (removed by support): the same row again.
        const saved = await (mine ? tx.phoneNumber.update({ where: { id: mine.id }, data: { ...data, deletedAt: null }, select }) : tx.phoneNumber.create({ data: { ...data, tenantId: t.tenantId, e164 }, select })).catch(
          (err: unknown) => {
            if (pgErrorCode(err) === PG.uniqueViolation) throw taken();
            throw err;
          },
        );
        await this.audit.write(tx, {
          tenantId: t.tenantId,
          userId: t.userId,
          action: "phone_number.add",
          entity: "phone_number",
          entityId: saved.id,
          ip: t.ip,
          diff: { e164, ownAccount: true, mode: how.mode, forwardTo: how.forwardTo, agentId: how.agentId },
        });
        return { ...out(saved), webhookUrl: this.voice.webhookUrl };
      },
      { userId: t.userId },
    );
  }

  /**
   * Phase 18A: removes one of the salon's own Twilio numbers (one support set up stays: support removes it). The row is
   * deleted, not hidden, so the number can be connected again later, here or by whoever has it in Twilio next; its
   * calls stay, with the number written on them. The number itself stays in the salon's Twilio account.
   */
  @NoImpersonation()
  @Delete(":id")
  async remove(@Auth() a: AuthContext, @Param("id", id) nid: string) {
    const t = a as TenantAuth;
    return withTenant(
      this.prisma,
      t.tenantId,
      async (tx) => {
        await this.voice.lock(tx, t.tenantId);
        const n = await tx.phoneNumber.findFirst({ where: { tenantId: t.tenantId, id: nid, deletedAt: null }, select: { id: true, e164: true, ownAccount: true } });
        if (!n) throw new NotFoundException({ code: "NOT_FOUND", message: "Phone number not found" });
        if (!n.ownAccount) throw new BadRequestException({ code: "NUMBER_NOT_OWN", message: "This number was set up for the salon by support: ask them to remove it." });
        // Phase 18 review: not while a call on it is going (ringing, being dialled or in progress): wait for it to end. A
        // call keeps its own account (calls.own_account) either way; a row stuck longer than the dialler's sweep waits
        // (IN_PROGRESS_STALE_MS in apps/worker/src/voice/dial.ts) doesn't hold the number.
        const since = new Date(Date.now() - CALL_IN_USE_MS);
        const busy =
          (await tx.call.count({ where: { tenantId: t.tenantId, phoneNumberId: n.id, deletedAt: null, status: { in: ["queued", "ringing", "in_progress"] }, updatedAt: { gt: since } } })) +
          (await tx.outboundCall.count({ where: { tenantId: t.tenantId, deletedAt: null, status: { in: ["dialing", "in_progress"] }, updatedAt: { gt: since }, call: { is: { phoneNumberId: n.id } } } }));
        if (busy > 0) throw new ConflictException({ code: "VOICE_NUMBER_IN_USE", message: "A call on this number is still going. Remove it once the call has ended." });
        await tx.phoneNumber.delete({ where: { id: n.id } });
        await this.audit.write(tx, { tenantId: t.tenantId, userId: t.userId, action: "phone_number.remove", entity: "phone_number", entityId: n.id, ip: t.ip, diff: { e164: n.e164, ownAccount: true } });
        return { removed: true };
      },
      { userId: t.userId },
    );
  }
}
