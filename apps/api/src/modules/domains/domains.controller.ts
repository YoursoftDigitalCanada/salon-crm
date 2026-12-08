import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { type CustomDomainInput, customDomainSchema, tlsAskSchema } from "@salon/shared";
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { devDnsKey } from "./dns";
import { DomainsService } from "./domains.service";

const t = (a: AuthContext) => a as TenantAuth;

/**
 * Settings → Online booking → "Your own domain" (PLAN.md §4 "Custom domains"). Managers see where the salon stands;
 * claiming, verifying and removing a domain is the owner's (`tenant.domains`).
 */
@Controller("domain")
export class DomainController {
  constructor(private readonly domains: DomainsService) {}

  @RequirePerm("settings.manage")
  @Get()
  view(@Auth() a: AuthContext) {
    return this.domains.view(t(a));
  }

  @RequirePerm("tenant.domains")
  @NoImpersonation()
  @Put()
  claim(@Auth() a: AuthContext, @Body(new ZodPipe(customDomainSchema)) body: CustomDomainInput) {
    return this.domains.claim(t(a), body.domain);
  }

  @RequirePerm("tenant.domains")
  @NoImpersonation()
  @Post("verify")
  @HttpCode(200)
  verify(@Auth() a: AuthContext) {
    return this.domains.verify(t(a));
  }

  @RequirePerm("tenant.domains")
  @NoImpersonation()
  @Delete()
  @HttpCode(204)
  async remove(@Auth() a: AuthContext) {
    await this.domains.remove(t(a));
  }
}

/**
 * Caddy's on-demand TLS check (infra/Caddyfile.prod `on_demand_tls { ask … }`): 200 lets it get a certificate for the
 * name, anything else refuses. Caddy calls it on the internal network; the public proxy answers 404 for /internal/.
 */
@Public()
@Controller("internal")
export class TlsAskController {
  constructor(private readonly domains: DomainsService) {}

  @Get("tls-allowed")
  async ask(@Query(new ZodPipe(tlsAskSchema)) q: { domain: string }, @Req() req: FastifyRequest) {
    if (!(await this.domains.tlsAllowed(q.domain, req.ip)))
      throw new NotFoundException({ code: "NOT_FOUND", message: "Not a salon's domain" });
    return { ok: true };
  }
}

const devRecordSchema = z.object({
  type: z.enum(["TXT", "CNAME", "A"]),
  name: z.string().min(1).max(300),
  value: z.string().min(1).max(500),
});

/** DNS_MODE=fake: the DNS records a test (or a developer) "adds at the provider". 404 in live mode and in production. */
@Public()
@Controller("dev/dns")
export class DevDnsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private guard() {
    if (this.env.NODE_ENV === "production" || this.env.DNS_MODE !== "fake") throw new NotFoundException();
  }

  @Post()
  @HttpCode(204)
  async add(@Body(new ZodPipe(devRecordSchema)) r: z.infer<typeof devRecordSchema>) {
    this.guard();
    const key = devDnsKey(r.type, r.name);
    await this.redis.sadd(key, r.value.trim());
    await this.redis.expire(key, 86_400);
  }

  @Delete()
  @HttpCode(204)
  async clear(@Body(new ZodPipe(devRecordSchema.omit({ value: true }))) r: { type: "TXT" | "CNAME" | "A"; name: string }) {
    this.guard();
    await this.redis.del(devDnsKey(r.type, r.name));
  }
}
