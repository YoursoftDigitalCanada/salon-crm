// The phone providers' "a call is ringing" webhooks (PLAN.md §5 Voice service: POST /twilio/incoming,
// POST /exotel/incoming). Ported from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/voice
// (incoming-call.controller.ts, exotel-incoming-call.controller.ts, and their guards): a bad signature is 403, a webhook
// without its call fields 400, anything else is answered with XML for the provider.
import { Controller, ForbiddenException, BadRequestException, HttpCode, HttpException, HttpStatus, Inject, Post, Query, Req, Res } from "@nestjs/common";
import { rateLimitIp } from "@salon/server-kit";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type { MediaProvider } from "../telephony/media-streams";
import { BadWebhookError, IncomingCalls } from "./incoming-calls";
import { formParams } from "./signatures";

export const INCOMING_CALLS = Symbol("INCOMING_CALLS");

/**
 * Phase 17 review (finding 8): a flood cap on the "a call is ringing" webhooks, per address (IPv6 per /64) and
 * provider, before the signature work: 600 a minute (to be confirmed with real traffic; a provider's real webhooks come
 * from many addresses). Counted atomically in Redis (the key always gets its TTL). Redis down: refused, as the call
 * can't be set up without Redis anyway (stream tokens).
 */
export const INCOMING_FLOOD = { max: 600, windowS: 60 };
const HIT = `local n = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n`;
/**
 * IPv6 counts per /64, IPv4 and IPv4-mapped (every spelling: ::ffff:1.2.3.4, ::ffff:102:304, written out) as the IPv4
 * address: the same rateLimitIp as the API's rate limits (@salon/server-kit; QA finding 4).
 */
export function floodKey(provider: string, ip: string): string {
  return `voice-flood:${provider}:${rateLimitIp(ip).toLowerCase()}`;
}

@Controller()
export class IncomingCallController {
  constructor(
    @Inject(INCOMING_CALLS) private readonly calls: IncomingCalls,
    @Inject("VOICE_CLIENTS") private readonly clients: { redis: Redis },
  ) {}

  private async floodCap(provider: MediaProvider, ip: string): Promise<void> {
    const key = floodKey(provider, ip);
    const n = Number(await this.clients.redis.eval(HIT, 1, key, INCOMING_FLOOD.windowS));
    if (n > INCOMING_FLOOD.max) {
      const ttl = Math.max(1, await this.clients.redis.ttl(key));
      throw new HttpException({ code: "RATE_LIMITED", message: "Too many calls from this address", retryAfter: ttl }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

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
    if (!(await this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"], { tenantId: String(tenant ?? ""), callId: String(call ?? "") }))) throw new ForbiddenException("Invalid Twilio signature.");
    const xml = await this.calls.dialResult(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }

  /** Phase 13: a call the AI placed was answered (the `Url` it was started with), signed over this URL with its query. */
  @Post("twilio/outbound")
  @HttpCode(200)
  async outbound(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!(await this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"], { tenantId: String(tenant ?? ""), callId: String(call ?? "") }))) throw new ForbiddenException("Invalid Twilio signature.");
    const xml = await this.calls.outboundAnswer(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }

  /** Phase 13: Twilio's status callback for a call the AI placed. Always 204 once signed (nothing for Twilio to retry). */
  @Post("twilio/outbound-status")
  async outboundStatus(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!(await this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"], { tenantId: String(tenant ?? ""), callId: String(call ?? "") }))) throw new ForbiddenException("Invalid Twilio signature.");
    await this.calls.outboundStatus(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(204).send();
  }

  /** Phase 18A: the owner's test call was answered (the `Url` the API started it with), signed by the salon's account. */
  @Post("twilio/test-call")
  @HttpCode(200)
  async testCall(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!(await this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"], { tenantId: String(tenant ?? ""), callId: String(call ?? "") }))) throw new ForbiddenException("Invalid Twilio signature.");
    const xml = await this.calls.testCallAnswer(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send(xml);
  }

  /** Phase 18A: Twilio's status callback for the owner's test call. 204 once signed. */
  @Post("twilio/test-call-status")
  async testCallStatus(@Req() req: FastifyRequest, @Res() reply: FastifyReply, @Query("tenant") tenant: string, @Query("call") call: string) {
    const params = formParams(req.body);
    if (!(await this.calls.verifyTwilioAt(req.url, params, req.headers["x-twilio-signature"], { tenantId: String(tenant ?? ""), callId: String(call ?? "") }))) throw new ForbiddenException("Invalid Twilio signature.");
    await this.calls.testCallStatus(String(tenant ?? ""), String(call ?? ""), params);
    return reply.code(204).send();
  }

  private async handle(provider: MediaProvider, req: FastifyRequest & { rawBody?: Buffer }, reply: FastifyReply) {
    await this.floodCap(provider, req.ip);
    const params = formParams(req.body);
    if (!(await this.calls.verify(provider, { params, rawBody: req.rawBody, headers: req.headers }))) throw new ForbiddenException(`Invalid ${provider === "twilio" ? "Twilio" : "Exotel"} signature.`);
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
