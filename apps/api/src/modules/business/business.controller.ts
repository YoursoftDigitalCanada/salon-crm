import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Patch, Post, Req } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type BusinessUpdate, businessUpdateSchema } from "@salon/shared";
import type { FastifyRequest } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { LOGO_MAX_BYTES } from "../storage/image";
import { BusinessService } from "./business.service";

const tooBig = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "The logo can be at most 2 MB", fields: { logo: ["The logo can be at most 2 MB"] } });

@Controller("business")
export class BusinessController {
  constructor(private readonly business: BusinessService) {}

  @Get()
  get(@Auth() a: AuthContext) {
    return this.business.get(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Patch()
  update(@Auth() a: AuthContext, @Body(new ZodPipe(businessUpdateSchema)) body: BusinessUpdate) {
    return this.business.update(a as TenantAuth, body);
  }

  /** multipart/form-data with one file in the "logo" field (Pronto's field name). */
  @RequirePerm("settings.manage")
  @Post("logo")
  @HttpCode(200)
  async setLogo(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    if (!req.isMultipart()) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Send the logo as a file upload", fields: { logo: ["Send the logo as a file upload"] } });
    let buffer: Buffer | null = null;
    try {
      // fileSize: exactly 2 MB passes; one byte more throws FST_REQ_FILE_TOO_LARGE from toBuffer().
      for await (const part of req.parts({ limits: { fileSize: LOGO_MAX_BYTES, files: 1, fields: 0, parts: 1 } })) {
        if (part.type === "file" && part.fieldname === "logo" && buffer === null) {
          buffer = await part.toBuffer();
          if (part.file.truncated) throw tooBig();
        } else if (part.type === "file") await part.toBuffer(); // drain anything else
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "FST_REQ_FILE_TOO_LARGE") throw tooBig();
      if (code?.startsWith("FST_")) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Send one file in the logo field", fields: { logo: ["Send one file in the logo field"] } });
      throw err;
    }
    return this.business.setLogo(a as TenantAuth, buffer ? { buffer } : null);
  }

  @RequirePerm("settings.manage")
  @Delete("logo")
  @HttpCode(204)
  async removeLogo(@Auth() a: AuthContext) {
    await this.business.removeLogo(a as TenantAuth);
  }
}
