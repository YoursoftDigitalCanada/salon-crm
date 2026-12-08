// Team chat (Phase 14; PLAN.md §2J "Messages: internal team chat, channels + DMs, replies, realtime", §5.9 chat_*,
// §6 `/chat/channels`, `/chat/channels/:id/messages`, §7 "Tasks, team chat": every role). The salon's General channel
// (every active member is in it: a database trigger adds them), named channels anyone with chat.use may start, and one
// DM per pair of people (a unique key on the salon and the pair). Someone who isn't in a channel gets 404 for it, as if
// it didn't exist. Events go to each member's own room (`user:{id}`), worked out when they are sent, so someone taken
// out of a channel stops hearing it at once. Replies, attachments and typing indicators are not built (to be confirmed).
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  effectivePermissions,
  type PermissionOverrides,
  type AddChatMembers,
  CHAT_NOTIFY_EVERY_MS,
  type ChatChannelView,
  type ChatMessageEvent,
  type ChatMessageView,
  type CreateChatChannel,
  dmKey,
  type ListChatMessages,
  type PostChatMessage,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { NotifyUserService } from "../notify-user/notify-user.service";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Channel not found" });
const messageNotFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Message not found" });
const PREVIEW = 140;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type ChannelRow = { id: string; name: string; kind: "channel" | "dm"; key: string | null };
const kindOf = (c: { kind: string; key: string | null }): ChatChannelView["kind"] => (c.key === "general" ? "general" : c.kind === "dm" ? "dm" : "channel");

/** The page cursor: the last message's time and id (ties on time are broken by id, so paging is stable). */
export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id])).toString("base64url");
}
export function decodeCursor(c: string): { at: Date; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as [string, string];
    const d = new Date(at);
    if (Number.isNaN(d.getTime()) || typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("bad");
    return { at: d, id };
  } catch {
    throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Invalid cursor", fields: { cursor: ["Invalid cursor"] } });
  }
}

@Injectable()
export class ChatService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly realtime: RealtimeService,
    private readonly notifier: NotifyUserService,
    private readonly audit: AuditService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** The channel, if I am in it; otherwise 404 (another salon's, a deleted one, or one I'm not in look the same). */
  private async mine(tx: Tx, a: TenantAuth, channelId: string): Promise<ChannelRow> {
    const m = await tx.chatMember.findFirst({
      where: { tenantId: a.tenantId, channelId, userId: a.userId, channel: { deletedAt: null } },
      select: { channel: { select: { id: true, name: true, kind: true, key: true } } },
    });
    if (!m) throw notFound();
    return m.channel;
  }

  /** The active members of the salon among these people. */
  private async activeIds(tx: Tx, tenantId: string, userIds: string[]): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    const rows = await tx.membership.findMany({ where: { tenantId, status: "active", userId: { in: userIds } }, select: { userId: true } });
    return new Set(rows.map((r) => r.userId));
  }

  /**
   * Who hears about a channel now (events, bell rows, pushes): its members who are still active in the salon AND have
   * chat.use right now, after their role and per-person overrides (the guards' own resolver, effectivePermissions).
   * Read in the caller's transaction, so it is decided when the message is sent. Membership of the channel is left
   * alone: given chat.use back, they see the history again.
   */
  private async audience(tx: Tx, tenantId: string, channelId: string): Promise<string[]> {
    const rows = await tx.chatMember.findMany({ where: { tenantId, channelId }, select: { userId: true } });
    if (!rows.length) return [];
    const members = await tx.membership.findMany({
      where: { tenantId, status: "active", userId: { in: rows.map((r) => r.userId) } },
      select: { userId: true, role: true, permissions: true },
    });
    const can = new Set(members.filter((m) => effectivePermissions(m.role, m.permissions as PermissionOverrides).includes("chat.use")).map((m) => m.userId));
    return rows.map((r) => r.userId).filter((u) => can.has(u));
  }

  private emit(userIds: string[], event: string, payload: Record<string, unknown>) {
    for (const u of userIds) this.realtime.toUser(u, event, payload);
  }

  /** The salon's active members, me first. */
  async people(a: TenantAuth): Promise<{ data: Array<{ userId: string; name: string; role: string; isYou: boolean }> }> {
    return this.tx(a, async (tx) => {
      const rows = await tx.membership.findMany({
        where: { tenantId: a.tenantId, status: "active" },
        select: { userId: true, role: true, user: { select: { name: true } } },
        orderBy: { createdAt: "asc" },
      });
      const data = rows.map((r) => ({ userId: r.userId, name: r.user.name, role: r.role, isYou: r.userId === a.userId }));
      return { data: [...data.filter((d) => d.isYou), ...data.filter((d) => !d.isYou)] };
    });
  }

  /* ---------------- channels ---------------- */

  /** My channels: General first, then the most recently active; with unread counts (others' messages since I read). */
  async list(a: TenantAuth): Promise<{ data: ChatChannelView[] }> {
    return this.tx(a, async (tx) => {
      const mine = await tx.chatMember.findMany({
        where: { tenantId: a.tenantId, userId: a.userId, channel: { deletedAt: null } },
        select: { lastReadAt: true, channel: { select: { id: true, name: true, kind: true, key: true, createdAt: true } } },
      });
      return { data: await this.views(tx, a, mine) };
    });
  }

  private async views(
    tx: Tx,
    a: TenantAuth,
    mine: Array<{ lastReadAt: Date | null; channel: { id: string; name: string; kind: "channel" | "dm"; key: string | null; createdAt: Date } }>,
  ): Promise<ChatChannelView[]> {
    const ids = mine.map((m) => m.channel.id);
    if (!ids.length) return [];
    const [members, unread, last] = [
      await tx.chatMember.findMany({
        where: { tenantId: a.tenantId, channelId: { in: ids } },
        select: { channelId: true, userId: true, user: { select: { name: true } } },
        orderBy: { createdAt: "asc" },
      }),
      await tx.$queryRaw<{ channel_id: string; n: number }[]>`
        SELECT m.channel_id, count(x.id)::int AS n
          FROM chat_members m
          JOIN chat_messages x ON x.channel_id = m.channel_id AND x.tenant_id = m.tenant_id AND x.deleted_at IS NULL
                              AND x.user_id <> m.user_id AND (m.last_read_at IS NULL OR x.created_at > m.last_read_at)
         WHERE m.tenant_id = ${a.tenantId}::uuid AND m.user_id = ${a.userId}::uuid
         GROUP BY m.channel_id`,
      await tx.$queryRaw<{ id: string; channel_id: string; user_id: string; body: string; created_at: Date }[]>`
        SELECT DISTINCT ON (channel_id) id, channel_id, user_id, body, created_at
          FROM chat_messages
         WHERE tenant_id = ${a.tenantId}::uuid AND channel_id = ANY(${ids}::uuid[]) AND deleted_at IS NULL
         ORDER BY channel_id, created_at DESC, id DESC`,
    ];
    const active = await this.activeIds(tx, a.tenantId, [...new Set(members.map((m) => m.userId))]);
    const views = mine.map(({ channel: c, lastReadAt }): ChatChannelView & { _at: number } => {
      const people = members.filter((m) => m.channelId === c.id && active.has(m.userId)).map((m) => ({ userId: m.userId, name: m.user.name }));
      const other = c.kind === "dm" ? members.find((m) => m.channelId === c.id && m.userId !== a.userId) : undefined;
      const l = last.find((x) => x.channel_id === c.id);
      return {
        id: c.id,
        kind: kindOf(c),
        name: c.kind === "dm" ? (other?.user.name ?? c.name) : c.name,
        withUserId: other?.userId ?? null,
        members: people,
        unread: unread.find((u) => u.channel_id === c.id)?.n ?? 0,
        lastMessage: l ? { id: l.id, userId: l.user_id, body: cut(l.body, PREVIEW), at: l.created_at.toISOString() } : null,
        lastReadAt: lastReadAt?.toISOString() ?? null,
        _at: (l?.created_at ?? c.createdAt).getTime(),
      };
    });
    views.sort((x, y) => (x.kind === "general" ? -1 : y.kind === "general" ? 1 : y._at - x._at));
    return views.map(({ _at, ...v }) => v);
  }

  private async view(tx: Tx, a: TenantAuth, channelId: string): Promise<ChatChannelView> {
    const m = await tx.chatMember.findFirst({
      where: { tenantId: a.tenantId, channelId, userId: a.userId },
      select: { lastReadAt: true, channel: { select: { id: true, name: true, kind: true, key: true, createdAt: true } } },
    });
    if (!m) throw notFound();
    return (await this.views(tx, a, [m]))[0]!;
  }

  /** A named channel with the people picked, or the DM with one person (the existing one if there is one). */
  async create(a: TenantAuth, d: CreateChatChannel): Promise<{ channel: ChatChannelView; created: boolean }> {
    if (d.kind === "dm") return this.openDm(a, d.userId);
    const out = await this.tx(a, async (tx) => {
      const wanted = [...new Set(d.memberIds.filter((u) => u !== a.userId))];
      const active = await this.activeIds(tx, a.tenantId, wanted);
      const missing = wanted.filter((u) => !active.has(u));
      if (missing.length)
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Someone picked isn't in your team", fields: { memberIds: ["Someone picked isn't in your team"] } });
      const ch = await tx.chatChannel.create({ data: { tenantId: a.tenantId, name: d.name, kind: "channel" }, select: { id: true } });
      const now = new Date();
      await tx.chatMember.createMany({
        data: [a.userId, ...wanted].map((userId) => ({ tenantId: a.tenantId, channelId: ch.id, userId, lastReadAt: userId === a.userId ? now : null })),
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "chat.channel.create", entity: "chat_channel", entityId: ch.id, diff: { name: d.name, memberIds: wanted }, ip: a.ip });
      return { channel: await this.view(tx, a, ch.id), audience: [a.userId, ...wanted] };
    });
    this.emit(out.audience, "chat.changed", { channelId: out.channel.id });
    return { channel: out.channel, created: true };
  }

  private async openDm(a: TenantAuth, userId: string): Promise<{ channel: ChatChannelView; created: boolean }> {
    if (userId.toLowerCase() === a.userId.toLowerCase())
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Pick someone else", fields: { userId: ["Pick someone else"] } });
    const key = dmKey(a.userId, userId);
    const attempt = () =>
      this.tx(a, async (tx) => {
        if (!(await this.activeIds(tx, a.tenantId, [userId])).has(userId))
          throw new NotFoundException({ code: "NOT_FOUND", message: "Team member not found", fields: { userId: ["Team member not found"] } });
        const found = await tx.chatChannel.findFirst({ where: { tenantId: a.tenantId, key }, select: { id: true } });
        let created = false;
        let id = found?.id;
        if (!id) {
          id = (await tx.chatChannel.create({ data: { tenantId: a.tenantId, name: "", kind: "dm", key }, select: { id: true } })).id;
          created = true;
        }
        // Both people are in it (again, if one was ever taken out).
        await tx.chatMember.createMany({
          data: [a.userId, userId].map((u) => ({ tenantId: a.tenantId, channelId: id, userId: u, lastReadAt: u === a.userId ? new Date() : null })),
          skipDuplicates: true,
        });
        return { channel: await this.view(tx, a, id), created };
      });
    let out: { channel: ChatChannelView; created: boolean };
    try {
      out = await attempt();
    } catch (err) {
      // Both opened it at the same moment: the other insert won; read theirs.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") out = await attempt();
      else throw err;
    }
    if (out.created) this.emit([a.userId, userId], "chat.changed", { channelId: out.channel.id });
    return out;
  }

  /** Add people to a named channel (any member may). General has everyone; a DM is for two. */
  async addMembers(a: TenantAuth, channelId: string, d: AddChatMembers): Promise<ChatChannelView> {
    const out = await this.tx(a, async (tx) => {
      const ch = await this.mine(tx, a, channelId);
      if (kindOf(ch) !== "channel")
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "People can only be added to a named channel", fields: { userIds: ["People can only be added to a named channel"] } });
      const wanted = [...new Set(d.userIds)];
      const active = await this.activeIds(tx, a.tenantId, wanted);
      if (wanted.some((u) => !active.has(u)))
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Someone picked isn't in your team", fields: { userIds: ["Someone picked isn't in your team"] } });
      const added = await tx.chatMember.createMany({ data: wanted.map((userId) => ({ tenantId: a.tenantId, channelId, userId })), skipDuplicates: true });
      if (added.count)
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "chat.member.add", entity: "chat_channel", entityId: channelId, diff: { userIds: wanted }, ip: a.ip });
      return { view: await this.view(tx, a, channelId), audience: await this.audience(tx, a.tenantId, channelId) };
    });
    this.emit(out.audience, "chat.changed", { channelId });
    return out.view;
  }

  /** Take someone out of a named channel: yourself (leave), or anyone if you manage the team. They stop hearing it. */
  async removeMember(a: TenantAuth, channelId: string, userId: string): Promise<void> {
    const out = await this.tx(a, async (tx) => {
      const ch = await this.mine(tx, a, channelId);
      if (kindOf(ch) !== "channel")
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Only a named channel's people can change", fields: { userId: ["Only a named channel's people can change"] } });
      if (userId !== a.userId && !a.perms.includes("team.manage"))
        throw new ForbiddenException({ code: "FORBIDDEN", message: "Only someone who manages the team can take others out of a channel" });
      const before = await this.audience(tx, a.tenantId, channelId);
      const r = await tx.chatMember.deleteMany({ where: { tenantId: a.tenantId, channelId, userId } });
      if (!r.count) throw new NotFoundException({ code: "NOT_FOUND", message: "Not in this channel" });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "chat.member.remove", entity: "chat_channel", entityId: channelId, diff: { userId, left: userId === a.userId }, ip: a.ip });
      return before;
    });
    this.emit(out, "chat.changed", { channelId });
  }

  /* ---------------- messages ---------------- */

  /** Newest first, `limit` at a time; `next` is the cursor for older ones (null at the start of the channel). */
  async messages(a: TenantAuth, channelId: string, q: ListChatMessages): Promise<{ data: ChatMessageView[]; next: string | null }> {
    const c = q.cursor ? decodeCursor(q.cursor) : null;
    return this.tx(a, async (tx) => {
      await this.mine(tx, a, channelId);
      const rows = await tx.chatMessage.findMany({
        where: {
          tenantId: a.tenantId,
          channelId,
          ...(c ? { OR: [{ createdAt: { lt: c.at } }, { createdAt: c.at, id: { lt: c.id } }] } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      const lastRow = page[page.length - 1];
      return { data: page.map(toView), next: rows.length > q.limit && lastRow ? encodeCursor(lastRow.createdAt, lastRow.id) : null };
    });
  }

  /**
   * Post a message. A DM's other person, and anyone @-mentioned in a channel, is told (bell + push) at most once per
   * channel every 5 minutes. The author has read up to here.
   */
  async post(a: TenantAuth, channelId: string, d: PostChatMessage): Promise<ChatMessageView> {
    const out = await this.tx(a, async (tx) => {
      const ch = await this.mine(tx, a, channelId);
      const now = new Date();
      const msg = await tx.chatMessage.create({ data: { tenantId: a.tenantId, channelId, userId: a.userId, body: d.body } });
      const audience = await this.audience(tx, a.tenantId, channelId);
      const kind = kindOf(ch);
      const targets = (kind === "dm" ? audience : [...new Set(d.mentions)].filter((u) => audience.includes(u))).filter((u) => u !== a.userId);
      const cutoff = new Date(now.getTime() - CHAT_NOTIFY_EVERY_MS);
      const due: string[] = [];
      // chat_members rows are locked in one fixed order (by user id), whoever posts: two people in a DM posting at once
      // would otherwise each lock their own row (read up to here) and then wait on the other's (notified), a deadlock.
      for (const u of [...new Set([a.userId, ...targets])].sort()) {
        if (u === a.userId) {
          await tx.chatMember.updateMany({ where: { tenantId: a.tenantId, channelId, userId: a.userId }, data: { lastReadAt: msg.createdAt } });
          continue;
        }
        // A compare-and-set, so two messages at once still notify once.
        const r = await tx.chatMember.updateMany({
          where: { tenantId: a.tenantId, channelId, userId: u, OR: [{ notifiedAt: null }, { notifiedAt: { lt: cutoff } }] },
          data: { notifiedAt: now },
        });
        if (r.count) due.push(u);
      }
      if (due.length) {
        const author = (await tx.user.findUnique({ where: { id: a.userId }, select: { name: true } }))?.name ?? "Someone";
        await this.notifier.notify(tx, {
          tenantId: a.tenantId,
          userIds: due,
          type: "chat_message",
          title: kind === "dm" ? `${author} sent you a message` : `${author} mentioned you in ${ch.name}`,
          body: cut(d.body, PREVIEW),
          link: `/messages/${channelId}`,
        });
      }
      return { msg, audience };
    });
    this.emit(out.audience, "chat.message", { channelId, messageId: out.msg.id, action: "created" } satisfies ChatMessageEvent);
    return toView(out.msg);
  }

  /** Only the author changes or deletes a message; a deleted one stays in the thread as "deleted". */
  private async ownMessage(tx: Tx, a: TenantAuth, channelId: string, messageId: string) {
    await this.mine(tx, a, channelId);
    const m = await tx.chatMessage.findFirst({ where: { tenantId: a.tenantId, channelId, id: messageId, deletedAt: null } });
    if (!m) throw messageNotFound();
    if (m.userId !== a.userId) throw new ForbiddenException({ code: "FORBIDDEN", message: "Only the person who wrote a message can change it" });
    return m;
  }

  async edit(a: TenantAuth, channelId: string, messageId: string, body: string): Promise<ChatMessageView> {
    const out = await this.tx(a, async (tx) => {
      await this.ownMessage(tx, a, channelId, messageId);
      const msg = await tx.chatMessage.update({ where: { id: messageId }, data: { body, editedAt: new Date() } });
      return { msg, audience: await this.audience(tx, a.tenantId, channelId) };
    });
    this.emit(out.audience, "chat.message", { channelId, messageId, action: "edited" } satisfies ChatMessageEvent);
    return toView(out.msg);
  }

  async remove(a: TenantAuth, channelId: string, messageId: string): Promise<void> {
    const audience = await this.tx(a, async (tx) => {
      await this.ownMessage(tx, a, channelId, messageId);
      await tx.chatMessage.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
      return this.audience(tx, a.tenantId, channelId);
    });
    this.emit(audience, "chat.message", { channelId, messageId, action: "deleted" } satisfies ChatMessageEvent);
  }

  /** I've read the channel up to now: its unread count goes to 0 (my other tabs hear it too). */
  async read(a: TenantAuth, channelId: string): Promise<void> {
    await this.tx(a, async (tx) => {
      await this.mine(tx, a, channelId);
      await tx.chatMember.updateMany({ where: { tenantId: a.tenantId, channelId, userId: a.userId }, data: { lastReadAt: new Date() } });
    });
    this.realtime.toUser(a.userId, "chat.read", { channelId });
  }
}

function toView(m: { id: string; channelId: string; userId: string; body: string; createdAt: Date; editedAt: Date | null; deletedAt: Date | null }): ChatMessageView {
  const deleted = m.deletedAt !== null;
  return {
    id: m.id,
    channelId: m.channelId,
    userId: m.userId,
    body: deleted ? "" : m.body,
    at: m.createdAt.toISOString(),
    editedAt: deleted ? null : (m.editedAt?.toISOString() ?? null),
    deleted,
  };
}
