// The salon's calls, read for the Calls page and a client's Calls tab (PLAN.md §2O "Calls page: list, filters, search,
// recording player, transcript, summary, outcome", §8 "Calls (list + detail with recording player, transcript,
// summary, tools used)"). Behaviour after ai-agent-platform's call log (voice/call-log.service.ts, call.dto.ts: filters
// by status, direction and dates, newest first, paged) and its calls page (web voice/calls/page.tsx: who, when, status,
// recording and transcript at a glance). Changed for the salon CRM: calls are read inside the salon (withTenant, RLS,
// and every query names the salon too); a call shows the salon's client it was with, and its outcome and sentiment
// come from its AI summary; the days of the date filter are the salon's own (tenant time zone).
//
// Recordings: call_recordings.url holds either a storage key (a file the voice service stored through our storage
// module) or a provider's URL. A key is opened through a short-lived signed API link (as client files are,
// clients/client-files.service.ts), so an <audio> element can play it without a token; any other URL is passed on as
// it is. To be confirmed with the voice service (Dev A) which of the two it writes.
import { createHmac, timingSafeEqual } from "node:crypto";
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { localToInstant } from "@salon/domain";
import type { TenantAuth } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { SAFE_KEY, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { type CallListQuery, type ClientCallsQuery, WAITING_OUTBOUND } from "./calls.schemas";

const HOUR = 3_600_000;
const notFound = (what: string) => new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });

/** The audio types a stored recording may have, by extension. */
export const RECORDING_TYPES: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", webm: "audio/webm", m4a: "audio/mp4" };
const extOf = (key: string) => key.slice(key.lastIndexOf(".") + 1).toLowerCase();

const listSelect = {
  id: true,
  direction: true,
  status: true,
  provider: true,
  fromE164: true,
  toE164: true,
  startedAt: true,
  answeredAt: true,
  endedAt: true,
  durationS: true,
  endReason: true,
  answeredBy: true,
  createdAt: true,
  client: { select: { id: true, firstName: true, lastName: true, deletedAt: true } },
  agent: { select: { id: true, name: true } },
  phoneNumber: { select: { id: true, e164: true } },
  callSummaries: { where: { deletedAt: null }, select: { outcome: true, sentiment: true }, orderBy: { createdAt: "desc" }, take: 1 },
  callRecordings: { where: { deletedAt: null }, select: { id: true }, take: 1 },
} as const satisfies Prisma.CallSelect;
type ListRow = Prisma.CallGetPayload<{ select: typeof listSelect }>;

const nameOf = (c: { firstName: string; lastName: string | null }) => [c.firstName, c.lastName].filter(Boolean).join(" ");

function rowOut(c: ListRow) {
  const s = c.callSummaries[0];
  return {
    id: c.id,
    direction: c.direction,
    status: c.status,
    provider: c.provider,
    fromE164: c.fromE164,
    toE164: c.toE164,
    startedAt: c.startedAt,
    answeredAt: c.answeredAt,
    endedAt: c.endedAt,
    durationS: c.durationS,
    endReason: c.endReason,
    answeredBy: c.answeredBy,
    createdAt: c.createdAt,
    client: c.client && !c.client.deletedAt ? { id: c.client.id, name: nameOf(c.client) } : null,
    agent: c.agent,
    phoneNumber: c.phoneNumber,
    outcome: s?.outcome ?? null,
    sentiment: s?.sentiment ?? null,
    hasRecording: c.callRecordings.length > 0,
  };
}

/** The next calendar day of a YYYY-MM-DD date. */
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * When a salon-local day begins: its midnight, or, where clocks skip midnight (a daylight-saving change at 00:00, e.g.
 * America/Santiago or Asia/Beirut), the first wall-clock minute after the gap, which is the instant the clocks jumped.
 */
export function dayStart(date: string, tz: string): number {
  for (let m = 0; m < 24 * 60; m++) {
    const at = localToInstant(date, m, tz);
    if (at !== null) return at;
  }
  return Date.parse(`${date}T00:00:00Z`);
}

@Injectable()
export class CallsService {
  private readonly key: Buffer;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    @Inject(STORAGE) private readonly storage: StorageProvider,
  ) {
    // Its own key, derived from the access-token secret, so a recording link never passes as a token or a file link.
    this.key = createHmac("sha256", env.JWT_ACCESS_SECRET).update("call-recording-links").digest();
  }

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** GET /calls: newest first, paged, filtered by the salon's days, direction, status, client and number. */
  list(a: TenantAuth, q: CallListQuery) {
    return this.tx(a, async (tx) => {
      const where: Prisma.CallWhereInput = { tenantId: a.tenantId, deletedAt: null };
      if (q.from || q.to) {
        const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } });
        const createdAt: Prisma.DateTimeFilter = {};
        if (q.from) createdAt.gte = new Date(dayStart(q.from, timezone));
        if (q.to) createdAt.lt = new Date(dayStart(nextDay(q.to), timezone));
        where.createdAt = createdAt;
      }
      if (q.direction) where.direction = q.direction;
      if (q.status) where.status = q.status;
      if (q.clientId) where.clientId = q.clientId;
      if (q.q) {
        // Literally: LIKE's wildcards (% and _) and its escape (\) in the search are plain characters.
        const term = q.q.replace(/[\\%_]/g, (c) => `\\${c}`);
        where.OR = [{ fromE164: { contains: term } }, { toE164: { contains: term } }];
      }
      return this.page(tx, where, q);
    });
  }

  /** GET /clients/:id/calls: the client's calls, and the AI calls queued for them that haven't been placed yet. */
  forClient(a: TenantAuth, clientId: string, q: ClientCallsQuery) {
    return this.tx(a, async (tx) => {
      await this.client(tx, a.tenantId, clientId);
      const list = await this.page(tx, { tenantId: a.tenantId, deletedAt: null, clientId }, q);
      const queued = await tx.outboundCall.findMany({
        where: { tenantId: a.tenantId, clientId, deletedAt: null, status: { in: [...WAITING_OUTBOUND] } },
        orderBy: { scheduledAt: "asc" },
        take: 20,
        select: { id: true, reason: true, status: true, scheduledAt: true, attempts: true, createdAt: true },
      });
      return { ...list, queued };
    });
  }

  private async page(tx: Tx, where: Prisma.CallWhereInput, q: { page: number; limit: number }) {
    // One after the other: a transaction is one connection.
    const rows = await tx.call.findMany({ where, select: listSelect, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (q.page - 1) * q.limit, take: q.limit });
    const total = await tx.call.count({ where });
    return { data: rows.map(rowOut), total, page: q.page, limit: q.limit };
  }

  /** 404 unless the client is this salon's and not deleted. */
  async client(tx: Tx, tenantId: string, id: string) {
    const c = await tx.client.findFirst({ where: { tenantId, id, deletedAt: null }, select: { id: true, firstName: true, lastName: true, phoneE164: true } });
    if (!c) throw notFound("Client");
    return c;
  }

  /** GET /calls/:id: the call, its transcript in order, its summary, its recording and the tools the AI used. */
  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const c = await tx.call.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, select: listSelect });
      if (!c) throw notFound("Call");
      const segments = await tx.callTranscriptSegment.findMany({ where: { tenantId: a.tenantId, callId: id }, orderBy: [{ startMs: "asc" }, { createdAt: "asc" }], select: { id: true, speaker: true, text: true, startMs: true, endMs: true } });
      const summary = await tx.callSummary.findFirst({ where: { tenantId: a.tenantId, callId: id, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { summary: true, sentiment: true, outcome: true, actionItems: true, rating: true, createdAt: true } });
      const recording = await tx.callRecording.findFirst({ where: { tenantId: a.tenantId, callId: id, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, url: true, durationS: true, status: true } });
      const tools = await tx.toolExecution.findMany({ where: { tenantId: a.tenantId, callId: id }, orderBy: { createdAt: "asc" }, select: { id: true, tool: true, status: true, latencyMs: true, createdAt: true } });
      return {
        ...rowOut(c),
        transcript: segments,
        summary,
        recording: recording ? { id: recording.id, durationS: recording.durationS, status: recording.status, url: this.recordingUrl(a.tenantId, recording) } : null,
        tools,
      };
    });
  }

  /** Where the browser plays a recording from: a signed API link for a stored file, a provider's URL as it is. */
  recordingUrl(tenantId: string, r: { id: string; url: string }, now = Date.now()): string | null {
    if (/^https?:\/\//i.test(r.url)) return r.url;
    if (!SAFE_KEY.test(r.url) || !(extOf(r.url) in RECORDING_TYPES)) return null;
    const exp = (Math.floor(now / HOUR) + 2) * HOUR;
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/call-recordings/${r.id}?t=${tenantId}&e=${exp}&s=${this.sign(tenantId, r.id, exp)}`;
  }

  private sign(tenantId: string, id: string, exp: number) {
    return createHmac("sha256", this.key).update(`call-recordings.${tenantId}.${id}.${exp}`).digest("base64url");
  }

  /** The audio behind a signed link; any bad, expired or foreign link is null (a plain 404). */
  async openRecording(id: string, q: { t?: string; e?: string; s?: string }): Promise<{ body: Buffer; type: string } | null> {
    const exp = Number(q.e);
    if (!q.t || !q.s || !Number.isFinite(exp) || exp < Date.now() || !/^[0-9a-f-]{36}$/.test(q.t)) return null;
    const want = Buffer.from(this.sign(q.t, id, exp));
    const got = Buffer.from(q.s);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const tenantId = q.t;
    const r = await withTenant(this.prisma, tenantId, (tx) => tx.callRecording.findFirst({ where: { tenantId, id, deletedAt: null, call: { deletedAt: null } }, select: { url: true } }));
    if (!r || !SAFE_KEY.test(r.url)) return null;
    const type = RECORDING_TYPES[extOf(r.url)];
    if (!type) return null;
    const body = await this.storage.read(r.url).catch(() => null);
    return body ? { body, type } : null;
  }
}
