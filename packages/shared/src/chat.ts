/**
 * Phase 14: team chat (PLAN.md §2J "Messages: internal team chat, channels + DMs, replies, realtime", §5.9 chat_*,
 * §6 `/chat/channels`, `/chat/channels/:id/messages`). A salon has one General channel everyone is in, named channels
 * anyone with chat.use may start, and one direct-message channel per pair of people.
 */
import { z } from "zod";

/** A uuid, lowercased: Postgres compares uuids in any case, but "me" checks and de-duplication compare strings. */
const uuid = (what: string) =>
  z
    .string()
    .uuid(`Unknown ${what}`)
    .transform((s) => s.toLowerCase());
/** A list of uuids, lowercased then de-duplicated (the same person twice in another case is one person). */
const uuids = (what: string) => z.array(uuid(what));
const unique = (a: string[]) => [...new Set(a)];

/** A message's text: what the theme's composer sends (Enter sends, Shift+Enter is a new line). */
export const CHAT_BODY_MAX = 4000;
export const CHAT_NAME_MAX = 60;
/** A mention or a DM tells the person (bell + push) at most once per channel in this long. */
export const CHAT_NOTIFY_EVERY_MS = 5 * 60_000;
export const CHAT_PAGE_DEFAULT = 50;
export const CHAT_PAGE_MAX = 100;

/** The key of the DM between two people: both ids, sorted, so either side opening it finds the same one. */
export function dmKey(a: string, b: string): string {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()].sort();
  return `dm:${x}:${y}`;
}

const body = z
  .string({ required_error: "Write a message" })
  .trim()
  .min(1, "Write a message")
  .max(CHAT_BODY_MAX, `At most ${CHAT_BODY_MAX} characters`);

/** POST /chat/channels: a named channel (with the people to add), or the DM with one person (opened if it exists). */
export const createChatChannelSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("channel"),
    name: z.string({ required_error: "Name the channel" }).trim().min(1, "Name the channel").max(CHAT_NAME_MAX, `At most ${CHAT_NAME_MAX} characters`),
    memberIds: uuids("team member").max(100).default([]).transform(unique),
  }),
  z.object({ kind: z.literal("dm"), userId: uuid("team member") }),
]);
export type CreateChatChannel = z.infer<typeof createChatChannelSchema>;

/** POST /chat/channels/:id/messages. `mentions`: the people @-mentioned (each must be in the channel). */
export const postChatMessageSchema = z.object({
  body,
  mentions: uuids("team member").max(20).default([]).transform(unique),
});
export type PostChatMessage = z.infer<typeof postChatMessageSchema>;

/** PATCH /chat/channels/:id/messages/:messageId: the author changes the text. */
export const editChatMessageSchema = z.object({ body });
export type EditChatMessage = z.infer<typeof editChatMessageSchema>;

/** GET /chat/channels/:id/messages: newest first; `cursor` is the `next` of the previous page. */
export const listChatMessagesSchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(CHAT_PAGE_MAX).default(CHAT_PAGE_DEFAULT),
});
export type ListChatMessages = z.infer<typeof listChatMessagesSchema>;

/** POST /chat/channels/:id/members: add people to a named channel. */
export const addChatMembersSchema = z.object({ userIds: uuids("team member").min(1, "Pick someone").max(100).transform(unique) });
export type AddChatMembers = z.infer<typeof addChatMembersSchema>;

export type ChatChannelKind = "general" | "channel" | "dm";

export interface ChatChannelView {
  id: string;
  kind: ChatChannelKind;
  /** General's and a named channel's name; a DM's is the other person's name. */
  name: string;
  /** A DM: the other person. */
  withUserId: string | null;
  members: Array<{ userId: string; name: string }>;
  unread: number;
  lastMessage: { id: string; userId: string; body: string; at: string } | null;
  lastReadAt: string | null;
}

export interface ChatMessageView {
  id: string;
  channelId: string;
  userId: string;
  /** "" once deleted (the row stays, marked deleted). */
  body: string;
  at: string;
  editedAt: string | null;
  deleted: boolean;
}

/** The realtime event to a member's user room when a message is posted, edited or deleted. */
export interface ChatMessageEvent {
  channelId: string;
  messageId: string;
  action: "created" | "edited" | "deleted";
}
