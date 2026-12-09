// Fetching an owner's website for the knowledge base (Phase 18D), safely: the address is the owner's to type, so the
// server must never be made to reach its own network (SSRF; SECURITY.md §5). Every request, the first and each
// redirect, is checked the same way:
// - http or https only, no user name or password in the address, the standard port of the scheme only (80, 443);
// - the host name is looked up and EVERY address it has must be a public one (not private, loopback, link-local and the
//   cloud metadata address 169.254.169.254, carrier-grade NAT, multicast, reserved, documentation ranges, nor their IPv6
//   equivalents, and an IPv4 address written inside IPv6 is judged as that IPv4 address); the connection is then made
//   to the address that was checked (the lookup is handed to the socket), so a second lookup can't answer differently
//   (DNS rebinding); a literal IP address in the URL is checked the same way;
// - at most MAX_REDIRECTS redirects, each one checked as above (and, past the first page, kept on the same site by the
//   caller); at most MAX_BYTES of body, unpacked (a gzip bomb stops at the limit); at most REQUEST_TIMEOUT_MS per request;
// - only text/html and text/plain are read (others are refused before the body is read);
// - a plain User-Agent naming the bot (USER_AGENT), which is also the name robots.txt rules are matched against.
// Node's http/https are used rather than fetch so the socket's address can be pinned; no proxy variable is read.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";

export const BOT_NAME = "SalonKnowledgeBot";
export const USER_AGENT = `${BOT_NAME}/1.0`;
export const MAX_REDIRECTS = 5;
export const MAX_BYTES = 2 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;
export const READABLE_TYPES = ["text/html", "text/plain"] as const;

/** Why a fetch was refused or failed, in words an owner can act on. */
export class WebFetchError extends Error {
  constructor(
    readonly code:
      | "BAD_URL"
      | "BLOCKED"
      | "DNS"
      | "TIMEOUT"
      | "TOO_BIG"
      | "TOO_MANY_REDIRECTS"
      | "TYPE"
      | "HTTP"
      | "NETWORK",
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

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

export type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

/** What a fetch may reach. The defaults are the only ones the API uses; tests pass their own (a local test server). */
export interface WebPolicy {
  lookup: LookupFn;
  addressAllowed: (ip: string) => boolean;
  portAllowed: (port: number, protocol: string) => boolean;
  timeoutMs: number;
  maxBytes: number;
}

export const systemLookup: LookupFn = (hostname) =>
  new Promise((resolve, reject) =>
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) =>
      err ? reject(err) : resolve(addresses),
    ),
  );

export const DEFAULT_POLICY: WebPolicy = {
  lookup: systemLookup,
  addressAllowed: isPublicAddress,
  portAllowed: (port, protocol) => (protocol === "https:" ? port === 443 : port === 80),
  timeoutMs: REQUEST_TIMEOUT_MS,
  maxBytes: MAX_BYTES,
};

/** An address the owner typed, as a URL we may fetch (https assumed when no scheme is given); throws BAD_URL otherwise. */
export function parseSiteUrl(input: string): URL {
  const raw = input.trim();
  if (!raw || raw.length > 2000)
    throw new WebFetchError(
      "BAD_URL",
      "Enter your website's address, like https://www.example.com",
    );
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https" && !/^[a-z0-9.-]+:\d+/i.test(raw))
    throw new WebFetchError(
      "BAD_URL",
      "Only http:// and https:// website addresses can be imported",
    );
  let u: URL;
  try {
    u = new URL(scheme === "http" || scheme === "https" ? raw : `https://${raw}`);
  } catch {
    throw new WebFetchError(
      "BAD_URL",
      "Enter your website's address, like https://www.example.com",
    );
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new WebFetchError(
      "BAD_URL",
      "Only http:// and https:// website addresses can be imported",
    );
  if (u.username || u.password)
    throw new WebFetchError("BAD_URL", "Enter the address without a user name or password");
  if (!u.hostname)
    throw new WebFetchError(
      "BAD_URL",
      "Enter your website's address, like https://www.example.com",
    );
  u.hash = "";
  return u;
}

const portOf = (u: URL) => Number(u.port || (u.protocol === "https:" ? 443 : 80));

/** The address to connect to for this URL: every address of the host must be allowed, else BLOCKED. */
async function resolveAllowed(u: URL, policy: WebPolicy): Promise<LookupAddress> {
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new WebFetchError("BAD_URL", "Only http:// and https:// addresses can be fetched");
  if (u.username || u.password)
    throw new WebFetchError("BAD_URL", "Addresses with a user name or password can't be fetched");
  if (!policy.portAllowed(portOf(u), u.protocol))
    throw new WebFetchError(
      "BLOCKED",
      "Only websites on the standard ports (80 for http, 443 for https) can be imported",
    );
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addresses: LookupAddress[];
  if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
  else {
    try {
      addresses = await policy.lookup(host);
    } catch {
      throw new WebFetchError(
        "DNS",
        `The address ${u.hostname} couldn't be found: check the spelling`,
      );
    }
  }
  if (!addresses.length)
    throw new WebFetchError(
      "DNS",
      `The address ${u.hostname} couldn't be found: check the spelling`,
    );
  if (addresses.some((a) => !policy.addressAllowed(a.address)))
    throw new WebFetchError(
      "BLOCKED",
      `${u.hostname} is not a public website address, so it can't be imported`,
    );
  return addresses[0]!;
}

export interface FetchedPage {
  /** Where the page really is, after redirects. */
  url: URL;
  status: number;
  contentType: string;
  body: string;
}

function charsetOf(contentType: string): string {
  const m = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType);
  return m ? m[1]!.toLowerCase() : "utf-8";
}

function decode(buf: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType)).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

interface RawAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer | null;
}

/** One request to a checked address. `wantBody(status, type)` says whether to read the body (else it is dropped). */
function requestOnce(
  u: URL,
  pinned: LookupAddress,
  policy: WebPolicy,
  deadline: number,
  accept: string,
  wantBody: (status: number, type: string) => boolean,
): Promise<RawAnswer> {
  return new Promise((ok, fail) => {
    const left = Math.min(policy.timeoutMs, deadline - Date.now());
    if (left <= 0) return fail(new WebFetchError("TIMEOUT", "The website took too long to answer"));
    // The whole request (connecting, waiting, and reading however slowly the body comes) ends by `left`.
    let settled = false;
    const resolve = (a: RawAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      ok(a);
    };
    const reject = (e: WebFetchError) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      req.destroy();
      fail(e);
    };
    const hard = setTimeout(
      () => reject(new WebFetchError("TIMEOUT", "The website took too long to answer")),
      left,
    );
    const mod = u.protocol === "https:" ? https : http;
    // The socket connects to the address checked above, whatever another lookup would say now.
    const lookup = (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) =>
      opts?.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family);
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: portOf(u),
        path: `${u.pathname}${u.search}`,
        method: "GET",
        lookup: lookup as never,
        agent: false,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: accept,
          "Accept-Encoding": "gzip, deflate, br",
          "Accept-Language": "*",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const type = String(res.headers["content-type"] ?? "").toLowerCase();
        if (!wantBody(status, type)) {
          res.destroy();
          return resolve({ status, headers: res.headers, body: null });
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > policy.maxBytes) {
          res.destroy();
          return reject(new WebFetchError("TOO_BIG", "A page of the website is too big to import"));
        }
        const enc = String(res.headers["content-encoding"] ?? "")
          .toLowerCase()
          .trim();
        let stream: Readable = res;
        if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(createGunzip());
        else if (enc === "deflate") stream = res.pipe(createInflate());
        else if (enc === "br") stream = res.pipe(createBrotliDecompress());
        const parts: Buffer[] = [];
        let size = 0;
        stream.on("data", (c: Buffer) => {
          size += c.length;
          if (size > policy.maxBytes) {
            res.destroy();
            stream.destroy();
            reject(new WebFetchError("TOO_BIG", "A page of the website is too big to import"));
            return;
          }
          parts.push(c);
        });
        stream.on("end", () =>
          resolve({ status, headers: res.headers, body: Buffer.concat(parts) }),
        );
        stream.on("error", () =>
          reject(new WebFetchError("NETWORK", "The website's answer couldn't be read")),
        );
        res.on("error", () =>
          reject(new WebFetchError("NETWORK", "The website's answer couldn't be read")),
        );
      },
    );
    req.on("error", (err) =>
      reject(
        err instanceof WebFetchError
          ? err
          : new WebFetchError("NETWORK", "The website couldn't be reached"),
      ),
    );
    req.end();
  });
}

export interface FetchOptions {
  policy?: WebPolicy;
  /** No request starts after this time (Date.now() ms); each request also ends by it. */
  deadline?: number;
  /** Content types read (others are TYPE); default text/html and text/plain. */
  types?: readonly string[];
  /** May a redirect go to this URL? (Checked after the scheme and address checks.) Default: yes. */
  followTo?: (next: URL) => boolean;
}

/**
 * GETs a page, following redirects, every hop checked (see the top of this file). Answers 2xx pages of an allowed
 * type; throws WebFetchError otherwise (HTTP for any other status, with it).
 */
export async function safeFetch(start: URL, opts: FetchOptions = {}): Promise<FetchedPage> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  const deadline = opts.deadline ?? Date.now() + policy.timeoutMs;
  const types = opts.types ?? READABLE_TYPES;
  let u = new URL(start.href);
  for (let hop = 0; ; hop++) {
    u.hash = "";
    const pinned = await resolveAllowed(u, policy);
    const r = await requestOnce(
      u,
      pinned,
      policy,
      deadline,
      types.join(", "),
      (status, type) =>
        status >= 200 && status < 300 && types.some((t) => type.split(";")[0]!.trim() === t),
    );
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      if (hop >= MAX_REDIRECTS)
        throw new WebFetchError("TOO_MANY_REDIRECTS", "The website redirects too many times");
      let next: URL;
      try {
        next = new URL(String(r.headers.location), u);
      } catch {
        throw new WebFetchError("BAD_URL", "The website redirects to an address that isn't valid");
      }
      if (next.protocol !== "http:" && next.protocol !== "https:")
        throw new WebFetchError(
          "BLOCKED",
          "The website redirects to an address that isn't a website",
        );
      if (opts.followTo && !opts.followTo(next))
        throw new WebFetchError("BLOCKED", "The page redirects to another website");
      u = next;
      continue;
    }
    if (r.status < 200 || r.status >= 300)
      throw new WebFetchError("HTTP", `The website answered ${r.status}`, r.status);
    const contentType = String(r.headers["content-type"] ?? "").toLowerCase();
    if (!r.body)
      throw new WebFetchError(
        "TYPE",
        "This address isn't a web page (only HTML and plain text pages can be imported)",
      );
    return { url: u, status: r.status, contentType, body: decode(r.body, contentType) };
  }
}
