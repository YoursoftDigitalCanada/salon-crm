// Which addresses a server on the internet may have (SSRF; SECURITY.md §5). One list for everything the API connects to
// at an address someone else typed: the owner's website for the knowledge base (knowledge/web-fetch.ts) and a salon's
// own SMTP server (mail/sender.ts). An IPv4 address written inside IPv6 (mapped, NAT64) is judged as that IPv4 address;
// the other IPv4-carrying prefixes (IPv4-compatible, 6to4, Teredo) are refused outright.
import { BlockList, isIP } from "node:net";

// Addresses a server on the internet never has. IPv4 from the IANA special-purpose registry; IPv6 likewise, with the
// IPv4-carrying prefixes (mapped, NAT64, 6to4, Teredo) handled before (their IPv4 part is what is checked, or refused).
const BLOCKED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["::", 96], // IPv4-compatible (deprecated)
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments (Teredo 2001::/32 included)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const)
  BLOCKED.addSubnet(net, bits, "ipv6");

/** The IPv4 address inside an IPv4-mapped (::ffff:a.b.c.d, ::ffff:xxxx:xxxx) or NAT64 (64:ff9b::) IPv6 address. */
function embeddedV4(ip: string): string | null {
  const m =
    /^(?:0{0,4}:){0,5}(?:::)?ffff:(?:0{1,4}:)?(.+)$/i.exec(ip) ??
    /^64:ff9b::(?:0{0,4}:)?(.+)$/i.exec(ip);
  if (!m) return null;
  const tail = m[1]!;
  if (isIP(tail) === 4) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!hex) return null;
  const a = parseInt(hex[1]!, 16);
  const b = parseInt(hex[2]!, 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

/** Is this an address a public website can have? (Anything not an IP address is not.) */
export function isPublicAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const v = isIP(ip);
  if (v === 4) return !BLOCKED.check(ip, "ipv4");
  if (v !== 6) return false;
  // Normalised by the URL parser's rules so every spelling of an address is judged once.
  const norm = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const v4 = embeddedV4(norm);
  if (v4) return !BLOCKED.check(v4, "ipv4");
  if (/^64:ff9b:/i.test(norm)) return false; // NAT64 forms we couldn't read: refused
  if (BLOCKED.check(norm, "ipv6")) return false;
  // Only global unicast (2000::/3) is a website's address.
  const first = parseInt(norm.split(":")[0] || "0", 16);
  return first >= 0x2000 && first <= 0x3fff;
}
