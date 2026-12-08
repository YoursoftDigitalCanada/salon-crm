// POST /api/v1/internal/voice/tools: the voice service runs a call's tool here (PLAN.md review log #75). Internal
// network only (the public proxy answers 404 for /api/v1/internal/*, infra/Caddyfile.prod), and the request must carry
// the shared VOICE_INTERNAL_TOKEN; without it set, every request is refused.
import { Body, Controller, Headers, HttpCode, Inject, NotFoundException, Post, UnauthorizedException } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { VoiceToolsService } from "./voice-tools.service";

const runSchema = z
  .object({
    tenantId: z.string().uuid(),
    callId: z.string().uuid(),
    tool: z.string().regex(/^[a-z_]{1,64}$/),
    args: z.record(z.unknown()).default({}),
  })
  .strict();

@Public()
@Controller("internal/voice")
export class VoiceToolsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly tools: VoiceToolsService,
  ) {}

  @Post("tools")
  @HttpCode(200)
  run(@Headers("authorization") auth: string | undefined, @Body(new ZodPipe(runSchema)) body: z.infer<typeof runSchema>) {
    const expected = this.env.VOICE_INTERNAL_TOKEN;
    if (!expected) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    const given = Buffer.from(auth?.replace(/^Bearer /, "") ?? "");
    const want = Buffer.from(expected);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw new UnauthorizedException({ code: "UNAUTHORIZED", message: "Wrong internal token" });
    return this.tools.run(body.tenantId, body.callId, body.tool, body.args);
  }
}
