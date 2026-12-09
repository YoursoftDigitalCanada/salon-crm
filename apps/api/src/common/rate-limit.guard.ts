// Phase 17 security pass (PLAN.md §2 "Rate limiting"; SECURITY.md "Rate limits"): one global guard for the route
// families that had no limit of their own: inbound webhooks, the public booking page reads, and the expensive report,
// export, import and test-call routes. Sign-in, sign-up, codes, booking, admin and the rest keep their own limits in
// their services (BruteForceService). Counted in Redis per address (IPv6 per /64, common/ip.ts) or per salon; over the
// limit is 429 RATE_LIMITED with Retry-After. Runs after AuthGuard, so a salon is known on signed-in routes. HEAD counts
// as the GET it mirrors (review finding 4). If Redis is down, the cheap reads (booking page, reports) are let through
// with a warning and a metric; everything else fails (review finding 7). The numbers are to be confirmed (SECURITY.md).
import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { AuthedRequest } from "./auth-context";
import { BruteForceService, type Limit } from "./brute-force.service";
import { routeOf } from "./impersonation";

export interface RouteLimit {
  /** Name of the counter (Redis key bf:rl-<name>:<id>). */
  name: string;
  methods: string[];
  /** Matched against the route template, e.g. /api/v1/reports/revenue. */
  path: RegExp;
  /**
   * ip: per address. tenant: per signed-in salon. webhook: per address, per route and per its salon/channel path
   * parameters, so one provider's traffic for one salon has its own bucket (a flood from one address for one salon
   * can't use up another's; nor can anyone use up the provider's own, which comes from other addresses).
   */
  by: "ip" | "tenant" | "webhook" | "webhook-route";
  limit: Limit;
  /** Only when this holds (e.g. a report asked for as a file). */
  when?: (req: FastifyRequest) => boolean;
  /** Redis down: let the request through (cheap reads only). */
  failOpen?: boolean;
}

const asFile = (req: FastifyRequest) => {
  const f = (req.query as { format?: unknown } | undefined)?.format;
  return f === "csv" || f === "xlsx";
};

/** Every limit that applies to a request is counted; the first one over refuses it. */
export const ROUTE_LIMITS: RouteLimit[] = [
  // Providers retry and burst (a WhatsApp campaign's receipts) and send many salons' traffic from few addresses, so this
  // is a flood cap per address, route and salon, not a tight limit. Every webhook checks its signature (SECURITY.md).
  { name: "webhook", methods: ["GET", "POST"], path: /^\/api\/v1\/(hooks|webhooks)\//, by: "webhook", limit: { max: 6000, windowS: 60 } },
  // And a ceiling per address and route whatever the salon/channel in the path (QA finding 3: rotating the path
  // parameter gave a fresh 6000 each time). Same counter family (bf:rl-webhook:<ip>|<route>). To be confirmed.
  { name: "webhook", methods: ["GET", "POST"], path: /^\/api\/v1\/(hooks|webhooks)\//, by: "webhook-route", limit: { max: 12_000, windowS: 60 } },
  // The booking page, its free times and its published reviews: cheap per call, but availability works out a whole day
  // per request. One counter for the three (a page view makes all three calls).
  { name: "public-read", methods: ["GET"], path: /^\/api\/v1\/public\/:slug(\/availability|\/reviews)?$/, by: "ip", limit: { max: 600, windowS: 60 }, failOpen: true },
  // Reports run on their own pool with a 30 s statement timeout; a salon gets plenty for its dashboards, not a flood.
  { name: "reports", methods: ["GET"], path: /^\/api\/v1\/reports\//, by: "tenant", limit: { max: 600, windowS: 60 }, failOpen: true },
  { name: "report-file", methods: ["GET"], path: /^\/api\/v1\/reports\//, by: "tenant", limit: { max: 60, windowS: 600 }, when: asFile, failOpen: true },
  { name: "client-export", methods: ["POST"], path: /^\/api\/v1\/clients\/export$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  { name: "inventory-export", methods: ["GET"], path: /^\/api\/v1\/inventory\/export$/, by: "tenant", limit: { max: 30, windowS: 600 } },
  { name: "import", methods: ["POST"], path: /^\/api\/v1\/(clients|inventory)\/import(\/preview)?$/, by: "tenant", limit: { max: 30, windowS: 600 } },
  // A browser test call is a real (paid) AI voice session. (The whole-salon export's 3 a day is counted by
  // TenantDataService.startExport after the owner's proof is accepted, so wrong proofs don't use it up.)
  { name: "test-call", methods: ["POST"], path: /^\/api\/v1\/agents\/:id\/test-call$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  // Phase 18E: a test WhatsApp message through the salon's Twilio account goes to a number typed in (and costs).
  { name: "wa-twilio-test", methods: ["POST"], path: /^\/api\/v1\/whatsapp\/twilio\/test$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  // Phase 18 review: saving a salon's own provider keys checks them against the provider (a user name and password on any
  // public SMTP server, Twilio's or Meta's keys) and says which part was refused, so each is a credential check: a
  // salon gets plenty for setting up, not a password-guessing service. Each route its own counter.
  { name: "email-sender", methods: ["PUT"], path: /^\/api\/v1\/channels\/email$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  { name: "email-sender-test", methods: ["POST"], path: /^\/api\/v1\/channels\/email\/test$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  { name: "voice-account", methods: ["PUT"], path: /^\/api\/v1\/channels\/voice$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  { name: "wa-twilio-connect", methods: ["PUT"], path: /^\/api\/v1\/whatsapp\/twilio$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  { name: "wa-own-app", methods: ["POST"], path: /^\/api\/v1\/whatsapp\/own-app$/, by: "tenant", limit: { max: 10, windowS: 3600 } },
  // Phase 18D: knowledge sources. Each upload is read in a worker thread; each website import fetches up to 20 pages of
  // someone else's server: plenty for a salon setting up, not a crawler for hire.
  { name: "kb-upload", methods: ["POST"], path: /^\/api\/v1\/kb\/uploads$/, by: "tenant", limit: { max: 60, windowS: 3600 } },
  { name: "kb-website", methods: ["PUT", "POST"], path: /^\/api\/v1\/kb\/website(\/refresh)?$/, by: "tenant", limit: { max: 20, windowS: 3600 } },
];

/** The counter id of a limit for this request (null: nothing to count it by). */
function counterId(l: RouteLimit, req: AuthedRequest & FastifyRequest, route: string): string | null {
  if (l.by === "tenant") return req.auth?.tenantId ?? null;
  if (l.by === "ip") return req.ip;
  if (l.by === "webhook-route") return [req.ip, route].join("|");
  const params = Object.values((req.params as Record<string, unknown> | undefined) ?? {}).map((v) => String(v).slice(0, 64));
  return [req.ip, route, ...params].join("|");
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly bf: BruteForceService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest & FastifyRequest>();
    const route = routeOf(req);
    // Fastify answers HEAD with the GET handler: it costs the same, so it counts the same.
    const method = req.method === "HEAD" ? "GET" : req.method;
    const items: Parameters<BruteForceService["consumeAll"]>[0] = [];
    for (const l of ROUTE_LIMITS) {
      if (!l.methods.includes(method) || !l.path.test(route) || (l.when && !l.when(req))) continue;
      const id = counterId(l, req, route);
      if (!id) continue; // a signed-in route without a salon is refused by its own checks
      items.push({ scope: `rl-${l.name}`, id, limit: l.limit, opts: { failOpen: l.failOpen } });
    }
    // All or none: a request one limit refuses isn't counted on the others.
    if (items.length) await this.bf.consumeAll(items);
    return true;
  }
}
