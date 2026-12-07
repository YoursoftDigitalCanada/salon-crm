import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type ClientBulk,
  clientBulkSchema,
  type ClientCreate,
  type ClientMerge,
  clientMergeSchema,
  clientCreateSchema,
  type ClientListQuery,
  clientListQuerySchema,
  type ClientNoteCreate,
  clientNoteCreateSchema,
  type ClientNoteUpdate,
  clientNoteUpdateSchema,
  type ClientUpdate,
  clientUpdateSchema,
  type SegmentCreate,
  segmentCreateSchema,
  type SegmentUpdate,
  segmentUpdateSchema,
  type TagCreate,
  type TimelineQuery,
  timelineQuerySchema,
  tagCreateSchema,
  type TagUpdate,
  tagUpdateSchema,
} from "@salon/shared";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ClientsService } from "./clients.service";
import { ClientMergeService } from "./merge.service";
import { ClientTimelineService } from "./timeline.service";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;
const tagBody = z.object({ tagId: z.string().uuid("Pick a tag") });

/**
 * PLAN.md §6 "CRM / Clients" and §8 routes. Reading needs `clients.view` (every client) or `clients.own` (staff: their
 * own clients), checked in the service; changes need `clients.edit`.
 */
@Controller()
export class ClientsController {
  constructor(
    private readonly clients: ClientsService,
    private readonly merger: ClientMergeService,
    private readonly history: ClientTimelineService,
  ) {}

  @Get("clients/:id/timeline")
  timeline(@Auth() a: AuthContext, @Param("id", id) cid: string, @Query(new ZodPipe(timelineQuerySchema)) q: TimelineQuery) {
    return this.history.timeline(t(a), cid, q);
  }

  @Get("clients")
  list(@Auth() a: AuthContext, @Query(new ZodPipe(clientListQuerySchema)) q: ClientListQuery) {
    return this.clients.list(t(a), q);
  }

  @RequirePerm("clients.edit")
  @Post("clients/bulk")
  @HttpCode(200)
  bulk(@Auth() a: AuthContext, @Body(new ZodPipe(clientBulkSchema)) body: ClientBulk) {
    return this.clients.bulk(t(a), body);
  }

  /** Possible duplicates across the salon: needs the whole client list, so `clients.view`. */
  @RequirePerm("clients.view")
  @Get("clients/duplicates")
  duplicates(@Auth() a: AuthContext) {
    return this.merger.duplicates(t(a));
  }

  @RequirePerm("clients.view")
  @Get("clients/:id/duplicates")
  duplicatesOf(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.merger.duplicatesOf(t(a), cid);
  }

  @RequirePerm("clients.edit")
  @Post("clients/merge")
  @HttpCode(200)
  merge(@Auth() a: AuthContext, @Body(new ZodPipe(clientMergeSchema)) body: ClientMerge) {
    return this.merger.merge(t(a), body);
  }

  @Get("clients/:id")
  get(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.clients.get(t(a), cid);
  }

  @RequirePerm("clients.edit")
  @Post("clients")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(clientCreateSchema)) body: ClientCreate) {
    return this.clients.create(t(a), body);
  }

  @RequirePerm("clients.edit")
  @Patch("clients/:id")
  update(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(clientUpdateSchema)) body: ClientUpdate) {
    return this.clients.update(t(a), cid, body);
  }

  @RequirePerm("clients.edit")
  @Delete("clients/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    await this.clients.remove(t(a), cid);
  }

  /* tags on a client */

  @RequirePerm("clients.edit")
  @Post("clients/:id/tags")
  @HttpCode(200)
  tag(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(tagBody)) body: z.infer<typeof tagBody>) {
    return this.clients.addTag(t(a), cid, body.tagId);
  }

  @RequirePerm("clients.edit")
  @Delete("clients/:id/tags/:tagId")
  untag(@Auth() a: AuthContext, @Param("id", id) cid: string, @Param("tagId", id) tagId: string) {
    return this.clients.untag(t(a), cid, tagId);
  }

  /* notes */

  @Get("clients/:id/notes")
  notes(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.clients.listNotes(t(a), cid);
  }

  @RequirePerm("clients.edit")
  @Post("clients/:id/notes")
  addNote(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(clientNoteCreateSchema)) body: ClientNoteCreate) {
    return this.clients.addNote(t(a), cid, body);
  }

  @RequirePerm("clients.edit")
  @Patch("clients/:id/notes/:noteId")
  updateNote(@Auth() a: AuthContext, @Param("id", id) cid: string, @Param("noteId", id) nid: string, @Body(new ZodPipe(clientNoteUpdateSchema)) body: ClientNoteUpdate) {
    return this.clients.updateNote(t(a), cid, nid, body);
  }

  @RequirePerm("clients.edit")
  @Delete("clients/:id/notes/:noteId")
  @HttpCode(204)
  async removeNote(@Auth() a: AuthContext, @Param("id", id) cid: string, @Param("noteId", id) nid: string) {
    await this.clients.removeNote(t(a), cid, nid);
  }

  /* the salon's tags */

  @Get("tags")
  tags(@Auth() a: AuthContext) {
    return this.clients.listTags(t(a));
  }

  @RequirePerm("clients.edit")
  @Post("tags")
  createTag(@Auth() a: AuthContext, @Body(new ZodPipe(tagCreateSchema)) body: TagCreate) {
    return this.clients.createTag(t(a), body);
  }

  @RequirePerm("clients.edit")
  @Patch("tags/:id")
  updateTag(@Auth() a: AuthContext, @Param("id", id) tid: string, @Body(new ZodPipe(tagUpdateSchema)) body: TagUpdate) {
    return this.clients.updateTag(t(a), tid, body);
  }

  @RequirePerm("clients.edit")
  @Delete("tags/:id")
  @HttpCode(204)
  async removeTag(@Auth() a: AuthContext, @Param("id", id) tid: string) {
    await this.clients.removeTag(t(a), tid);
  }

  /* saved segments */

  @Get("segments")
  segments(@Auth() a: AuthContext) {
    return this.clients.listSegments(t(a));
  }

  @Get("segments/:id")
  segment(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    return this.clients.getSegment(t(a), sid);
  }

  @RequirePerm("clients.edit")
  @Post("segments")
  createSegment(@Auth() a: AuthContext, @Body(new ZodPipe(segmentCreateSchema)) body: SegmentCreate) {
    return this.clients.createSegment(t(a), body);
  }

  @RequirePerm("clients.edit")
  @Patch("segments/:id")
  updateSegment(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(segmentUpdateSchema)) body: SegmentUpdate) {
    return this.clients.updateSegment(t(a), sid, body);
  }

  @RequirePerm("clients.edit")
  @Delete("segments/:id")
  @HttpCode(204)
  async removeSegment(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    await this.clients.removeSegment(t(a), sid);
  }
}
