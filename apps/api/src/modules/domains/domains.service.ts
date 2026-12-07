// A salon's own addresses (PLAN.md §0 "Booking URL", §4 "Custom domains", Phase 7): its subdomain `{slug}.<booking host>`
// and a domain of its own. The owner claims a domain, adds a TXT record that proves they control it and a CNAME (or A
// record) that sends visitors here, and verifies. Only verified domains (and real salons' subdomains) get a certificate:
// Caddy asks GET /internal/tls-allowed before it requests one, so nobody can make us ask for certificates for any name.
import { createHmac } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  PG,
  pgErrorCode,
  type PrismaClient,
  releaseUnverifiedDomain,
  tenantByHost,
  tenantBySlug,
  withTenant,
} from "@salon/db";
import { DOMAIN_TXT_LABEL, DOMAIN_TXT_PREFIX, isReservedSlug, normalizeDomain } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { BruteForceService } from "../../common/brute-force.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { type DnsLookup, DnsUnavailable, FakeDns, LiveDns } from "./dns";

const ours = (message: string) =>
  new BadRequestException({
    code: "VALIDATION_ERROR",
    message,
    fields: { domain: [message] },
  });

/** "app.yourcrm.com" → "yourcrm.com": the part a salon must never claim. */
const baseOf = (host: string) => host.split(".").slice(-2).join(".");

export interface DnsRecord {
  type: "TXT" | "CNAME" | "A";
  name: string;
  value: string;
}

@Injectable()
export class DomainsService {
  private readonly log = new Logger("Domains");
  private readonly dns: DnsLookup;
  private readonly booking: URL;
  private readonly target: string;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) redis: Redis,
    private readonly audit: AuditService,
    private readonly bf: BruteForceService,
  ) {
    this.dns = env.DNS_MODE === "live" ? new LiveDns() : new FakeDns(redis);
    this.booking = new URL(env.BOOKING_URL);
    this.target = (env.CUSTOM_DOMAIN_TARGET ?? this.booking.hostname).toLowerCase();
  }

  /** The TXT value that proves this salon owns this domain: an HMAC, so nothing is stored and it can't be moved. */
  tokenFor(tenantId: string, domain: string): string {
    return createHmac("sha256", this.env.REFRESH_TOKEN_PEPPER)
      .update(`domain:${tenantId}:${domain}`)
      .digest("base64url")
      .slice(0, 32);
  }

  /** Our own hosts (and everything under their base domain) are never a salon's. */
  private isOurs(domain: string): boolean {
    const hosts = [this.env.BOOKING_URL, this.env.WEB_URL, this.env.API_PUBLIC_URL].map((u) =>
      new URL(u).hostname.toLowerCase(),
    );
    return hosts.some((h) => {
      const base = h.includes(".") ? baseOf(h) : h;
      return domain === base || domain.endsWith(`.${base}`) || domain === h;
    });
  }

  /**
   * The salon's subdomain on the booking site: https://glow-studio.yourcrm.com. None while the booking site runs on
   * localhost or an IP address (development), where the booking site doesn't read salons from the host name.
   */
  private subdomain(slug: string): string | null {
    const host = this.booking.hostname.toLowerCase();
    if (isReservedSlug(slug) || !host.includes(".") || host.endsWith(".localhost") || /^[\d.]+$/.test(host) || host.startsWith("["))
      return null;
    const port = this.booking.port ? `:${this.booking.port}` : "";
    return `${this.booking.protocol}//${slug}.${this.booking.hostname}${port}`;
  }

  /** The records the salon adds at its DNS provider. */
  records(tenantId: string, domain: string): DnsRecord[] {
    const apex = domain.split(".").length === 2;
    const route: DnsRecord =
      apex && this.env.CUSTOM_DOMAIN_IPV4
        ? { type: "A", name: domain, value: this.env.CUSTOM_DOMAIN_IPV4 }
        : { type: "CNAME", name: domain, value: this.target };
    return [
      route,
      {
        type: "TXT",
        name: `${DOMAIN_TXT_LABEL}.${domain}`,
        value: `${DOMAIN_TXT_PREFIX}${this.tokenFor(tenantId, domain)}`,
      },
    ];
  }

  private async row(tenantId: string) {
    return withTenant(this.prisma, tenantId, (tx) =>
      tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { slug: true, customDomain: true, domainVerifiedAt: true },
      }),
    );
  }

  private present(tenantId: string, t: { slug: string; customDomain: string | null; domainVerifiedAt: Date | null }) {
    const domain = t.customDomain;
    return {
      subdomain: this.subdomain(t.slug),
      domain,
      verified: Boolean(domain && t.domainVerifiedAt),
      verifiedAt: t.domainVerifiedAt?.toISOString() ?? null,
      url: domain && t.domainVerifiedAt ? `https://${domain}` : null,
      records: domain ? this.records(tenantId, domain) : [],
    };
  }

  /** GET /domain */
  async view(a: TenantAuth) {
    return this.present(a.tenantId, await this.row(a.tenantId));
  }

  /**
   * PUT /domain: claim a domain (not yet verified). Claiming the same domain again changes nothing; a new one replaces
   * the old (which stops working). Another salon's verified domain is 409; its unverified claim is let go (it gives no
   * rights: whoever proves DNS ownership keeps the domain).
   */
  async claim(a: TenantAuth, domain: string) {
    if (this.isOurs(domain)) throw ours("That address belongs to this service: use your own domain");
    try {
      const t = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          const before = await tx.tenant.findUniqueOrThrow({
            where: { id: a.tenantId },
            select: { slug: true, customDomain: true, domainVerifiedAt: true },
          });
          if (before.customDomain === domain) return before;
          await releaseUnverifiedDomain(tx, domain, a.tenantId);
          const after = await tx.tenant.update({
            where: { id: a.tenantId },
            data: { customDomain: domain, domainVerifiedAt: null },
            select: { slug: true, customDomain: true, domainVerifiedAt: true },
          });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "domain.claim",
            entity: "tenant",
            entityId: a.tenantId,
            ip: a.ip,
            diff: { customDomain: { from: before.customDomain, to: domain } },
          });
          return after;
        },
        { userId: a.userId },
      );
      return this.present(a.tenantId, t);
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation)
        throw new ConflictException({
          code: "DOMAIN_TAKEN",
          message: "Another salon already uses this domain",
          fields: { domain: ["Another salon already uses this domain"] },
        });
      throw err;
    }
  }

  /**
   * POST /domain/verify: look for the TXT record now. Verified: certificates may be issued and the booking page answers
   * there. Also says whether the CNAME / A record already sends visitors here (`routing`), which can lag behind.
   */
  async verify(a: TenantAuth) {
    await this.bf.consume("domain-verify", a.tenantId, { max: 20, windowS: 600 });
    const t = await this.row(a.tenantId);
    const domain = t.customDomain;
    if (!domain)
      throw new NotFoundException({ code: "NO_DOMAIN", message: "Add your domain first" });
    let txt: string[];
    let routes: string[];
    try {
      const [cname, a4] = await Promise.all([
        this.dns.lookup("CNAME", domain),
        this.env.CUSTOM_DOMAIN_IPV4 ? this.dns.lookup("A", domain) : Promise.resolve([]),
      ]);
      txt = await this.dns.lookup("TXT", `${DOMAIN_TXT_LABEL}.${domain}`);
      routes = [...cname, ...a4];
    } catch (err) {
      if (!(err instanceof DnsUnavailable)) throw err;
      this.log.warn(`DNS look-up failed for ${domain}: ${err.message}`);
      throw new ServiceUnavailableException({
        code: "DNS_UNAVAILABLE",
        message: "We couldn't reach DNS just now. Try again in a minute.",
      });
    }
    const routing =
      routes.includes(this.target) || (this.env.CUSTOM_DOMAIN_IPV4 ? routes.includes(this.env.CUSTOM_DOMAIN_IPV4) : false)
        ? ("ok" as const)
        : ("pending" as const);
    if (t.domainVerifiedAt) return { ...this.present(a.tenantId, t), routing };
    const want = `${DOMAIN_TXT_PREFIX}${this.tokenFor(a.tenantId, domain)}`;
    if (!txt.some((v) => v.trim() === want))
      throw new ConflictException({
        code: "DOMAIN_NOT_VERIFIED",
        message: txt.length
          ? "The TXT record is there but has a different value. Copy it again from this page."
          : "We couldn't find the TXT record yet. DNS changes can take up to an hour to show.",
        details: { reason: txt.length ? "mismatch" : "missing" },
      });
    const after = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // Only the domain that was checked: a change in between makes this a no-op.
        const n = await tx.tenant.updateMany({
          where: { id: a.tenantId, customDomain: domain, domainVerifiedAt: null },
          data: { domainVerifiedAt: new Date() },
        });
        if (n.count)
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "domain.verify",
            entity: "tenant",
            entityId: a.tenantId,
            ip: a.ip,
            diff: { customDomain: domain },
          });
        return tx.tenant.findUniqueOrThrow({
          where: { id: a.tenantId },
          select: { slug: true, customDomain: true, domainVerifiedAt: true },
        });
      },
      { userId: a.userId },
    );
    return { ...this.present(a.tenantId, after), routing };
  }

  /** DELETE /domain: the booking page stops answering there (the subdomain and /b/{slug} keep working). */
  async remove(a: TenantAuth) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const before = await tx.tenant.findUniqueOrThrow({
          where: { id: a.tenantId },
          select: { customDomain: true },
        });
        if (!before.customDomain) return;
        await tx.tenant.update({
          where: { id: a.tenantId },
          data: { customDomain: null, domainVerifiedAt: null },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "domain.remove",
          entity: "tenant",
          entityId: a.tenantId,
          ip: a.ip,
          diff: { customDomain: { from: before.customDomain, to: null } },
        });
      },
      { userId: a.userId },
    );
  }

  /**
   * GET /internal/tls-allowed?domain=: may Caddy get a certificate for this name? Yes for a real salon's subdomain of the
   * booking host and for verified custom domains; no for anything else (including our own hosts, which have their own
   * certificates in the Caddyfile).
   */
  async tlsAllowed(raw: string, ip: string): Promise<boolean> {
    await this.bf.consume("tls-ask", ip, { max: 600, windowS: 60 });
    const domain = normalizeDomain(raw) ?? (raw.toLowerCase().endsWith(`.${this.booking.hostname}`) ? raw.toLowerCase() : null);
    if (!domain) return false;
    const base = this.booking.hostname.toLowerCase();
    if (domain.endsWith(`.${base}`)) {
      const sub = domain.slice(0, -base.length - 1);
      if (sub.includes(".") || isReservedSlug(sub)) return false;
      return Boolean(await tenantBySlug(this.prisma, sub));
    }
    if (this.isOurs(domain)) return false;
    return Boolean(await tenantByHost(this.prisma, domain));
  }
}
