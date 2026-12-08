// The phone providers' "a call is ringing" webhooks (PLAN.md §5 Voice service: POST /twilio/incoming,
// POST /exotel/incoming). Ported from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/voice
// (incoming-call.controller.ts, exotel-incoming-call.controller.ts, and their guards): a bad signature is 403, a webhook
// without its call fields 400, anything else is answered with XML for the provider.
import { Controller, ForbiddenException, BadRequestException, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { MediaProvider } from "../telephony/media-streams";
import { BadWebhookError, IncomingCalls } from "./incoming-calls";
import { formParams } from "./signatures";

export const INCOMING_CALLS = Symbol("INCOMING_CALLS");

@Controller()
export class IncomingCallController {
  constructor(@Inject(INCOMING_CALLS) private readonly calls: IncomingCalls) {}

  @Post("twilio/incoming")
  @HttpCode(200)
  twilio(@Req() req: FastifyRequest & { rawBody?: Buffer }, @Res() reply: FastifyReply) {
    return this.handle("twilio", req, reply);
  }

  @Post("exotel/incoming")
  @HttpCode(200)
  exotel(@Req() req: FastifyRequest & { rawBody?: Buffer }, @Res() reply: FastifyReply) {
    return this.handle("exotel", req, reply);
  }

  private async handle(provider: MediaProvider, req: FastifyRequest & { rawBody?: Buffer }, reply: FastifyReply) {
    const params = formParams(req.body);
    if (!this.calls.verify(provider, { params, rawBody: req.rawBody, headers: req.headers })) throw new ForbiddenException(`Invalid ${provider === "twilio" ? "Twilio" : "Exotel"} signature.`);
    let xml: string;
    try {
      xml = await this.calls.answer(provider, params);
    } catch (err) {
      if (err instanceof BadWebhookError) throw new BadRequestException(err.message);
      throw err;
    }
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }
}
