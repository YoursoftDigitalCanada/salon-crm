// The owner's own knowledge sources on the Knowledge base page (Phase 18D), for owners and managers (settings.manage,
// as the FAQs and the page itself): uploaded documents (/kb/uploads) and the salon's website (/kb/website). The work is
// in KnowledgeSourcesService; notes are notes.controller.ts.
//
// GET    /kb/uploads           the salon's documents: name, kind, size, status (queued, running, completed, failed), why
//                              one failed, characters read, passages the AI has of it; and the limits
// POST   /kb/uploads           multipart/form-data, one file in "file" (PDF, .docx, .txt, .md; at most 10 MB): 201 with
//                              the document "queued" (its text is read in the background); 400 for a wrong or empty
//                              file, 409 UPLOAD_LIMIT past MAX_UPLOADS
// DELETE /kb/uploads/:id       removes it, its knowledge and its stored file (204)
// GET    /kb/website           { website: null | { url, status, error, pagesFound, importedAt, pages[] }, limits }
// PUT    /kb/website {url}     saves the address and imports it (202 with the website "queued"); 409 while an import runs
// POST   /kb/website/refresh   imports it again (202); 404 without a website
// DELETE /kb/website           removes the website, its pages and their knowledge (204)
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { KnowledgeSourcesService } from "./sources.service";
import { UPLOAD_MAX_BYTES } from "./upload-text";

const id = new ParseUUIDPipe();
const tooBig = () =>
  new BadRequestException({
    code: "VALIDATION_ERROR",
    message: "A file can be at most 10 MB",
    fields: { file: ["A file can be at most 10 MB"] },
  });
export const websiteSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1, "Enter your website's address")
      .max(2000, "At most 2000 characters"),
  })
  .strict();

@RequirePerm("settings.manage")
@Controller("kb")
export class KnowledgeSourcesController {
  constructor(private readonly sources: KnowledgeSourcesService) {}

  @Get("uploads")
  uploads(@Auth() a: AuthContext) {
    return this.sources.listUploads(a as TenantAuth);
  }

  /** multipart/form-data, one file in the "file" field. Read as client files are (clients/client-files.controller.ts). */
  @Post("uploads")
  @HttpCode(201)
  async upload(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    if (!req.isMultipart())
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "Send the file as an upload",
        fields: { file: ["Send the file as an upload"] },
      });
    let buffer: Buffer | null = null;
    let name: string | undefined;
    try {
      for await (const part of req.parts({
        limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 0, parts: 1 },
      })) {
        if (part.type === "file" && part.fieldname === "file" && buffer === null) {
          name = part.filename;
          buffer = await part.toBuffer();
          if (part.file.truncated) throw tooBig();
        } else if (part.type === "file") await part.toBuffer();
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "FST_REQ_FILE_TOO_LARGE") throw tooBig();
      if (code?.startsWith("FST_"))
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "Send one file in the file field",
          fields: { file: ["Send one file in the file field"] },
        });
      throw err;
    }
    return this.sources.upload(a as TenantAuth, name, buffer);
  }

  @Delete("uploads/:id")
  @HttpCode(204)
  async removeUpload(@Auth() a: AuthContext, @Param("id", id) uid: string) {
    await this.sources.removeUpload(a as TenantAuth, uid);
  }

  @Get("website")
  website(@Auth() a: AuthContext) {
    return this.sources.getWebsite(a as TenantAuth);
  }

  @Put("website")
  @HttpCode(202)
  setWebsite(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(websiteSchema)) body: z.infer<typeof websiteSchema>,
  ) {
    return this.sources.setWebsite(a as TenantAuth, body.url);
  }

  @Post("website/refresh")
  @HttpCode(202)
  refreshWebsite(@Auth() a: AuthContext) {
    return this.sources.refreshWebsite(a as TenantAuth);
  }

  @Delete("website")
  @HttpCode(204)
  async removeWebsite(@Auth() a: AuthContext) {
    await this.sources.removeWebsite(a as TenantAuth);
  }
}
