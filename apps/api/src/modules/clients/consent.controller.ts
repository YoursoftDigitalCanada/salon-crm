import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Res } from "@nestjs/common";
import { type ConsentFormCreate, consentFormCreateSchema, type ConsentFormUpdate, consentFormUpdateSchema, type ConsentSign, consentSignSchema } from "@salon/shared";
import { Public, ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ConsentService } from "./consent.service";

const id = new ParseUUIDPipe();

@Controller()
export class ConsentController {
  constructor(private readonly consent: ConsentService) {}

  /** Anyone who may edit clients (to pick a form to sign); ?active=true lists only forms that can be signed. */
  @RequirePerm("clients.edit")
  @Get("consent-forms")
  list(@Auth() a: AuthContext, @Query("active") active?: string) {
    return this.consent.listForms(a as TenantAuth, active === "true");
  }

  @RequirePerm("clients.edit")
  @Get("consent-forms/:id")
  get(@Auth() a: AuthContext, @Param("id", id) fid: string) {
    return this.consent.getForm(a as TenantAuth, fid);
  }

  @RequirePerm("settings.manage")
  @Post("consent-forms")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(consentFormCreateSchema)) d: ConsentFormCreate) {
    return this.consent.createForm(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @Patch("consent-forms/:id")
  update(@Auth() a: AuthContext, @Param("id", id) fid: string, @Body(new ZodPipe(consentFormUpdateSchema)) d: ConsentFormUpdate) {
    return this.consent.updateForm(a as TenantAuth, fid, d);
  }

  @RequirePerm("settings.manage")
  @Delete("consent-forms/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) fid: string) {
    await this.consent.removeForm(a as TenantAuth, fid);
  }

  @Get("clients/:id/consents")
  signatures(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.consent.signatures(a as TenantAuth, cid);
  }

  /** { formId, signature: "data:image/png;base64,…" } drawn on the screen. */
  @RequirePerm("clients.edit")
  @Post("clients/:id/consents")
  sign(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(consentSignSchema)) d: ConsentSign) {
    return this.consent.sign(a as TenantAuth, cid, d);
  }

  /** The signature image from a signed link (an <img> can't send a token). */
  @Public()
  @Get("consent-signatures/:id")
  async open(@Param("id", id) sid: string, @Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    const body = await this.consent.open(sid, q);
    if (!body) throw new NotFoundException({ code: "NOT_FOUND", message: "No such signature" });
    return reply
      .header("content-type", "image/png")
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-site")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("referrer-policy", "no-referrer")
      .header("cache-control", "private, max-age=3600")
      .send(body);
  }
}
