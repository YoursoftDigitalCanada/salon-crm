import { createHash, randomUUID } from "node:crypto";
import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from "@nestjs/common";
import { type PrismaClient, tenantByGcalChannel, type Tx, withTenant } from "@salon/db";
import { localToInstant } from "@salon/domain";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt, randomToken, safeEqual, sha256Hex } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { AvailabilityService } from "./availability.service";

const QUEUE = "gcal";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Only events (create, change, delete) on the calendars the stylist owns: no access to anything else in their account. */
export const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const STATE_TTL_S = 10 * 60;
/** How far ahead the stylist's own Google events are read as busy time (and a day back, for anything running now). */
const PULL_AHEAD_DAYS = 180;
/** How far ahead our bookings are copied to Google when a calendar is first connected. */
const BACKFILL_DAYS = 365;
const BACKFILL_LIMIT = 500;
/** Watch channels last up to a week; we ask for that and renew an hour before Google's expiry. */
const WATCH_TTL_S = 7 * 24 * 3600;
/** When Google won't open a watch channel (no public HTTPS address), read the calendar this often instead. */
const POLL_EVERY = 30 * MIN;
const TIMEOUT = 10_000;

type StaffJob = { tenantId: string; staffId: string };
type RowJob = { tenantId: string; id: string };
type Job =
  | ({ kind: "connect" } & StaffJob)
  | ({ kind: "pull" } & StaffJob)
  | ({ kind: "renew" } & StaffJob)
  | ({ kind: "appointment" } & RowJob)
  | ({ kind: "class" } & RowJob);

interface GoogleEvent {
  id?: string;
  status?: string;
  transparency?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  extendedProperties?: { private?: Record<string, string> };
}

/** Our event body: marked as ours so reading the calendar back never counts our own bookings as the stylist's time. */
interface EventBody {
  summary: string;
  description?: string;
  location?: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
}

class GoogleError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(`Google answered ${status}${reason ? ` (${reason})` : ""}`);
  }
}

const notFound = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "Staff member not found" });
/** A Google event id we choose ourselves (base32hex: 0-9 a-v), so creating it twice can't make two events. */
export const eventIdFor = (rowId: string) => rowId.replace(/-/g, "").toLowerCase();
/** Where an event lives: "<staffId>:<eventId>", so a booking handed to another stylist leaves the first one's calendar. */
const pointer = (staffId: string, eventId: string) => `${staffId}:${eventId}`;
const parsePointer = (v: string | null) => {
  const i = v ? v.indexOf(":") : -1;
  return v && i > 0 ? { staffId: v.slice(0, i), eventId: v.slice(i + 1) } : null;
};
const fullName = (c: { firstName: string; lastName: string | null } | null) =>
  c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : null;
const address = (b: { address?: string | null; city?: string | null } | null) =>
  b ? [b.address, b.city].filter(Boolean).join(", ") || undefined : undefined;

/**
 * Google Calendar two-way sync per stylist (PLAN.md §C; §7 `POST /staff/:id/gcal/connect`, `/webhooks/gcal`; §9 `gcal.sync`).
 *
 * - Connect: OAuth (offline access, PKCE, one-time state) for the `calendar.events` scope; the refresh token is kept
 *   encrypted (AES-256-GCM with ENCRYPTION_KEY) on the staff row, and their primary calendar is used.
 * - Out: every booking item and class of a connected stylist is created, changed or removed on their calendar when it
 *   changes here (`gcal` queue, jobs "appointment" and "class"). Events carry the booking code and the client's name only.
 * - In: the stylist's other Google events (not free/transparent ones, not ours) are read as busy blocks
 *   (`staff_busy_blocks`) that the slot engine leaves out. Google tells us about changes through a watch channel
 *   (`POST /webhooks/gcal`, checked against a secret token); when it can't open one we read the calendar every 30 min.
 *
 * MOCKED until a Google OAuth client exists (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET): without it connecting answers
 * 503 OAUTH_NOT_CONFIGURED and nothing is queued. Tests run the whole flow against a local fake of Google's endpoints.
 */
@Injectable()
export class GcalSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("GoogleCalendar");
  private q?: OpenQueue<Job>;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    if (this.configured) this.q = openQueue<Job>(this.env, QUEUE, (d) => this.run(d), this.log);
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  get configured() {
    return Boolean(this.env.GOOGLE_CLIENT_ID && this.env.GOOGLE_CLIENT_SECRET);
  }

  private get redirectUri() {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/gcal/callback`;
  }

  private client() {
    if (!this.configured)
      throw new ServiceUnavailableException({
        code: "OAUTH_NOT_CONFIGURED",
        message: "Google Calendar is not set up yet",
      });
    return { id: this.env.GOOGLE_CLIENT_ID!, secret: this.env.GOOGLE_CLIENT_SECRET! };
  }

  /** Settings managers for anyone; a stylist for their own calendar. */
  private allowed(a: TenantAuth, staffId: string) {
    if (a.perms.includes("settings.manage") || a.staffId === staffId) return;
    throw new ForbiddenException({
      code: "FORBIDDEN",
      message: "Only for your own calendar or with settings.manage",
    });
  }

  private async staff(tx: Tx, tenantId: string, id: string) {
    const s = await tx.staff.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!s) throw notFound();
    return s;
  }

  // ---------------------------------------------------------------- the routes

  async status(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    const s = await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => this.staff(tx, a.tenantId, staffId),
      { userId: a.userId },
    );
    return {
      configured: this.configured,
      connected: Boolean(s.gcalRefreshTokenEnc),
      calendarId: s.gcalRefreshTokenEnc ? s.gcalCalendarId : null,
      syncedAt: s.gcalSyncedAt?.toISOString() ?? null,
      // Live updates from Google (a watch channel) or reading the calendar every 30 minutes.
      live: Boolean(s.gcalRefreshTokenEnc && s.gcalChannelId),
      error: s.gcalError,
    };
  }

  /** Where to send the browser to let us at the stylist's Google Calendar. */
  async connect(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    const client = this.client();
    await withTenant(this.prisma, a.tenantId, (tx) => this.staff(tx, a.tenantId, staffId), {
      userId: a.userId,
    });
    const state = randomToken(24);
    const verifier = randomToken(48);
    await this.redis.set(
      `gcal:state:${state}`,
      JSON.stringify({ tenantId: a.tenantId, staffId, userId: a.userId, ip: a.ip, verifier }),
      "EX",
      STATE_TTL_S,
    );
    const q = new URLSearchParams({
      client_id: client.id,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: GCAL_SCOPE,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      // A refresh token is only handed out with offline access, and again on a reconnect only with consent asked.
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    });
    return { url: `${this.env.GOOGLE_AUTH_URL}?${q.toString()}` };
  }

  /** Google sends the browser back here. Always answers with where the dashboard should show the outcome. */
  async callback(q: { code?: string; state?: string; error?: string }): Promise<string> {
    const back = (outcome: string, staffId?: string) =>
      `${this.env.WEB_URL.replace(/\/$/, "")}/settings/staff?gcal=${outcome}${staffId ? `&staff=${staffId}` : ""}`;
    if (!this.configured || !q.state) return back("failed");
    const raw = await this.redis.getdel(`gcal:state:${q.state}`);
    if (!raw) return back("expired");
    const st = JSON.parse(raw) as {
      tenantId: string;
      staffId: string;
      userId: string;
      ip: string;
      verifier: string;
    };
    if (q.error || !q.code) return back("denied", st.staffId);
    const client = this.client();
    let refresh: string | undefined;
    let access: { token: string; expiresIn: number } | null = null;
    let scopes = "";
    try {
      const r = await fetch(this.env.GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: q.code,
          client_id: client.id,
          client_secret: client.secret,
          redirect_uri: this.redirectUri,
          grant_type: "authorization_code",
          code_verifier: st.verifier,
        }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (r.ok) {
        const t = (await r.json()) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          scope?: string;
        };
        refresh = t.refresh_token;
        scopes = t.scope ?? GCAL_SCOPE;
        if (t.access_token) access = { token: t.access_token, expiresIn: t.expires_in ?? 3600 };
      }
    } catch (err) {
      this.log.warn(`token exchange failed: ${String(err)}`);
    }
    if (!refresh) return back("failed", st.staffId);
    // The person may untick the calendar box on Google's consent page.
    if (!scopes.split(" ").includes(GCAL_SCOPE)) return back("denied", st.staffId);
    const ok = await withTenant(
      this.prisma,
      st.tenantId,
      async (tx) => {
        const s = await tx.staff.findFirst({
          where: { tenantId: st.tenantId, id: st.staffId, deletedAt: null },
          select: { id: true, gcalRefreshTokenEnc: true },
        });
        if (!s) return false;
        await tx.staff.update({
          where: { id: s.id },
          data: {
            gcalRefreshTokenEnc: encrypt(this.env.ENCRYPTION_KEY, refresh!),
            gcalCalendarId: "primary",
            gcalError: null,
            gcalSyncedAt: null,
          },
        });
        await this.audit.write(tx, {
          tenantId: st.tenantId,
          userId: st.userId,
          action: s.gcalRefreshTokenEnc ? "staff.gcal.reconnect" : "staff.gcal.connect",
          entity: "staff",
          entityId: s.id,
          ip: st.ip,
          diff: {},
        });
        return true;
      },
      { userId: st.userId },
    );
    if (!ok) return back("failed");
    if (access)
      await this.redis.set(
        `gcal:at:${st.staffId}`,
        access.token,
        "EX",
        Math.max(60, access.expiresIn - 60),
      );
    await this.enqueue({ kind: "connect", tenantId: st.tenantId, staffId: st.staffId });
    return back("connected", st.staffId);
  }

  /** Stop syncing: Google stops sending notices, our access is given back, the stylist's busy blocks go. */
  async disconnect(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    const s = await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => this.staff(tx, a.tenantId, staffId),
      { userId: a.userId },
    );
    if (!s.gcalRefreshTokenEnc) return;
    await this.stopChannel(s);
    try {
      await fetch(this.env.GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: decrypt(this.env.ENCRYPTION_KEY, s.gcalRefreshTokenEnc),
        }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch (err) {
      this.log.warn(`revoke failed: ${String(err)}`);
    }
    await this.forget(a.tenantId, staffId, {
      userId: a.userId,
      ip: a.ip,
      action: "staff.gcal.disconnect",
      error: null,
    });
  }

  /** Clear the connection and the busy blocks it brought (on a disconnect, or when Google stops accepting our token). */
  private async forget(
    tenantId: string,
    staffId: string,
    why: { userId: string | null; ip?: string; action: string; error: string | null },
  ) {
    await this.redis.del(`gcal:at:${staffId}`);
    const clear = await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const s = await tx.staff.findFirst({
          where: { tenantId, id: staffId },
          select: { id: true, branchId: true },
        });
        if (!s) return null;
        const blocks = await tx.staffBusyBlock.findMany({
          where: { tenantId, staffId },
          select: { startsAt: true, endsAt: true },
        });
        await tx.staffBusyBlock.deleteMany({ where: { tenantId, staffId } });
        await tx.staff.update({
          where: { id: staffId },
          data: {
            gcalRefreshTokenEnc: null,
            gcalChannelId: null,
            gcalResourceId: null,
            gcalChannelTokenHash: null,
            gcalChannelExpiresAt: null,
            gcalError: why.error,
          },
        });
        await this.audit.write(tx, {
          tenantId,
          userId: why.userId,
          action: why.action,
          entity: "staff",
          entityId: staffId,
          ip: why.ip,
          diff: {},
        });
        return this.availability.invalidateFor(tx, tenantId, s.branchId, instantsOf(blocks));
      },
      why.userId ? { userId: why.userId } : undefined,
    );
    await clear?.();
  }

  /**
   * POST /webhooks/gcal: Google's "something changed on this calendar" notice. It carries no details, only the channel
   * (id, our secret token, the resource); we read the calendar again. Unknown or forged channels are 404.
   */
  async notice(h: {
    channelId?: string;
    token?: string;
    resourceId?: string;
    state?: string;
  }): Promise<boolean> {
    if (!h.channelId || !h.token) return false;
    const tenantId = await tenantByGcalChannel(this.prisma, h.channelId);
    if (!tenantId) return false;
    const s = await withTenant(this.prisma, tenantId, (tx) =>
      tx.staff.findFirst({
        where: { tenantId, gcalChannelId: h.channelId, deletedAt: null },
        select: { id: true, gcalChannelTokenHash: true, gcalResourceId: true },
      }),
    );
    if (!s?.gcalChannelTokenHash || !safeEqual(sha256Hex(h.token), s.gcalChannelTokenHash))
      return false;
    if (s.gcalResourceId && h.resourceId && h.resourceId !== s.gcalResourceId) return false;
    // "sync" only says the channel is open.
    if (h.state !== "sync")
      await this.enqueue(
        { kind: "pull", tenantId, staffId: s.id },
        { jobId: `pull-${s.id}-${Math.floor(Date.now() / 5000)}`, delay: 1000 },
      );
    return true;
  }

  // ---------------------------------------------------------------- from the rest of the app

  /** An appointment changed (booked, moved, handed on, cancelled…): bring its stylists' calendars up to date. */
  async appointment(tenantId: string, id: string) {
    await this.enqueue({ kind: "appointment", tenantId, id });
  }

  /** A class was scheduled, changed, filled or cancelled. */
  async classSession(tenantId: string, id: string) {
    await this.enqueue({ kind: "class", tenantId, id });
  }

  private async enqueue(job: Job, opts: { jobId?: string; delay?: number } = {}) {
    if (!this.q) return; // not configured: nothing to sync
    try {
      await this.q.queue.add(`gcal.${job.kind}`, job, opts);
    } catch (err) {
      this.log.warn(`gcal.${job.kind} not queued: ${String(err)}`);
    }
  }

  /** The `gcal.sync` jobs. They never throw: a failure is noted on the stylist (shown in settings) and logged. */
  async run(job: Job): Promise<void> {
    try {
      if (job.kind === "appointment") return await this.pushAppointment(job.tenantId, job.id);
      if (job.kind === "class") return await this.pushClass(job.tenantId, job.id);
      if (job.kind === "connect") {
        await this.watch(job.tenantId, job.staffId);
        await this.pull(job.tenantId, job.staffId);
        return await this.backfill(job.tenantId, job.staffId);
      }
      if (job.kind === "renew") await this.watch(job.tenantId, job.staffId);
      await this.pull(job.tenantId, job.staffId);
    } catch (err) {
      this.log.warn(`gcal.${job.kind} failed: ${String(err)}`);
    }
  }

  // ---------------------------------------------------------------- talking to Google

  /** A stylist's live connection, or null when they aren't connected (or not any more). */
  private async connection(tenantId: string, staffId: string) {
    const s = await withTenant(this.prisma, tenantId, (tx) =>
      tx.staff.findFirst({
        where: { tenantId, id: staffId, deletedAt: null, gcalRefreshTokenEnc: { not: null } },
      }),
    );
    return s?.gcalRefreshTokenEnc ? s : null;
  }

  private async accessToken(
    tenantId: string,
    s: { id: string; gcalRefreshTokenEnc: string | null },
  ): Promise<string | null> {
    const cached = await this.redis.get(`gcal:at:${s.id}`);
    if (cached) return cached;
    if (!s.gcalRefreshTokenEnc) return null;
    const client = this.client();
    const r = await fetch(this.env.GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.id,
        client_secret: client.secret,
        grant_type: "refresh_token",
        refresh_token: decrypt(this.env.ENCRYPTION_KEY, s.gcalRefreshTokenEnc),
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const body = (await r.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!r.ok || !body.access_token) {
      if (body.error === "invalid_grant") {
        // Access was withdrawn in the Google account (or the token expired): stop and say so in settings.
        await this.forget(tenantId, s.id, {
          userId: null,
          action: "staff.gcal.lost",
          error: "Google stopped accepting our access. Connect the calendar again.",
        });
        return null;
      }
      throw new GoogleError(r.status, body.error ?? "");
    }
    await this.redis.set(
      `gcal:at:${s.id}`,
      body.access_token,
      "EX",
      Math.max(60, (body.expires_in ?? 3600) - 60),
    );
    return body.access_token;
  }

  private async google<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<{ status: number; body: T | null }> {
    const r = await fetch(`${this.env.GOOGLE_CALENDAR_API_URL.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const text = await r.text();
    if (!r.ok && !okStatuses.includes(r.status)) {
      let reason = "";
      try {
        reason = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? "";
      } catch {
        /* not JSON */
      }
      throw new GoogleError(r.status, reason);
    }
    return { status: r.status, body: text ? (JSON.parse(text) as T) : null };
  }

  private cal(s: { gcalCalendarId: string | null }) {
    return `/calendars/${encodeURIComponent(s.gcalCalendarId ?? "primary")}`;
  }

  private async noteError(tenantId: string, staffId: string, err: unknown) {
    const message =
      err instanceof GoogleError
        ? `Google Calendar didn't take the last change (${err.message}).`
        : "Google Calendar couldn't be reached.";
    await withTenant(this.prisma, tenantId, (tx) =>
      tx.staff.updateMany({ where: { tenantId, id: staffId }, data: { gcalError: message } }),
    );
    this.log.warn(`${staffId}: ${String(err)}`);
  }

  /** Put an event on a stylist's calendar (or update it): our id, so doing it twice changes the same event. */
  private async upsert(
    tenantId: string,
    staffId: string,
    eventId: string,
    body: EventBody,
  ): Promise<boolean> {
    const s = await this.connection(tenantId, staffId);
    if (!s) return false;
    const token = await this.accessToken(tenantId, s);
    if (!token) return false;
    const full = {
      ...body,
      status: "confirmed",
      transparency: "opaque",
      extendedProperties: { private: { salonCrm: "1" } },
    };
    try {
      const path = `${this.cal(s)}/events/${eventId}`;
      const patched = await this.google(token, "PUT", path, full, [404, 410]);
      // Not there yet: create it with our id. 409 means Google still holds a deleted copy: bring that back.
      if (patched.status === 404 || patched.status === 410) {
        const made = await this.google(
          token,
          "POST",
          `${this.cal(s)}/events`,
          { id: eventId, ...full },
          [409],
        );
        if (made.status === 409) await this.google(token, "PUT", path, full);
      }
      await this.synced(tenantId, staffId);
      return true;
    } catch (err) {
      await this.noteError(tenantId, staffId, err);
      return false;
    }
  }

  private async remove(tenantId: string, staffId: string, eventId: string): Promise<void> {
    const s = await this.connection(tenantId, staffId);
    if (!s) return; // not connected any more: we can't reach that calendar
    const token = await this.accessToken(tenantId, s);
    if (!token) return;
    try {
      await this.google(token, "DELETE", `${this.cal(s)}/events/${eventId}`, undefined, [404, 410]);
      await this.synced(tenantId, staffId);
    } catch (err) {
      await this.noteError(tenantId, staffId, err);
      throw err;
    }
  }

  private async synced(tenantId: string, staffId: string) {
    await withTenant(this.prisma, tenantId, (tx) =>
      tx.staff.updateMany({
        where: { tenantId, id: staffId },
        data: { gcalSyncedAt: new Date(), gcalError: null },
      }),
    );
  }

  // ---------------------------------------------------------------- out: our bookings → Google

  private async pushAppointment(tenantId: string, id: string) {
    const first = await withTenant(this.prisma, tenantId, (tx) =>
      tx.appointment.findFirst({
        where: { tenantId, id },
        select: { id: true, recurrenceId: true },
      }),
    );
    if (!first) return;
    // A series is booked or cancelled ("this one and the later ones") in one go: bring its upcoming ones along.
    const ids = first.recurrenceId
      ? (
          await withTenant(this.prisma, tenantId, (tx) =>
            tx.appointment.findMany({
              where: {
                tenantId,
                recurrenceId: first.recurrenceId,
                startsAt: { gte: new Date(Date.now() - DAY) },
              },
              select: { id: true },
              orderBy: { startsAt: "asc" },
              take: 60,
            }),
          )
        ).map((r) => r.id)
      : [];
    for (const one of new Set([id, ...ids])) await this.pushOne(tenantId, one);
  }

  private async pushOne(tenantId: string, id: string) {
    const items = await withTenant(this.prisma, tenantId, (tx) =>
      tx.appointmentItem.findMany({
        where: { tenantId, appointmentId: id },
        include: {
          service: { select: { name: true } },
          appointment: {
            select: {
              refCode: true,
              notes: true,
              status: true,
              deletedAt: true,
              client: { select: { firstName: true, lastName: true } },
              branch: { select: { timezone: true, address: true, city: true } },
              classAttendees: { select: { id: true }, take: 1 },
            },
          },
        },
      }),
    );
    for (const i of items) {
      // A class's clients show as the class itself.
      if (i.appointment.classAttendees.length) continue;
      const was = parsePointer(i.gcalEventId);
      const live =
        !i.deletedAt && !i.appointment.deletedAt && !["cancelled", "no_show"].includes(i.status);
      const eventId = eventIdFor(i.id);
      if (was && (!live || was.staffId !== i.staffId)) {
        await this.remove(tenantId, was.staffId, was.eventId).catch(() => undefined);
        await this.setPointer(tenantId, "item", i.id, null);
      }
      if (!live) continue;
      const tz = i.appointment.branch.timezone;
      const done = await this.upsert(tenantId, i.staffId, eventId, {
        summary: [i.service.name, fullName(i.appointment.client)].filter(Boolean).join(" · "),
        description: [`Booking ${i.appointment.refCode}`, i.appointment.notes]
          .filter(Boolean)
          .join("\n"),
        location: address(i.appointment.branch),
        start: { dateTime: i.startsAt.toISOString(), timeZone: tz },
        end: { dateTime: i.endsAt.toISOString(), timeZone: tz },
      });
      if (done) await this.setPointer(tenantId, "item", i.id, pointer(i.staffId, eventId));
    }
  }

  private async pushClass(tenantId: string, id: string) {
    const c = await withTenant(this.prisma, tenantId, (tx) =>
      tx.classSession.findFirst({
        where: { tenantId, id },
        include: {
          service: { select: { name: true } },
          classAttendees: {
            where: { deletedAt: null, status: { notIn: ["cancelled", "no_show"] } },
            select: { id: true },
          },
        },
      }),
    );
    if (!c) return;
    const staff = await withTenant(this.prisma, tenantId, (tx) =>
      tx.staff.findFirst({ where: { tenantId, id: c.staffId }, select: { branchId: true } }),
    );
    const branch = await withTenant(this.prisma, tenantId, (tx) =>
      tx.branch.findFirst({
        where: { tenantId, deletedAt: null, ...(staff?.branchId ? { id: staff.branchId } : {}) },
        orderBy: { createdAt: "asc" },
        select: { timezone: true, address: true, city: true },
      }),
    );
    const was = parsePointer(c.gcalEventId);
    const eventId = eventIdFor(c.id);
    const live = !c.deletedAt;
    if (was && (!live || was.staffId !== c.staffId)) {
      await this.remove(tenantId, was.staffId, was.eventId).catch(() => undefined);
      await this.setPointer(tenantId, "class", c.id, null);
    }
    if (!live) return;
    const tz = branch?.timezone ?? "UTC";
    const done = await this.upsert(tenantId, c.staffId, eventId, {
      summary: `${c.service.name} (class, ${c.classAttendees.length}/${c.capacity})`,
      location: address(branch ?? null),
      start: { dateTime: c.startsAt.toISOString(), timeZone: tz },
      end: { dateTime: c.endsAt.toISOString(), timeZone: tz },
    });
    if (done) await this.setPointer(tenantId, "class", c.id, pointer(c.staffId, eventId));
  }

  private async setPointer(
    tenantId: string,
    what: "item" | "class",
    id: string,
    value: string | null,
  ) {
    await withTenant(this.prisma, tenantId, (tx) =>
      what === "item"
        ? tx.appointmentItem.updateMany({ where: { tenantId, id }, data: { gcalEventId: value } })
        : tx.classSession.updateMany({ where: { tenantId, id }, data: { gcalEventId: value } }),
    );
  }

  /** Just connected: copy the stylist's upcoming bookings and classes to their calendar. */
  private async backfill(tenantId: string, staffId: string) {
    const now = new Date();
    const until = new Date(now.getTime() + BACKFILL_DAYS * DAY);
    const { appts, classes } = await withTenant(this.prisma, tenantId, async (tx) => ({
      appts: await tx.appointmentItem.findMany({
        where: {
          tenantId,
          staffId,
          deletedAt: null,
          endsAt: { gt: now },
          startsAt: { lt: until },
          status: { notIn: ["cancelled", "no_show"] },
        },
        select: { appointmentId: true },
        distinct: ["appointmentId"],
        take: BACKFILL_LIMIT,
      }),
      classes: await tx.classSession.findMany({
        where: { tenantId, staffId, deletedAt: null, endsAt: { gt: now }, startsAt: { lt: until } },
        select: { id: true },
        take: BACKFILL_LIMIT,
      }),
    }));
    for (const a of appts) await this.pushOne(tenantId, a.appointmentId);
    for (const c of classes) await this.pushClass(tenantId, c.id);
  }

  // ---------------------------------------------------------------- in: the stylist's own Google events → busy time

  /** Read the stylist's calendar and replace their busy blocks with what's there now. */
  async pull(tenantId: string, staffId: string) {
    const s = await this.connection(tenantId, staffId);
    if (!s) return;
    const token = await this.accessToken(tenantId, s);
    if (!token) return;
    const from = new Date(Date.now() - DAY);
    const to = new Date(Date.now() + PULL_AHEAD_DAYS * DAY);
    const blocks: { start: number; end: number }[] = [];
    try {
      let page: string | undefined;
      for (let n = 0; n < 20; n++) {
        const q = new URLSearchParams({
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          singleEvents: "true",
          maxResults: "2500",
          showDeleted: "false",
        });
        if (page) q.set("pageToken", page);
        const r = await this.google<{
          items?: GoogleEvent[];
          nextPageToken?: string;
          timeZone?: string;
        }>(token, "GET", `${this.cal(s)}/events?${q.toString()}`);
        for (const e of r.body?.items ?? []) {
          const b = busyOf(e, r.body?.timeZone ?? "UTC");
          if (b) blocks.push(b);
        }
        page = r.body?.nextPageToken;
        if (!page) break;
      }
    } catch (err) {
      await this.noteError(tenantId, staffId, err);
      return;
    }
    const clear = await withTenant(this.prisma, tenantId, async (tx) => {
      const old = await tx.staffBusyBlock.findMany({
        where: { tenantId, staffId },
        select: { startsAt: true, endsAt: true },
      });
      await tx.staffBusyBlock.deleteMany({ where: { tenantId, staffId } });
      if (blocks.length)
        await tx.staffBusyBlock.createMany({
          data: blocks.map((b) => ({
            tenantId,
            staffId,
            startsAt: new Date(b.start),
            endsAt: new Date(b.end),
            source: "gcal",
          })),
        });
      await tx.staff.update({
        where: { id: staffId },
        data: { gcalSyncedAt: new Date(), gcalError: null },
      });
      const changed = [
        ...old.map((o) => ({ start: o.startsAt.getTime(), end: o.endsAt.getTime() })),
        ...blocks,
      ];
      return this.availability.invalidateFor(
        tx,
        tenantId,
        s.branchId,
        instantsOf(changed.map((c) => ({ startsAt: new Date(c.start), endsAt: new Date(c.end) }))),
      );
    });
    await clear();
  }

  /**
   * Ask Google to tell us about changes (a watch channel on the calendar's events), replacing the one we had. Google
   * only calls public HTTPS addresses: when it refuses, read the calendar every POLL_EVERY instead.
   */
  private async watch(tenantId: string, staffId: string) {
    const s = await this.connection(tenantId, staffId);
    if (!s) return;
    const token = await this.accessToken(tenantId, s);
    if (!token) return;
    await this.stopChannel(s, token);
    const channelId = randomUUID();
    const secret = randomToken(32);
    let next = Date.now() + POLL_EVERY;
    try {
      const r = await this.google<{ resourceId?: string; expiration?: string }>(
        token,
        "POST",
        `${this.cal(s)}/events/watch`,
        {
          id: channelId,
          type: "web_hook",
          address: `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/webhooks/gcal`,
          token: secret,
          params: { ttl: String(WATCH_TTL_S) },
        },
      );
      const expires = Number(r.body?.expiration ?? Date.now() + WATCH_TTL_S * 1000);
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.staff.update({
          where: { id: staffId },
          data: {
            gcalChannelId: channelId,
            gcalResourceId: r.body?.resourceId ?? null,
            gcalChannelTokenHash: sha256Hex(secret),
            gcalChannelExpiresAt: new Date(expires),
          },
        }),
      );
      next = Math.max(Date.now() + MIN, expires - HOUR);
    } catch (err) {
      this.log.warn(
        `${staffId}: no watch channel, reading every ${POLL_EVERY / MIN} min: ${String(err)}`,
      );
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.staff.update({
          where: { id: staffId },
          data: {
            gcalChannelId: null,
            gcalResourceId: null,
            gcalChannelTokenHash: null,
            gcalChannelExpiresAt: null,
          },
        }),
      );
    }
    await this.enqueue(
      { kind: "renew", tenantId, staffId },
      { jobId: `renew-${staffId}-${next}`, delay: next - Date.now() },
    );
  }

  private async stopChannel(
    s: {
      id: string;
      gcalChannelId: string | null;
      gcalResourceId: string | null;
      gcalRefreshTokenEnc: string | null;
      tenantId: string;
    },
    token?: string,
  ) {
    if (!s.gcalChannelId || !s.gcalResourceId) return;
    try {
      const t = token ?? (await this.accessToken(s.tenantId, s));
      if (t)
        await this.google(
          t,
          "POST",
          "/channels/stop",
          { id: s.gcalChannelId, resourceId: s.gcalResourceId },
          [404],
        );
    } catch (err) {
      this.log.warn(`channel stop failed: ${String(err)}`);
    }
  }
}

/** A Google event as busy time, or null: free ("transparent"), cancelled and our own events don't count. */
export function busyOf(e: GoogleEvent, calendarTz: string): { start: number; end: number } | null {
  if (e.status === "cancelled" || e.transparency === "transparent") return null;
  if (e.extendedProperties?.private?.salonCrm === "1") return null;
  const at = (p?: { dateTime?: string; date?: string }) => {
    if (p?.dateTime) return Date.parse(p.dateTime);
    // All-day events run from midnight to midnight in the calendar's own zone.
    if (p?.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date))
      return localToInstant(p.date, 0, calendarTz) ?? Date.parse(`${p.date}T00:00:00Z`);
    return NaN;
  };
  const start = at(e.start);
  const end = at(e.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

/** Enough instants to touch every date a set of ranges covers (for clearing cached free times). */
function instantsOf(ranges: { startsAt: Date; endsAt: Date }[]): number[] {
  const out: number[] = [];
  for (const r of ranges) {
    const end = r.endsAt.getTime();
    for (let t = r.startsAt.getTime(); t < end && out.length < 5000; t += 12 * HOUR) out.push(t);
    out.push(end);
  }
  return out;
}
