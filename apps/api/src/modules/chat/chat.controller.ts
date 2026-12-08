import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type AddChatMembers,
  addChatMembersSchema,
  type CreateChatChannel,
  createChatChannelSchema,
  type EditChatMessage,
  editChatMessageSchema,
  type ListChatMessages,
  listChatMessagesSchema,
  type PostChatMessage,
  postChatMessageSchema,
} from "@salon/shared";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ChatService } from "./chat.service";

const uuid = new ParseUUIDPipe();
/** Ids from the path, lowercased (uuids compare in any case in Postgres, but "is this me?" compares strings). */
const id = { transform: async (v: string, m: Parameters<ParseUUIDPipe["transform"]>[1]) => (await uuid.transform(v, m)).toLowerCase() };

/** Team chat (PLAN.md §6 `/chat/channels`, `/chat/channels/:id/messages`): everyone with chat.use (§7: every role). */
@Controller("chat")
@RequirePerm("chat.use")
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  /** Who I can chat with: the salon's active members (the "New message" picker; /members needs team.manage). */
  @Get("people")
  people(@Auth() a: AuthContext) {
    return this.chat.people(a as TenantAuth);
  }

  @Get("channels")
  list(@Auth() a: AuthContext) {
    return this.chat.list(a as TenantAuth);
  }

  /** 201 with a new channel or DM; 200 with the DM that already existed. */
  @Post("channels")
  async create(@Auth() a: AuthContext, @Body(new ZodPipe(createChatChannelSchema)) d: CreateChatChannel, @Res({ passthrough: true }) res: FastifyReply) {
    const r = await this.chat.create(a as TenantAuth, d);
    res.status(r.created ? 201 : 200);
    return r.channel;
  }

  @Post("channels/:id/members")
  @HttpCode(200)
  addMembers(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Body(new ZodPipe(addChatMembersSchema)) d: AddChatMembers) {
    return this.chat.addMembers(a as TenantAuth, channelId, d);
  }

  @Delete("channels/:id/members/:userId")
  @HttpCode(204)
  removeMember(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Param("userId", id) userId: string) {
    return this.chat.removeMember(a as TenantAuth, channelId, userId);
  }

  @Get("channels/:id/messages")
  messages(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Query(new ZodPipe(listChatMessagesSchema)) q: ListChatMessages) {
    return this.chat.messages(a as TenantAuth, channelId, q);
  }

  @Post("channels/:id/messages")
  post(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Body(new ZodPipe(postChatMessageSchema)) d: PostChatMessage) {
    return this.chat.post(a as TenantAuth, channelId, d);
  }

  @Patch("channels/:id/messages/:messageId")
  edit(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Param("messageId", id) messageId: string, @Body(new ZodPipe(editChatMessageSchema)) d: EditChatMessage) {
    return this.chat.edit(a as TenantAuth, channelId, messageId, d.body);
  }

  @Delete("channels/:id/messages/:messageId")
  @HttpCode(204)
  remove(@Auth() a: AuthContext, @Param("id", id) channelId: string, @Param("messageId", id) messageId: string) {
    return this.chat.remove(a as TenantAuth, channelId, messageId);
  }

  @Post("channels/:id/read")
  @HttpCode(204)
  read(@Auth() a: AuthContext, @Param("id", id) channelId: string) {
    return this.chat.read(a as TenantAuth, channelId);
  }
}
