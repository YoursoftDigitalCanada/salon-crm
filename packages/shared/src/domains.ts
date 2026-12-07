import { z } from "zod";

/**
 * Where a salon is booked (PLAN.md §0 "Booking URL", §4 "Custom domains", Phase 7): `<booking site>/b/{slug}`, its own
 * subdomain `{slug}.<booking host>`, and a domain of its own (book.glowstudio.ca) once it proves it owns it with a DNS
 * TXT record.
 */

/** Names that are (or may become) our own hosts, so no salon gets them as a slug or subdomain. */
export const RESERVED_SLUGS = [
  "www", "app", "api", "book", "booking", "admin", "dashboard", "mail", "email", "smtp", "status", "help", "support",
  "docs", "blog", "static", "assets", "cdn", "files", "media", "voice", "ws", "auth", "login", "id", "account",
  "billing", "pay", "payments", "webhooks", "internal", "dev", "staging", "test", "demo", "ns1", "ns2", "unsubscribe",
] as const;
export const isReservedSlug = (slug: string) => (RESERVED_SLUGS as readonly string[]).includes(slug.toLowerCase());

/** The TXT record that proves a salon owns a domain: `_salon-verify.<domain>` = `salon-verify=<token>`. */
export const DOMAIN_TXT_LABEL = "_salon-verify";
export const DOMAIN_TXT_PREFIX = "salon-verify=";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * "https://Book.GlowStudio.ca/path" → "book.glowstudio.ca"; names in other scripts become their xn-- form. null when it
 * isn't a public host name: an IP address, a single word, localhost, a bad label, too long.
 */
export function normalizeDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  let host: string;
  try {
    host = new URL(`http://${s}`).hostname;
  } catch {
    return null;
  }
  if (host.length > 253 || /^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1]!;
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return null;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  return host;
}

/** PUT /domain: the domain a salon wants its booking page on. */
export const customDomainSchema = z.object({
  domain: z
    .string()
    .max(300, "At most 253 characters")
    .transform((v, ctx) => {
      const d = normalizeDomain(v);
      if (!d) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Enter a domain like book.yoursalon.com" });
        return z.NEVER;
      }
      return d;
    }),
});
export type CustomDomainInput = z.infer<typeof customDomainSchema>;

/** GET /internal/tls-allowed?domain= (Caddy's on-demand TLS check). */
export const tlsAskSchema = z.object({ domain: z.string().min(1).max(300) });
