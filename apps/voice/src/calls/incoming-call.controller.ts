// The phone providers' "a call is ringing" webhooks (PLAN.md §5 Voice service: POST /twilio/incoming,
// POST /exotel/incoming). Ported from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/voice
// (incoming-call.controller.ts, exotel-incoming-call.controller.ts, and their guards): a bad signature is 403, a webhook
// without its call fields 400, anything else is answered with XML for the provider.
import { Controller, ForbiddenException, BadRequestException, HttpCode, Inject, Post, Query, Req, Res } from "@nestjs/common";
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

  /** Phase 13: ringing the salon's phone ended (Twilio's <Dial> action), signed by Twilio over this URL with its query. */
  @Post("twilio/dial-result")
  @HttpCode(200)
  async dialResult(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"])) throw new ForbiddenException("Invalid Twilio signature.");
    const xml = await this.calls.dialResult(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }

  /** Phase 13: a call the AI placed was answered (the `Url` it was started with), signed over this URL with its query. */
  @Post("twilio/outbound")
  @HttpCode(200)
  async outbound(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"])) throw new ForbiddenException("Invalid Twilio signature.");
    const xml = await this.calls.outboundAnswer(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }

  /** Phase 13: Twilio's status callback for a call the AI placed. Always 204 once signed (nothing for Twilio to retry). */
  @Post("twilio/outbound-status")
  async outboundStatus(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"])) throw new ForbiddenException("Invalid Twilio signature.");
    await this.calls.outboundStatus(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(204).send();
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
