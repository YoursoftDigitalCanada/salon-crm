import { BadRequestException, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res } from "@nestjs/common";
import { clientImportSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ClientImportService, IMPORT_MAX_BYTES } from "./import.service";

const id = new ParseUUIDPipe();
const fail = (field: string, message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

/** One file in the "file" field, plus short text fields. */
export async function readUpload(req: FastifyRequest): Promise<{ file: Buffer | null; fileName: string | null; fields: Record<string, string> }> {
  if (!req.isMultipart()) throw fail("file", "Send the file as an upload");
  let file: Buffer | null = null;
  let fileName: string | null = null;
  const fields: Record<string, string> = {};
  try {
    for await (const part of req.parts({ limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 4, fieldSize: 64 * 1024, parts: 5 } })) {
      if (part.type === "file") {
        const buf = await part.toBuffer();
        if (part.file.truncated) throw fail("file", "A file can be at most 10 MB");
        if (part.fieldname === "file" && file === null) {
          file = buf;
          fileName = part.filename || null;
        }
      } else fields[part.fieldname] = String(part.value);
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "FST_REQ_FILE_TOO_LARGE") throw fail("file", "A file can be at most 10 MB");
    if (code?.startsWith("FST_")) throw fail("file", "Send one file in the file field");
    throw err;
  }
  return { file, fileName, fields };
}

/** Client import (PLAN.md §7: `POST /clients/import` → job). Anyone who may edit clients may import them. */
@Controller("clients")
export class ClientImportController {
  constructor(private readonly imports: ClientImportService) {}

  /** multipart: file. Returns the headers, a sample and the suggested column for each header. */
  @RequirePerm("clients.edit")
  @Post("import/preview")
  @HttpCode(200)
  async preview(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    const { file } = await readUpload(req);
    return this.imports.preview(a as TenantAuth, file);
  }

  /** multipart: file + options (JSON: source, columns, dateOrder, onExisting). Queues the import; 202 with its id. */
  @RequirePerm("clients.edit")
  @Post("import")
  @HttpCode(202)
  async start(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    const { file, fileName, fields } = await readUpload(req);
    if (!file || file.length === 0) throw fail("file", "Choose a file to import");
    let raw: unknown;
    try {
      raw = JSON.parse(fields.options ?? "");
    } catch {
      throw fail("options", "Send the import options");
    }
    const parsed = clientImportSchema.safeParse(raw);
    if (!parsed.success) {
      const out: Record<string, string[]> = {};
      for (const i of parsed.error.issues) (out[i.path.join(".") || "options"] ??= []).push(i.message);
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Check the import options", fields: out });
    }
    return this.imports.start(a as TenantAuth, file, fileName, parsed.data);
  }

  @RequirePerm("clients.edit")
  @Get("imports")
  list(@Auth() a: AuthContext) {
    return this.imports.list(a as TenantAuth);
  }

  @RequirePerm("clients.edit")
  @Get("imports/:id")
  get(@Auth() a: AuthContext, @Param("id", id) iid: string) {
    return this.imports.get(a as TenantAuth, iid);
  }

  /** CSV of the rows that weren't imported or came in with a warning. */
  @RequirePerm("clients.edit")
  @Get("imports/:id/report")
  async report(@Auth() a: AuthContext, @Param("id", id) iid: string, @Res() reply: FastifyReply) {
    const body = await this.imports.report(a as TenantAuth, iid);
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="import-${iid.slice(0, 8)}-report.csv"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(body);
  }
}
