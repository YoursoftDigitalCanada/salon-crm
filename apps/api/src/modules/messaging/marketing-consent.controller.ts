// The client's unsubscribe page and the salon's record of a client's marketing consent (CASL, review log #44).
import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import { Public } from "@salon/server-kit";
import type { FastifyRequest } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { MarketingConsentService } from "./marketing-consent.service";

/** The link at the foot of every marketing message: no sign-in, the token is the client's own. */
@Public()
@Controller("public/unsubscribe")
export class UnsubscribeController {
  constructor(private readonly consent: MarketingConsentService) {}

  @Get(":token")
  view(@Param("token") token: string) {
    return this.consent.view(token);
  }

  @Post(":token")
  @HttpCode(200)
  unsubscribe(@Param("token") token: string, @Req() req: FastifyRequest) {
    return this.consent.unsubscribe(token, req.ip);
  }
}

/** Client profile → Consent: every opt-in and opt-out, who made it, and when implied consent runs out. */
@Controller("clients")
export class MarketingConsentController {
  constructor(private readonly consent: MarketingConsentService) {}

  @RequirePerm("clients.view")
  @Get(":id/marketing-consents")
  history(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    const t = a as TenantAuth;
    return this.consent.history(t.tenantId, t.userId, id);
  }
}
