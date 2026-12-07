import { BadRequestException, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ClientFilesService } from "./client-files.service";
import { CLIENT_FILE_MAX_BYTES, FILE_KINDS } from "./files";

const id = new ParseUUIDPipe();
const kindQuery = z.object({ kind: z.enum(FILE_KINDS, { message: "Pick photo_before, photo_after, consent or doc" }) });
const tooBig = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "A file can be at most 10 MB", fields: { file: ["A file can be at most 10 MB"] } });

@Controller()
export class ClientFilesController {
  constructor(private readonly files: ClientFilesService) {}

  @Get("clients/:id/files")
  list(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.files.list(a as TenantAuth, cid);
  }

  /** multipart/form-data, one file in the "file" field; ?kind=photo_before|photo_after|consent|doc. */
  @RequirePerm("clients.edit")
  @Post("clients/:id/files")
  async upload(@Auth() a: AuthContext, @Param("id", id) cid: string, @Query(new ZodPipe(kindQuery)) q: z.infer<typeof kindQuery>, @Req() req: FastifyRequest) {
    if (!req.isMultipart()) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Send the file as an upload", fields: { file: ["Send the file as an upload"] } });
    let buffer: Buffer | null = null;
    try {
      for await (const part of req.parts({ limits: { fileSize: CLIENT_FILE_MAX_BYTES, files: 1, fields: 0, parts: 1 } })) {
        if (part.type === "file" && part.fieldname === "file" && buffer === null) {
          buffer = await part.toBuffer();
          if (part.file.truncated) throw tooBig();
        } else if (part.type === "file") await part.toBuffer();
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "FST_REQ_FILE_TOO_LARGE") throw tooBig();
      if (code?.startsWith("FST_")) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Send one file in the file field", fields: { file: ["Send one file in the file field"] } });
      throw err;
    }
    return this.files.upload(a as TenantAuth, cid, q.kind, buffer);
  }

  @RequirePerm("clients.edit")
  @Delete("clients/:id/files/:fileId")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) cid: string, @Param("fileId", id) fid: string) {
    await this.files.remove(a as TenantAuth, cid, fid);
  }

  /** Opens a file from a signed link (an <img> can't send a token). Private cache only; sandboxed; never sniffed. */
  @Public()
  @Get("client-files/:fileId")
  async open(@Param("fileId", id) fid: string, @Query() q: Record<string, string>, @Res() reply: FastifyReply, @Req() _req: FastifyRequest) {
    const f = await this.files.open(fid, q);
    if (!f) throw new NotFoundException({ code: "NOT_FOUND", message: "No such file" });
    return reply
      .header("content-type", f.type)
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-site")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("referrer-policy", "no-referrer")
      .header("cache-control", "private, max-age=3600")
      .send(f.body);
  }
}
