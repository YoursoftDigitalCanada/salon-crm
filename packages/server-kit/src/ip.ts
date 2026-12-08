import { isIPv6 } from "node:net";

// Moved here from apps/api/src/common/ip.ts (QA finding 4) so the API's rate limits and voice's flood cap key an address
// the same way.

/**
 * The address a rate limit counts (Phase 17 security pass; PROGRESS.md Phase 5 known issue): an IPv6 client usually
 * holds a whole /64 and can rotate through it, so IPv6 addresses count per /64 network; IPv4-mapped IPv6
 * (::ffff:1.2.3.4, also written ::ffff:102:304) counts as its IPv4 address; anything else (IPv4, a phone, an email) is unchanged.
 */
export function rateLimitIp(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const g = ipv6Groups(ip);
  // IPv4-mapped (::ffff:0:0/96), in either spelling: ::ffff:1.2.3.4 or ::ffff:102:304 (review finding 15).
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join(".");
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(":")}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address (with "::" filled in and an embedded IPv4 tail as two groups). */
function ipv6Groups(ip: string): number[] {
  let s = ip.split("%")[0]!;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail !== undefined ? [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.map((x) => parseInt(x || "0", 16));
}

/** A rate-limit id that may join several parts with "|" (e.g. "email|ip"): each IPv6 part becomes its /64. */
export function rateLimitId(id: string): string {
  return id
    .split("|")
    .map((p) => rateLimitIp(p))
    .join("|");
}
