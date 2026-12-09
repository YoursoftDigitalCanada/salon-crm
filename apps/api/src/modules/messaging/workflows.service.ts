// The workflow engine (PLAN.md §2I "Workflow builder: trigger → conditions → actions … on/off, run log", §5.9
// workflows/workflow_runs, §9 workflow.tick and birthday/reactivation daily; review log #45).
//
// A workflow starts a run for one client when its trigger happens: a visit is finished (at once), the client's birthday
// (from 09:00 in the salon's time zone), or the client hasn't been in for N days (the same). Each run has a key, so the
// same thing never starts twice: one per visit, one per client per birthday year, one per lapse (the date of the last
// visit). The run checks its conditions once, at the start, then does its steps in order: send a message, wait, add a
// tag, create a task. A wait parks the run until it's due; a scan every minute picks those up. A step that fails stops
// the run, with the reason in its log.
//
// Messages go where booking messages go (email, plus one chat channel), in the salon's text or the default, in the
// client's language. Marketing (we-miss-you, birthday) goes only by the channels the client consents to (CASL, review
// log #44), ends with the salon's details and an unsubscribe link, and is checked again when it's sent.
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { isMarketingEvent, isNoticeEvent, localDate, localToInstant, messageLocale, type MessageLocale, needsFooter, renderTemplate, sessionsLeft, waParams } from "@salon/domain";
import { type OutboundReason, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  BEFORE_END_TRIGGERS,
  CALL_REASON_TRIGGERS,
  callReasonAllowed,
  callReasonToOutbound,
  WORKFLOW_PRESETS,
  type WorkflowCondition,
  type WorkflowMessage,
  type WorkflowPreset,
  type WorkflowRunsQuery,
  type WorkflowSave,
  type WorkflowTrigger,
  workflowConditionSchema,
  workflowStepSchema,
} from "@salon/shared";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { queueOutboundCallTx } from "../outbound/outbound.service";
import { clientChannels, visitWhen } from "./events.service";
import { type MarketingChannel, MarketingConsentService } from "./marketing-consent.service";
import { NotifyService } from "./notify.service";
import { TemplatesService } from "./templates.service";
import { WaTemplatesService } from "../whatsapp/wa-templates.service";
import { MessagingRulesService } from "./rules.service";

const QUEUE = "workflows";
const TICK_EVERY_MS = 60_000;
const DAILY_EVERY_MS = 15 * 60_000;
/** Calendar triggers start from 09:00 in the salon's time zone (PLAN.md §9). */
const DAILY_FROM_MIN = 9 * 60;
/** A lapse is caught within a week of day N, so a scan missed while the server was down isn't a client missed. */
const LAPSE_GRACE_DAYS = 6;
const PER_SCAN = 2000;

type Job = { kind: "tick" | "daily" };
export type RunOutcome = "conditions" | "sent" | "skipped" | "waiting" | "tagged" | "task" | "mocked" | "call_queued" | "failed" | "done";
export interface RunLog {
  at: string;
  step: number | null;
  outcome: RunOutcome;
  detail?: string;
}

/** The ready-made workflows' names, in the salon's language. */
const PRESET_NAMES: Record<WorkflowPreset, Record<MessageLocale, string>> = {
  thank_you: { en: "Thank you after a visit", fr: "Merci après une visite", es: "Agradecimiento tras la visita", pt: "Agradecimento após a visita", it: "Ringraziamento dopo la visita", hi: "विज़िट के बाद धन्यवाद" },
  birthday: { en: "Birthday wishes", fr: "Vœux d'anniversaire", es: "Felicitación de cumpleaños", pt: "Parabéns de aniversário", it: "Auguri di compleanno", hi: "जन्मदिन की शुभकामनाएँ" },
  rebook: { en: "Time to rebook", fr: "Le moment de reprendre rendez-vous", es: "Hora de volver a reservar", pt: "Hora de reagendar", it: "È ora di riprenotare", hi: "फिर से बुक करने का समय" },
  package_expiring: { en: "Package running out", fr: "Forfait bientôt terminé", es: "Bono a punto de vencer", pt: "Pacote a vencer", it: "Pacchetto in scadenza", hi: "पैकेज खत्म होने वाला है" },
  membership_ending: { en: "Membership ending", fr: "Abonnement bientôt terminé", es: "Membresía a punto de terminar", pt: "Assinatura a terminar", it: "Abbonamento in scadenza", hi: "सदस्यता खत्म होने वाली है" },
  reactivation: { en: "We miss you (60 days)", fr: "Vous nous manquez (60 jours)", es: "Te echamos de menos (60 días)", pt: "Sentimos sua falta (60 dias)", it: "Ci manchi (60 giorni)", hi: "आपकी याद आती है (60 दिन)" },
};

/** "2026-12-08" moved by n days. */
const shiftDay = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

const stepsOf = (j: unknown) => z.array(workflowStepSchema).parse(j);
const conditionsOf = (j: unknown) => z.array(workflowConditionSchema).parse(j);

@Injectable()
export class WorkflowsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Workflows");
  private q?: OpenQueue<Job>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly templates: TemplatesService,
    private readonly channels: ChannelsService,
    private readonly consent: MarketingConsentService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly waTemplates: WaTemplatesService,
    private readonly rules: MessagingRulesService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Job>(this.env, QUEUE, (j) => (j.kind === "daily" ? this.daily() : this.tick()).then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("workflow-tick", { every: TICK_EVERY_MS }, { name: "tick", data: { kind: "tick" } });
      await this.q.queue.upsertJobScheduler("workflow-daily", { every: DAILY_EVERY_MS }, { name: "daily", data: { kind: "daily" } });
    } catch (err) {
      this.log.warn(`workflow scans not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /* ---------------- starting runs ---------------- */

  /** A visit was finished: start the salon's switched-on workflows for it. Never throws. */
  async visitCompleted(tenantId: string, appointmentId: string, now = Date.now()): Promise<number> {
    return this.appointmentEvent(tenantId, appointmentId, "appointment.completed", now);
  }

  /** A booking was marked as a no-show (Phase 13): start the salon's `appointment.no_show` workflows, once per booking. Never throws. */
  async noShow(tenantId: string, appointmentId: string, now = Date.now()): Promise<number> {
    return this.appointmentEvent(tenantId, appointmentId, "appointment.no_show", now);
  }

  private async appointmentEvent(tenantId: string, appointmentId: string, trigger: "appointment.completed" | "appointment.no_show", now: number): Promise<number> {
    try {
      const status = trigger === "appointment.completed" ? "completed" : "no_show";
      const ids = await withTenant(this.prisma, tenantId, async (tx) => {
        if (!(await this.open(tx, tenantId))) return [];
        const a = await tx.appointment.findFirst({ where: { tenantId, id: appointmentId, deletedAt: null, status }, select: { clientId: true } });
        if (!a?.clientId) return [];
        const flows = await tx.workflow.findMany({ where: { tenantId, triggerType: trigger, isActive: true, deletedAt: null }, select: { id: true } });
        // One run per workflow and booking (the run key; a different workflow per trigger, so the keys can't meet).
        return this.start(tx, tenantId, flows.map((f) => ({ workflowId: f.id, subjectType: "appointment", subjectId: appointmentId, runKey: appointmentId })), now);
      });
      for (const id of ids) await this.advance(tenantId, id, now);
      return ids.length;
    } catch (err) {
      this.log.warn(`workflows for ${trigger} ${appointmentId} not started: ${String(err)}`);
      return 0;
    }
  }

  /** Messages on and the salon able to use the app. */
  private async open(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { enabledModules: true, status: true } });
    return t.enabledModules.includes("notifications") && ["trial", "active", "past_due"].includes(t.status);
  }

  /** New runs, due now; the ones that already exist (same workflow and key) are left alone. Returns the new ids. */
  private async start(tx: Tx, tenantId: string, runs: { workflowId: string; subjectType: "appointment" | "client" | "package" | "membership"; subjectId: string; runKey: string }[], now: number): Promise<string[]> {
    if (!runs.length) return [];
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO workflow_runs (id, tenant_id, workflow_id, subject_type, subject_id, run_key, status, current_step, next_run_at, log, created_at, updated_at)
      SELECT gen_random_uuid(), ${tenantId}::uuid, r.workflow_id, r.subject_type, r.subject_id, r.run_key, 'queued', 0, ${new Date(now)}, '[]'::jsonb, now(), now()
        FROM jsonb_to_recordset(${JSON.stringify(runs.map((r) => ({ workflow_id: r.workflowId, subject_type: r.subjectType, subject_id: r.subjectId, run_key: r.runKey })))}::jsonb)
             AS r(workflow_id uuid, subject_type text, subject_id uuid, run_key text)
      ON CONFLICT (tenant_id, workflow_id, run_key) DO NOTHING
      RETURNING id`;
    return rows.map((r) => r.id);
  }

  /**
   * Birthdays and lapses, from 09:00 in each salon's time zone. Runs every 15 minutes; the run keys make a second scan
   * on the same day start nothing new. Then the due runs go.
   */
  async daily(now = Date.now()): Promise<{ started: number }> {
    const flows = await this.prisma.$queryRaw<{ tenant_id: string; id: string; timezone: string }[]>`SELECT tenant_id, id, timezone FROM app_daily_workflows()`;
    let started = 0;
    for (const f of flows) {
      try {
        const today = localDate(now, f.timezone);
        const from = localToInstant(today, DAILY_FROM_MIN, f.timezone);
        if (from === null || now < from) continue;
        started += (await withTenant(this.prisma, f.tenant_id, (tx) => this.dailyFor(tx, f.tenant_id, f.id, today, f.timezone, now))).length;
      } catch (err) {
        this.log.warn(`daily workflow ${f.id} not scanned: ${String(err)}`);
      }
    }
    await this.tick(now);
    return { started };
  }

  private async dailyFor(tx: Tx, tenantId: string, workflowId: string, today: string, tz: string, now: number): Promise<string[]> {
    const w = await tx.workflow.findFirst({ where: { tenantId, id: workflowId, isActive: true, deletedAt: null } });
    if (!w) return [];
    if (w.triggerType === "client.birthday") {
      // 29 February birthdays are kept on the 28th in other years.
      const md = [today.slice(5)];
      if (today.slice(5) === "02-28" && !isLeap(Number(today.slice(0, 4)))) md.push("02-29");
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM clients WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND birthday IS NOT NULL
           AND to_char(birthday, 'MM-DD') = ANY (${md}::text[])
         ORDER BY id LIMIT ${PER_SCAN}`;
      const year = today.slice(0, 4);
      return this.start(tx, tenantId, rows.map((r) => ({ workflowId, subjectType: "client", subjectId: r.id, runKey: `birthday:${year}:${r.id}` })), now);
    }
    if (w.triggerType === "client.no_visit") {
      const days = Number((w.triggerConfig as { days?: number }).days);
      if (!Number.isInteger(days) || days < 1) return [];
      // Last visit between N and N + a week ago (local days), and nothing booked ahead.
      const lo = localToInstant(shiftDay(today, -(days + LAPSE_GRACE_DAYS)), 0, tz);
      const hi = localToInstant(shiftDay(today, -days + 1), 0, tz);
      if (lo === null || hi === null) return [];
      const rows = await tx.$queryRaw<{ id: string; last: Date }[]>`
        SELECT c.id, c.last_visit_at AS last FROM clients c
         WHERE c.tenant_id = ${tenantId}::uuid AND c.deleted_at IS NULL
           AND c.last_visit_at >= ${new Date(lo)} AND c.last_visit_at < ${new Date(hi)}
           AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.tenant_id = c.tenant_id AND a.client_id = c.id AND a.deleted_at IS NULL
                             AND a.status IN ('pending', 'confirmed') AND a.starts_at > ${new Date(now)})
         ORDER BY c.id LIMIT ${PER_SCAN}`;
      return this.start(tx, tenantId, rows.map((r) => ({ workflowId, subjectType: "client", subjectId: r.id, runKey: `lapse:${r.last.toISOString()}:${r.id}` })), now);
    }
    if (w.triggerType === "client.rebook_due") {
      // Review log #66: a finished visit with a service that has a rebooking interval, that many days ago (local days,
      // within a week, as for a lapse), the client hasn't had that service since and has nothing booked ahead. One run
      // per visit, whatever number of its services are due.
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT a.id FROM appointments a
          JOIN appointment_items i ON i.tenant_id = a.tenant_id AND i.appointment_id = a.id AND i.deleted_at IS NULL
          JOIN services sv ON sv.tenant_id = a.tenant_id AND sv.id = i.service_id AND sv.rebook_interval_days IS NOT NULL
          JOIN clients c ON c.tenant_id = a.tenant_id AND c.id = a.client_id AND c.deleted_at IS NULL
         WHERE a.tenant_id = ${tenantId}::uuid AND a.deleted_at IS NULL AND a.status = 'completed'
           AND (a.starts_at AT TIME ZONE ${tz})::date + sv.rebook_interval_days BETWEEN ${shiftDay(today, -LAPSE_GRACE_DAYS)}::date AND ${today}::date
           AND NOT EXISTS (SELECT 1 FROM appointments a2 JOIN appointment_items i2 ON i2.tenant_id = a2.tenant_id AND i2.appointment_id = a2.id AND i2.deleted_at IS NULL
                            WHERE a2.tenant_id = a.tenant_id AND a2.client_id = a.client_id AND a2.deleted_at IS NULL AND a2.id <> a.id
                              AND a2.status = 'completed' AND a2.starts_at > a.starts_at AND i2.service_id = i.service_id)
           AND NOT EXISTS (SELECT 1 FROM appointments f WHERE f.tenant_id = a.tenant_id AND f.client_id = a.client_id AND f.deleted_at IS NULL
                              AND f.status IN ('pending', 'confirmed') AND f.starts_at > ${new Date(now)})
         ORDER BY a.id LIMIT ${PER_SCAN}`;
      return this.start(tx, tenantId, rows.map((r) => ({ workflowId, subjectType: "appointment", subjectId: r.id, runKey: `rebook:${r.id}` })), now);
    }
    if (w.triggerType === "client.package_expiring" || w.triggerType === "client.membership_ending") {
      // Review log #67: N days (local) before a package with sessions left expires, or before the last paid period of a
      // membership ends (a renewal adds a later period of the same plan, so a renewed one isn't reminded). Caught on any
      // scan until the end itself, once per package or period.
      const days = Number((w.triggerConfig as { days?: number }).days);
      if (!Number.isInteger(days) || days < 1) return [];
      const until = shiftDay(today, days);
      if (w.triggerType === "client.package_expiring") {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT cp.id FROM client_packages cp
            JOIN clients c ON c.tenant_id = cp.tenant_id AND c.id = cp.client_id AND c.deleted_at IS NULL
           WHERE cp.tenant_id = ${tenantId}::uuid AND cp.deleted_at IS NULL
             AND cp.expires_at > ${new Date(now)} AND (cp.expires_at AT TIME ZONE ${tz})::date <= ${until}::date
             AND EXISTS (SELECT 1 FROM jsonb_array_elements(cp.remaining) r WHERE COALESCE((r->>'left')::int, 0) > 0)
           ORDER BY cp.id LIMIT ${PER_SCAN}`;
        return this.start(tx, tenantId, rows.map((r) => ({ workflowId, subjectType: "package", subjectId: r.id, runKey: `package:${r.id}` })), now);
      }
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT m.id FROM client_memberships m
          JOIN clients c ON c.tenant_id = m.tenant_id AND c.id = m.client_id AND c.deleted_at IS NULL
         WHERE m.tenant_id = ${tenantId}::uuid AND m.deleted_at IS NULL AND m.status = 'active'
           AND m.current_period_end > ${new Date(now)} AND (m.current_period_end AT TIME ZONE ${tz})::date <= ${until}::date
           AND NOT EXISTS (SELECT 1 FROM client_memberships n WHERE n.tenant_id = m.tenant_id AND n.client_id = m.client_id AND n.plan_id = m.plan_id
                              AND n.deleted_at IS NULL AND n.status = 'active' AND n.current_period_end > m.current_period_end)
         ORDER BY m.id LIMIT ${PER_SCAN}`;
      return this.start(tx, tenantId, rows.map((r) => ({ workflowId, subjectType: "membership", subjectId: r.id, runKey: `membership:${r.id}` })), now);
    }
    return [];
  }

  /** Every run whose next step is due, across salons. */
  async tick(now = Date.now()): Promise<{ advanced: number }> {
    const due = await this.prisma.$queryRaw<{ tenant_id: string; id: string }[]>`SELECT tenant_id, id FROM app_workflow_runs_due(${new Date(now)}, 1000)`;
    for (const r of due) await this.advance(r.tenant_id, r.id, now);
    return { advanced: due.length };
  }

  /* ---------------- running ---------------- */

  /** Does a run's steps from where it is, until a wait or the end. Never throws. */
  async advance(tenantId: string, runId: string, now = Date.now()): Promise<void> {
    let queued: string[] = [];
    try {
      const out = await withTenant(
        this.prisma,
        tenantId,
        async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM workflow_runs WHERE id = ${runId}::uuid AND tenant_id = ${tenantId}::uuid
               AND status = 'queued' AND next_run_at <= ${new Date(now)} FOR UPDATE SKIP LOCKED`;
          if (!locked.length) return null;
          const run = await tx.workflowRun.findUniqueOrThrow({ where: { id: runId }, include: { workflow: true } });
          const w = run.workflow;
          if (!w.isActive || w.deletedAt) return null;
          const log = [...((run.log as unknown as RunLog[]) ?? [])];
          const note = (step: number | null, outcome: RunOutcome, detail?: string) => log.push({ at: new Date(now).toISOString(), step, outcome, ...(detail ? { detail } : {}) });
          const save = (data: { status: "queued" | "completed" | "failed"; currentStep: number; nextRunAt: Date | null }) =>
            tx.workflowRun.update({ where: { id: runId }, data: { ...data, log: log as unknown as Prisma.InputJsonValue } });

          const subject = await this.subject(tx, tenantId, run.subjectType, run.subjectId);
          if (!subject) {
            note(null, "failed", "client_gone");
            await save({ status: "failed", currentStep: run.currentStep, nextRunAt: null });
            return { ids: [], status: "failed" };
          }
          const steps = stepsOf(w.steps);
          if (run.currentStep === 0 && !log.length) {
            const unmet = await this.unmet(tx, tenantId, subject.client.id, conditionsOf(w.conditions));
            if (unmet) {
              note(null, "conditions", unmet);
              await save({ status: "completed", currentStep: 0, nextRunAt: null });
              return { ids: [], status: "completed" };
            }
          }
          const ids: string[] = [];
          for (let i = run.currentStep; i < steps.length; i++) {
            const s = steps[i]!;
            try {
              if (s.type === "wait") {
                note(i, "waiting", String(s.hours));
                await save({ status: "queued", currentStep: i + 1, nextRunAt: new Date(now + s.hours * 3_600_000) });
                return { ids, status: "queued" };
              }
              if (s.type === "send_message") {
                const r = await this.send(tx, tenantId, runId, i, s.event, subject, now);
                ids.push(...r.ids);
                note(i, r.ids.length ? "sent" : "skipped", r.detail);
              } else if (s.type === "add_tag") {
                const tag = await tx.tag.findFirst({ where: { tenantId, id: s.tagId, deletedAt: null }, select: { id: true, name: true } });
                if (!tag) throw new Error("tag_gone");
                await tx.clientTag.upsert({ where: { clientId_tagId: { clientId: subject.client.id, tagId: tag.id } }, create: { tenantId, clientId: subject.client.id, tagId: tag.id }, update: {} });
                note(i, "tagged", tag.name);
              } else if (s.type === "send_whatsapp") {
                const r = await this.sendWhatsApp(tx, tenantId, runId, i, s.event, subject, now);
                if (r.id) ids.push(r.id);
                note(i, r.id ? "sent" : "skipped", r.detail);
              } else if (s.type === "ai_call") {
                // Queued for the voice agent (Phase 13): voice.dial places it (calling hours, DND, consent, retries).
                // Once per run and step (a step run again after a crash doesn't queue a second call).
                const c = subject.client;
                // Review item 12: the reason must still suit the trigger when the step runs (a workflow saved before the
                // rule, or edited around it), not only when it is saved.
                if (!callReasonAllowed(s.reason, w.triggerType as WorkflowTrigger)) note(i, "skipped", CALL_REASON_TRIGGERS[s.reason].message);
                else if (!c.phoneE164?.startsWith("+")) note(i, "skipped", "no_contact");
                else {
                  await queueOutboundCallTx(tx, tenantId, {
                    clientId: c.id,
                    reason: callReasonToOutbound(s.reason) as OutboundReason,
                    source: "workflow",
                    refType: "workflow_run",
                    refId: runId,
                    workflowRunId: runId,
                    dedupeKey: `wf:${runId}:${i}:call`,
                    scheduledAt: new Date(now),
                  });
                  note(i, "call_queued", s.reason);
                }
              } else if (s.type === "create_task") {
                // Review item 17: once per run and step, as the call step (a step run again makes no second task).
                const made = await tx.task.createMany({
                  data: [{ tenantId, title: s.title, clientId: subject.client.id, appointmentId: subject.appointment?.id ?? null, dueAt: s.dueInHours === null ? null : new Date(now + s.dueInHours * 3_600_000), dedupeKey: `wf:${runId}:${i}:task` }],
                  skipDuplicates: true,
                });
                note(i, made.count ? "task" : "skipped", made.count ? s.title : "task_exists");
              }
            } catch (err) {
              note(i, "failed", err instanceof Error ? err.message.slice(0, 200) : String(err));
              await save({ status: "failed", currentStep: i, nextRunAt: null });
              return { ids, status: "failed" };
            }
          }
          note(null, "done");
          await save({ status: "completed", currentStep: steps.length, nextRunAt: null });
          return { ids, status: "completed" };
        },
        { timeout: 30_000 },
      );
      if (!out) return;
      queued = out.ids;
      this.realtime.toTenant(tenantId, "workflows.run", { id: runId, status: out.status });
    } catch (err) {
      this.log.warn(`workflow run ${runId} not advanced: ${String(err)}`);
    }
    for (const id of queued) await this.notify.kick(tenantId, id);
  }

  /** The client a run is for (and the visit, for a run started by one). */
  private async subject(tx: Tx, tenantId: string, type: string, id: string) {
    const clientSelect = { id: true, firstName: true, lastName: true, email: true, phoneE164: true, locale: true, telegramChatId: true, viberUserId: true, optInWhatsapp: true, marketingUnsubscribedAt: true, lastVisitAt: true, deletedAt: true } as const;
    if (type === "appointment") {
      const a = await tx.appointment.findFirst({
        where: { tenantId, id },
        include: {
          appointmentItems: { where: { deletedAt: null }, orderBy: { startsAt: "asc" }, include: { service: { select: { name: true } }, staff: { select: { name: true } } } },
          client: { select: clientSelect },
          branch: { select: { timezone: true, address: true, city: true } },
        },
      });
      if (!a?.client || a.client.deletedAt) return null;
      return { client: a.client, appointment: a, ends: null };
    }
    if (type === "package") {
      const p = await tx.clientPackage.findFirst({
        where: { tenantId, id, deletedAt: null },
        select: { remaining: true, expiresAt: true, package: { select: { name: true } }, client: { select: clientSelect } },
      });
      if (!p || p.client.deletedAt || !p.expiresAt) return null;
      const left = (Array.isArray(p.remaining) ? (p.remaining as { left?: number }[]) : []).reduce((x, r) => x + Math.max(0, Number(r.left) || 0), 0);
      return { client: p.client, appointment: null, ends: { name: p.package.name, at: p.expiresAt, left } };
    }
    if (type === "membership") {
      const m = await tx.clientMembership.findFirst({
        where: { tenantId, id, deletedAt: null },
        select: { currentPeriodEnd: true, plan: { select: { name: true } }, client: { select: clientSelect } },
      });
      if (!m || m.client.deletedAt || !m.currentPeriodEnd) return null;
      return { client: m.client, appointment: null, ends: { name: m.plan.name, at: m.currentPeriodEnd, left: null } };
    }
    const client = await tx.client.findFirst({ where: { tenantId, id }, select: clientSelect });
    if (!client || client.deletedAt) return null;
    return { client, appointment: null, ends: null };
  }

  /** The first condition the client doesn't meet, in words for the log; null when all are met. */
  private async unmet(tx: Tx, tenantId: string, clientId: string, conditions: WorkflowCondition[]): Promise<string | null> {
    for (const c of conditions) {
      if (c.type === "min_visits") {
        const n = (await tx.client.findFirstOrThrow({ where: { tenantId, id: clientId }, select: { visitsCount: true } })).visitsCount;
        if (n < c.count) return `min_visits:${c.count}`;
      } else {
        const has = Boolean(await tx.clientTag.findFirst({ where: { tenantId, clientId, tagId: c.tagId }, select: { id: true } }));
        if (has !== (c.type === "has_tag")) return `${c.type}:${c.tagId}`;
      }
    }
    return null;
  }

  /** The words a workflow message can use, for this client (and visit). */
  private async vars(tx: Tx, tenantId: string, s: NonNullable<Awaited<ReturnType<WorkflowsService["subject"]>>>, locale: MessageLocale, now: number) {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, country: true, timezone: true } });
    const c = s.client;
    const vars: Record<string, string> = {
      first_name: c.firstName,
      client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
      salon: tenant.name,
    };
    if (s.appointment) {
      const a = s.appointment;
      Object.assign(vars, visitWhen(a.startsAt, a.branch.timezone, locale, tenant.country), {
        service: [...new Set(a.appointmentItems.map((i) => i.service.name))].join(", "),
        staff: [...new Set(a.appointmentItems.map((i) => i.staff.name))].join(", "),
        address: [a.branch.address, a.branch.city].filter(Boolean).join(", "),
      });
    }
    // A package or membership ending: its name, the day (in the salon's zone) and the sessions still to use.
    if (s.ends) {
      vars.date = visitWhen(s.ends.at, tenant.timezone, locale, tenant.country).date;
      if (s.ends.left === null) vars.plan = s.ends.name;
      else Object.assign(vars, { package: s.ends.name, left: sessionsLeft(s.ends.left, locale) });
    }
    // Days since the visit the run is about (a rebooking reminder), else since the last visit (we miss you).
    const since = s.appointment && s.appointment.startsAt.getTime() <= now ? s.appointment.startsAt : c.lastVisitAt;
    // Counted in calendar days where the salon is, as a client counts them ("28 days" on the 28th day).
    if (since) {
      const tz = s.appointment?.branch.timezone ?? tenant.timezone;
      vars.days = String(Math.round((Date.parse(`${localDate(now, tz)}T00:00:00Z`) - Date.parse(`${localDate(since.getTime(), tz)}T00:00:00Z`)) / 86_400_000));
    }
    return vars;
  }

  /** One message step: the client's channels, the consent for marketing, the salon's text. */
  private async send(
    tx: Tx,
    tenantId: string,
    runId: string,
    step: number,
    event: WorkflowMessage,
    s: NonNullable<Awaited<ReturnType<WorkflowsService["subject"]>>>,
    now: number,
  ): Promise<{ ids: string[]; detail: string }> {
    const c = s.client;
    const locale = messageLocale(c.locale, (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { locale: true } })).locale);
    const vars = await this.vars(tx, tenantId, s, locale, now);

    const marketing = isMarketingEvent(event);
    const to = await clientChannels(tx, this.channels, tenantId, c);
    // Phase 18F: the owner's channels for today (Settings → Messaging rules); a workflow's text step has no WhatsApp.
    to.splice(0, to.length, ...(await this.rules.byDay(tx, tenantId, to, { phone: c.phoneE164, whatsapp: false, tz: s.appointment?.branch.timezone, now })));
    if (!to.length) return { ids: [], detail: "no_contact" };
    // A notice about the client's package or membership (CASL s.6(6)(d), review log #67) needs no consent, but still
    // names the salon with an unsubscribe (s.6(2)) and isn't sent to a client who used it.
    if (isNoticeEvent(event) && c.marketingUnsubscribedAt) return { ids: [], detail: "no_consent" };
    const ids: string[] = [];
    const refused: string[] = [];
    const footer = needsFooter(event) ? await this.consent.footer(tx, tenantId, c.id, locale) : null;
    for (const t of to) {
      if (marketing && !(await this.consent.canMarket(tx, tenantId, c.id, t.channel as MarketingChannel, now)).ok) {
        refused.push(t.channel);
        continue;
      }
      const text = await this.templates.compose(tx, tenantId, event, t.channel, locale, vars);
      const id = await this.notify.add(tx, tenantId, {
        event,
        channel: t.channel,
        recipient: t.recipient,
        dedupeKey: `wf:${runId}:${step}:${t.channel}`,
        subject: t.channel === "email" ? text.subject : null,
        body: footer ? `${text.body}\n\n${footer}` : text.body,
        clientId: c.id,
        appointmentId: s.appointment?.id ?? null,
      });
      if (id) ids.push(id);
    }
    if (!ids.length) return { ids, detail: refused.length ? "no_consent" : "no_contact" };
    return { ids, detail: to.filter((t) => !refused.includes(t.channel)).map((t) => t.channel).join(",") };
  }

  /**
   * A WhatsApp step (review log #65): the salon's approved template for the message, to a client who opted in to
   * WhatsApp (Meta requires it) and, for marketing, has consent for it (CASL); a marketing template must carry the
   * unsubscribe link, whose end is this client's token. Otherwise nothing goes, and the log says why.
   */
  private async sendWhatsApp(
    tx: Tx,
    tenantId: string,
    runId: string,
    step: number,
    event: WorkflowMessage,
    s: NonNullable<Awaited<ReturnType<WorkflowsService["subject"]>>>,
    now: number,
  ): Promise<{ id: string | null; detail: string }> {
    const c = s.client;
    if (!c.phoneE164) return { id: null, detail: "no_contact" };
    const marketing = isMarketingEvent(event);
    const footer = needsFooter(event);
    if (!c.optInWhatsapp) return { id: null, detail: "no_whatsapp" };
    if (isNoticeEvent(event) && c.marketingUnsubscribedAt) return { id: null, detail: "no_consent" };
    if (marketing && !(await this.consent.canMarket(tx, tenantId, c.id, "whatsapp", now)).ok) return { id: null, detail: "no_consent" };
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { locale: true } });
    const locale = messageLocale(c.locale, tenant.locale);
    const wa = await this.waTemplates.approved(tx, tenantId, event, locale);
    if (!wa || (footer && !wa.link)) return { id: null, detail: "no_template" };
    const vars = await this.vars(tx, tenantId, s, locale, now);
    const link = footer ? this.consent.unsubscribeUrl(tenantId, c.id).split("/unsubscribe/")[1]! : undefined;
    const id = await this.notify.add(tx, tenantId, {
      event,
      channel: "whatsapp",
      recipient: c.phoneE164,
      dedupeKey: `wf:${runId}:${step}:whatsapp`,
      body: renderTemplate(wa.text, vars),
      clientId: c.id,
      appointmentId: s.appointment?.id ?? null,
      payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [], ...(link ? { link } : {}) },
    });
    return { id, detail: "whatsapp" };
  }

  /* ---------------- the salon's workflows ---------------- */

  /** The ready-made ones, once per salon (switched off): only those it has never had, so a deleted one stays deleted. */
  private async presets(tx: Tx, tenantId: string) {
    const had = new Set((await tx.workflow.findMany({ where: { tenantId, presetKey: { not: null } }, select: { presetKey: true } })).map((w) => w.presetKey));
    const missing = (Object.keys(WORKFLOW_PRESETS) as WorkflowPreset[]).filter((k) => !had.has(k));
    if (!missing.length) return;
    const locale = messageLocale((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { locale: true } })).locale);
    for (const [i, k] of missing.entries()) {
      const p = WORKFLOW_PRESETS[k];
      await tx.$executeRaw`
        INSERT INTO workflows (id, tenant_id, name, trigger_type, trigger_config, conditions, steps, is_active, preset_key, created_at, updated_at)
        -- In the order they are listed (a millisecond apart), so the list shows them that way.
        VALUES (gen_random_uuid(), ${tenantId}::uuid, ${PRESET_NAMES[k][locale]}, ${p.triggerType}, ${JSON.stringify(p.triggerConfig)}::jsonb, '[]'::jsonb,
                ${JSON.stringify(p.steps)}::jsonb, false, ${k}, now() + make_interval(secs => ${i} / 1000.0), now())
        ON CONFLICT DO NOTHING`;
    }
  }

  private present(w: Prisma.WorkflowGetPayload<object>, stats?: { runs: number; lastRunAt: Date | null }) {
    return {
      id: w.id,
      name: w.name,
      triggerType: w.triggerType as WorkflowTrigger,
      triggerConfig: w.triggerConfig as { days?: number },
      conditions: conditionsOf(w.conditions),
      steps: stepsOf(w.steps),
      isActive: w.isActive,
      presetKey: w.presetKey,
      runs: stats?.runs ?? 0,
      lastRunAt: stats?.lastRunAt?.toISOString() ?? null,
      updatedAt: w.updatedAt.toISOString(),
    };
  }

  /** GET /workflows */
  list(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.presets(tx, a.tenantId);
        const rows = await tx.workflow.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        const stats = await tx.workflowRun.groupBy({ by: ["workflowId"], where: { tenantId: a.tenantId }, _count: { _all: true }, _max: { createdAt: true } });
        const by = new Map(stats.map((s) => [s.workflowId, { runs: s._count._all, lastRunAt: s._max.createdAt }]));
        return { data: rows.map((w) => this.present(w, by.get(w.id))) };
      },
      { userId: a.userId },
    );
  }

  /** Tags a workflow names must be this salon's. */
  private async checkTags(tx: Tx, tenantId: string, d: WorkflowSave) {
    const fields: Record<string, string[]> = {};
    const ids = new Set<string>();
    d.conditions.forEach((c) => "tagId" in c && ids.add(c.tagId));
    d.steps.forEach((s) => s.type === "add_tag" && ids.add(s.tagId));
    if (!ids.size) return;
    const found = new Set((await tx.tag.findMany({ where: { tenantId, id: { in: [...ids] }, deletedAt: null }, select: { id: true } })).map((t) => t.id));
    d.conditions.forEach((c, i) => "tagId" in c && !found.has(c.tagId) && (fields[`conditions.${i}.tagId`] = ["This tag no longer exists"]));
    d.steps.forEach((s, i) => s.type === "add_tag" && !found.has(s.tagId) && (fields[`steps.${i}.tagId`] = ["This tag no longer exists"]));
    if (Object.keys(fields).length) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "This tag no longer exists", fields });
  }

  private data(d: WorkflowSave) {
    return {
      name: d.name,
      triggerType: d.triggerType,
      triggerConfig: (d.triggerType === "client.no_visit" || (BEFORE_END_TRIGGERS as readonly string[]).includes(d.triggerType) ? { days: d.triggerConfig.days } : {}) as Prisma.InputJsonValue,
      conditions: d.conditions as unknown as Prisma.InputJsonValue,
      steps: d.steps as unknown as Prisma.InputJsonValue,
      isActive: d.isActive,
    };
  }

  /** POST /workflows */
  async create(a: TenantAuth, d: WorkflowSave) {
    const w = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.checkTags(tx, a.tenantId, d);
        const w = await tx.workflow.create({ data: { tenantId: a.tenantId, ...this.data(d) } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "workflow.create", entity: "workflow", entityId: w.id, ip: a.ip, diff: { after: d } });
        return w;
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "workflows.changed", { id: w.id });
    return this.present(w);
  }

  private async own(tx: Tx, tenantId: string, id: string) {
    const w = await tx.workflow.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!w) throw new NotFoundException({ code: "NOT_FOUND", message: "Workflow not found" });
    return w;
  }

  /** PUT /workflows/:id: the whole workflow. Runs already going keep the steps they were started with, by number. */
  async update(a: TenantAuth, id: string, d: WorkflowSave) {
    const w = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const before = await this.own(tx, a.tenantId, id);
        await this.checkTags(tx, a.tenantId, d);
        const w = await tx.workflow.update({ where: { id }, data: this.data(d) });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "workflow.update",
          entity: "workflow",
          entityId: id,
          ip: a.ip,
          diff: { before: { name: before.name, triggerType: before.triggerType, triggerConfig: before.triggerConfig, conditions: before.conditions, steps: before.steps, isActive: before.isActive }, after: d },
        });
        return w;
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "workflows.changed", { id });
    return this.present(w);
  }

  /** PATCH /workflows/:id/active: on or off. Off pauses the runs going; on picks them up again. */
  async setActive(a: TenantAuth, id: string, isActive: boolean) {
    const w = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const before = await this.own(tx, a.tenantId, id);
        if (before.isActive === isActive) return before;
        const w = await tx.workflow.update({ where: { id }, data: { isActive } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: isActive ? "workflow.on" : "workflow.off", entity: "workflow", entityId: id, ip: a.ip, diff: { name: w.name } });
        return w;
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "workflows.changed", { id });
    return this.present(w);
  }

  /** DELETE /workflows/:id: gone from the list, runs going stop; its run log stays. */
  async remove(a: TenantAuth, id: string) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const w = await this.own(tx, a.tenantId, id);
        await tx.workflow.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "workflow.delete", entity: "workflow", entityId: id, ip: a.ip, diff: { name: w.name } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "workflows.changed", { id });
    return { ok: true };
  }

  /** GET /workflows/:id/runs: newest first, with the client each was for. */
  runs(a: TenantAuth, id: string, q: WorkflowRunsQuery) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const w = await tx.workflow.findFirst({ where: { tenantId: a.tenantId, id }, select: { id: true } });
        if (!w) throw new NotFoundException({ code: "NOT_FOUND", message: "Workflow not found" });
        const rows = await tx.workflowRun.findMany({
          where: { tenantId: a.tenantId, workflowId: id },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: q.limit + 1,
          ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        });
        const more = rows.length > q.limit;
        const page = rows.slice(0, q.limit);
        const apptIds = page.filter((r) => r.subjectType === "appointment").map((r) => r.subjectId);
        const appts = await tx.appointment.findMany({ where: { tenantId: a.tenantId, id: { in: apptIds } }, select: { id: true, clientId: true } });
        const ofType = (t: string) => page.filter((r) => r.subjectType === t).map((r) => r.subjectId);
        const packs = await tx.clientPackage.findMany({ where: { tenantId: a.tenantId, id: { in: ofType("package") } }, select: { id: true, clientId: true } });
        const plans = await tx.clientMembership.findMany({ where: { tenantId: a.tenantId, id: { in: ofType("membership") } }, select: { id: true, clientId: true } });
        const clientOf = new Map<string, string | null>([...appts, ...packs, ...plans].map((x) => [x.id, x.clientId]));
        const clientIds = page.map((r) => (r.subjectType === "client" ? r.subjectId : clientOf.get(r.subjectId))).filter((x): x is string => Boolean(x));
        const clients = await tx.client.findMany({ where: { tenantId: a.tenantId, id: { in: clientIds } }, select: { id: true, firstName: true, lastName: true } });
        const name = new Map(clients.map((c) => [c.id, [c.firstName, c.lastName].filter(Boolean).join(" ")]));
        return {
          data: page.map((r) => {
            const clientId = r.subjectType === "client" ? r.subjectId : (clientOf.get(r.subjectId) ?? null);
            return {
              id: r.id,
              status: r.status,
              client: clientId ? { id: clientId, name: name.get(clientId) ?? null } : null,
              appointmentId: r.subjectType === "appointment" ? r.subjectId : null,
              currentStep: r.currentStep,
              nextRunAt: r.nextRunAt?.toISOString() ?? null,
              log: r.log as unknown as RunLog[],
              createdAt: r.createdAt.toISOString(),
            };
          }),
          nextCursor: more ? page.at(-1)!.id : null,
        };
      },
      { userId: a.userId },
    );
  }
}

