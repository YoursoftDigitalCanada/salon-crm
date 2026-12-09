// Phase 18D: the website import's safety and reading, without a database. A local HTTP server plays the owner's
// site (and the attacker's); a test policy maps made-up names to addresses so no real DNS is asked, except where the
// test is about the system resolver itself (localhost). SSRF: private, loopback, link-local, metadata and IPv6
// addresses refused at every hop, before any byte is sent; names resolving to them refused; non-http schemes refused;
// size, time, type and redirect caps; robots.txt; same-site links only; the page's text without its furniture.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { htmlToText } from "../src/modules/knowledge/html-text";
import { parseRobots } from "../src/modules/knowledge/robots";
import {
  DEFAULT_POLICY,
  isPublicAddress,
  MAX_BYTES,
  parseSiteUrl,
  safeFetch,
  USER_AGENT,
  WebFetchError,
  type WebPolicy,
} from "../src/modules/knowledge/web-fetch";
import { importWebsite } from "../src/modules/knowledge/website-import";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let server: http.Server;
let port = 0;
let routes: Record<string, Handler> = {};
let hits: { path: string; ua: string | undefined; host: string | undefined }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push({ path: req.url ?? "", ua: req.headers["user-agent"], host: req.headers.host });
    const h = routes[(req.url ?? "").split("?")[0]!];
    if (h) return h(req, res);
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  routes = {};
  hits = [];
});

const html = (body: string, title = "Page") =>
  `<!doctype html><html><head><title>${title}</title><style>.x{color:red}</style><script>var secret = "SCRIPT TEXT";</script></head><body>${body}</body></html>`;
const page =
  (body: string, title?: string): Handler =>
  (_req, res) =>
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html(body, title));
const redirect =
  (to: string): Handler =>
  (_req, res) =>
    res.writeHead(302, { location: to }).end();

/** Names the tests resolve themselves: salon.test is the local server; the others are what an attacker would use. */
const NAMES: Record<string, string[]> = {
  "salon.test": ["127.0.0.1"],
  "evil.test": ["127.0.0.1"],
  "metadata.test": ["169.254.169.254"],
  "inner.test": ["192.168.1.10"],
  "mixed.test": ["93.184.216.34", "10.0.0.7"],
  "v6.test": ["::1"],
  "mapped.test": ["::ffff:127.0.0.1"],
};
const lookups: string[] = [];
const fakeLookup: WebPolicy["lookup"] = async (name) => {
  lookups.push(name);
  const a = NAMES[name];
  if (!a) throw new Error("ENOTFOUND");
  return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};
/** The real rules, any port (the test server isn't on 80), and made-up names. */
const strict: WebPolicy = {
  ...DEFAULT_POLICY,
  lookup: fakeLookup,
  portAllowed: () => true,
  timeoutMs: 2000,
};
/** The same, but the local test server (127.0.0.1, and only it) counts as a public website. */
const local: WebPolicy = {
  ...strict,
  lookup: async (n) => (n === "salon.test" ? [{ address: "127.0.0.1", family: 4 }] : fakeLookup(n)),
  addressAllowed: (ip) => ip === "127.0.0.1" || isPublicAddress(ip),
};

const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof WebFetchError ? e.code : `other: ${String(e)}`;
  }
  return "no error";
};
const site = (path = "/") => `http://salon.test:${port}${path}`;

describe("which addresses are public", () => {
  it("refuses private, loopback, link-local, metadata, multicast and reserved addresses, IPv4 and IPv6", () => {
    for (const ip of [
      "127.0.0.1",
      "127.1.2.3",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.169.254",
      "169.254.0.1",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "239.255.255.250",
      "255.255.255.255",
      "192.0.2.1",
      "198.18.0.1",
    ])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    for (const ip of [
      "::1",
      "::",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "2002:7f00:1::1",
      "2001:db8::1",
      "2001::1",
      "::127.0.0.1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
    ])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    for (const ip of ["not-an-ip", "", "localhost"]) expect(isPublicAddress(ip)).toBe(false);
  });

  it("allows ordinary public addresses", () => {
    for (const ip of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "2606:4700:4700::1111",
      "2a00:1450:4001:80b::200e",
      "::ffff:8.8.8.8",
    ])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
  });
});

describe("parseSiteUrl", () => {
  it("takes http and https addresses, assuming https without a scheme", () => {
    expect(parseSiteUrl("www.example.com").href).toBe("https://www.example.com/");
    expect(parseSiteUrl("  http://example.com/about#team ").href).toBe("http://example.com/about");
    expect(parseSiteUrl("example.com:8443/x").href).toBe("https://example.com:8443/x");
  });

  it("refuses other schemes and credentials", async () => {
    for (const u of [
      "ftp://example.com/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "gopher://example.com/",
      "data:text/html,hi",
      "ws://example.com",
      "http://user:pass@example.com/",
      "",
    ]) {
      expect([u, await fails(Promise.resolve().then(() => parseSiteUrl(u)))]).toEqual([
        u,
        "BAD_URL",
      ]);
    }
  });
});

describe("safeFetch: SSRF", () => {
  it("refuses a private or loopback IP in the address before sending anything", async () => {
    routes["/"] = page("<p>secret admin panel</p>");
    for (const u of [
      `http://127.0.0.1:${port}/`,
      `http://[::1]:${port}/`,
      `http://0x7f000001:${port}/`,
      `http://2130706433:${port}/`,
      `http://169.254.169.254/latest/meta-data/`,
      `http://10.0.0.1/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
    ]) {
      expect([u, await fails(safeFetch(new URL(u), { policy: strict }))]).toEqual([u, "BLOCKED"]);
    }
    expect(hits).toEqual([]);
  });

  it("refuses localhost through the system resolver, and a name that resolves to 127.0.0.1 or a private address", async () => {
    routes["/"] = page("<p>secret admin panel</p>");
    expect(
      await fails(
        safeFetch(new URL(`http://localhost:${port}/`), {
          policy: { ...strict, lookup: DEFAULT_POLICY.lookup },
        }),
      ),
    ).toBe("BLOCKED");
    for (const name of ["evil.test", "metadata.test", "inner.test", "v6.test", "mapped.test"])
      expect([
        name,
        await fails(safeFetch(new URL(`http://${name}:${port}/`), { policy: strict })),
      ]).toEqual([name, "BLOCKED"]);
    // One public address is not enough: every address the name has must be public.
    expect(await fails(safeFetch(new URL(`http://mixed.test:${port}/`), { policy: strict }))).toBe(
      "BLOCKED",
    );
    expect(hits).toEqual([]);
  });

  it("checks every redirect: to a private IP, the metadata address, IPv6 loopback, a name resolving inside, or another scheme", async () => {
    routes["/to-meta"] = redirect("http://169.254.169.254/latest/meta-data/");
    routes["/to-private"] = redirect("http://10.0.0.1/admin");
    routes["/to-v6"] = redirect(`http://[::1]:${port}/`);
    routes["/to-inner"] = redirect(`http://inner.test:${port}/`);
    routes["/to-file"] = redirect("file:///etc/passwd");
    routes["/to-ftp"] = redirect("ftp://example.com/");
    for (const p of ["/to-meta", "/to-private", "/to-v6", "/to-inner", "/to-file", "/to-ftp"])
      expect([p, await fails(safeFetch(new URL(site(p)), { policy: local }))]).toEqual([
        p,
        "BLOCKED",
      ]);
    // Only the redirecting pages themselves were asked for.
    expect(hits.map((x) => x.path).sort()).toEqual([
      "/to-file",
      "/to-ftp",
      "/to-inner",
      "/to-meta",
      "/to-private",
      "/to-v6",
    ]);
  });

  it("refuses a port other than the scheme's own with the real rules", async () => {
    expect(
      await fails(
        safeFetch(new URL("http://example.com:8080/"), {
          policy: {
            ...DEFAULT_POLICY,
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        }),
      ),
    ).toBe("BLOCKED");
    expect(
      await fails(
        safeFetch(new URL("https://example.com:22/"), {
          policy: {
            ...DEFAULT_POLICY,
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        }),
      ),
    ).toBe("BLOCKED");
  });
});

describe("safeFetch: caps", () => {
  it("reads an allowed page, with the bot's User-Agent", async () => {
    routes["/"] = page("<p>Hello from the salon</p>");
    const r = await safeFetch(new URL(site("/")), { policy: local });
    expect(r.status).toBe(200);
    expect(r.body).toContain("Hello from the salon");
    expect(hits[0]).toMatchObject({ path: "/", ua: USER_AGENT });
    expect(USER_AGENT).toBe("SalonKnowledgeBot/1.0");
  });

  it("stops at the size limit, also for a gzip bomb", async () => {
    routes["/big"] = (_q, res) =>
      res.writeHead(200, { "content-type": "text/html" }).end("x".repeat(MAX_BYTES + 10));
    routes["/bomb"] = (_q, res) =>
      res
        .writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" })
        .end(gzipSync(Buffer.alloc(MAX_BYTES * 4, 32)));
    routes["/lying"] = (_q, res) => {
      res.writeHead(200, { "content-type": "text/html", "content-length": String(MAX_BYTES * 10) });
      res.write("<p>");
    };
    expect(await fails(safeFetch(new URL(site("/big")), { policy: local }))).toBe("TOO_BIG");
    expect(await fails(safeFetch(new URL(site("/bomb")), { policy: local }))).toBe("TOO_BIG");
    expect(await fails(safeFetch(new URL(site("/lying")), { policy: local }))).toBe("TOO_BIG");
  });

  it("gives up on a server that never answers, or drips its answer, at the time limit", async () => {
    routes["/hang"] = () => undefined;
    routes["/drip"] = (_q, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write("<p>.")), 50);
    };
    const quick = { ...local, timeoutMs: 400 };
    const t0 = Date.now();
    expect(await fails(safeFetch(new URL(site("/hang")), { policy: quick }))).toBe("TIMEOUT");
    expect(await fails(safeFetch(new URL(site("/drip")), { policy: quick }))).toBe("TIMEOUT");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("reads only HTML and plain text, follows at most 5 redirects, and reports other answers", async () => {
    routes["/img"] = (_q, res) =>
      res.writeHead(200, { "content-type": "image/png" }).end(Buffer.alloc(100));
    routes["/json"] = (_q, res) =>
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    routes["/loop"] = redirect("/loop");
    routes["/err"] = (_q, res) => res.writeHead(500, { "content-type": "text/html" }).end("oops");
    expect(await fails(safeFetch(new URL(site("/img")), { policy: local }))).toBe("TYPE");
    expect(await fails(safeFetch(new URL(site("/json")), { policy: local }))).toBe("TYPE");
    expect(await fails(safeFetch(new URL(site("/loop")), { policy: local }))).toBe(
      "TOO_MANY_REDIRECTS",
    );
    expect(hits.filter((x) => x.path === "/loop")).toHaveLength(6);
    expect(await fails(safeFetch(new URL(site("/err")), { policy: local }))).toBe("HTTP");
    expect(await fails(safeFetch(new URL("http://nowhere.test/"), { policy: local }))).toBe("DNS");
  });
});

describe("robots.txt", () => {
  it("applies our bot's group, else *, longest match wins, Allow on a tie, * and $", () => {
    const r = parseRobots(
      "User-agent: *\nDisallow: /\n\nUser-agent: SalonKnowledgeBot\nDisallow: /private\nAllow: /private/menu\nDisallow: /*.php$\n",
      "SalonKnowledgeBot",
    );
    expect(r.allows("/")).toBe(true);
    expect(r.allows("/private/x")).toBe(false);
    expect(r.allows("/private/menu")).toBe(true);
    expect(r.allows("/page.php")).toBe(false);
    expect(r.allows("/page.php?x=1")).toBe(true);
    const star = parseRobots(
      "User-agent: OtherBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\nDisallow:\n",
      "SalonKnowledgeBot",
    );
    expect(star.allows("/admin/x")).toBe(false);
    expect(star.allows("/about")).toBe(true);
    expect(parseRobots("User-agent: *\nDisallow: /\n", "SalonKnowledgeBot").allows("/about")).toBe(
      false,
    );
    expect(parseRobots("", "SalonKnowledgeBot").allows("/x")).toBe(true);
  });
});

describe("htmlToText", () => {
  it("keeps the page's words and links, leaves out scripts, styles, navigation, header, footer and hidden parts", () => {
    const p = htmlToText(
      html(
        `<header><a href="/home">Home</a> Menu</header><nav><a href="/about">About</a></nav><main><h1>Welcome &amp; hello</h1><p>We cut&nbsp;hair<br>since 1998.</p><div hidden>HIDDEN</div><div aria-hidden="true">ARIA</div><img src="x.png" alt="Our team"><a href="/prices">Prices</a><form><input value="FORMVAL">Search</form></main><footer>FOOTER</footer><script>alert("x<div>")</script>`,
        "Glow &amp; Co",
      ),
    );
    expect(p.title).toBe("Glow & Co");
    expect(p.text).toContain("Welcome & hello");
    expect(p.text).toContain("We cut hair\nsince 1998.");
    expect(p.text).toContain("Our team");
    for (const x of [
      "SCRIPT TEXT",
      "color:red",
      "HIDDEN",
      "ARIA",
      "FOOTER",
      "Menu",
      "alert",
      "FORMVAL",
      "Search",
    ])
      expect([x, p.text.includes(x)]).toEqual([x, false]);
    expect(p.links).toEqual(["/home", "/about", "/prices"]);
  });

  it("reads a page made to be slow (unclosed tags and quotes) quickly", () => {
    const t0 = Date.now();
    htmlToText(`<p>${"<a x='".repeat(100_000)}${"<b".repeat(100_000)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("importWebsite", () => {
  const layout = () => {
    routes["/robots.txt"] = (_q, res) =>
      res
        .writeHead(200, { "content-type": "text/plain" })
        .end("User-agent: *\nDisallow: /private\n");
    routes["/"] = page(
      `<nav><a href="/about">About</a><a href="/prices">Prices</a><a href="/private/staff">Staff only</a><a href="https://other.example/">Partner</a><a href="http://evil.test:${port}/steal">Evil</a><a href="/menu.pdf">PDF</a><a href="mailto:hi@salon.test">Mail</a><a href="/level1">More</a></nav><main><p>Welcome to Glow Studio, the friendliest salon in town.</p></main>`,
      "Glow Studio",
    );
    routes["/about"] = page(
      "<main><p>About us: family run since 1998, three stylists, free parking behind the salon.</p></main>",
      "About",
    );
    routes["/prices"] = page(
      "<main><p>Prices: haircut 40 dollars, colour from 90 dollars, blow-dry 30 dollars.</p></main>",
      "Prices",
    );
    routes["/private/staff"] = page("<p>Staff rota and door codes 1234, never to be imported.</p>");
    routes["/level1"] = page(
      `<p>Level one page with enough words to count as a page.</p><a href="/level2">deeper</a>`,
      "Level 1",
    );
    routes["/level2"] = page(
      `<p>Level two page with enough words to count as a page.</p><a href="/level3">deeper</a>`,
      "Level 2",
    );
    routes["/level3"] = page(
      "<p>Level three page that is too deep to be imported at all.</p>",
      "Level 3",
    );
  };

  it("imports the page and the same site's pages it links to (two levels), respecting robots.txt, ignoring other sites and files", async () => {
    layout();
    lookups.length = 0;
    const r = await importWebsite(new URL(site("/")), { policy: local });
    expect(r.pages.map((p) => new URL(p.url).pathname).sort()).toEqual([
      "/",
      "/about",
      "/level1",
      "/level2",
      "/prices",
    ]);
    expect(r.pages.find((p) => p.url.endsWith("/about"))).toMatchObject({
      title: "About",
      text: expect.stringContaining("free parking behind the salon"),
    });
    expect(r.disallowed).toBe(1);
    expect(r.limited).toBeNull();
    const asked = hits.map((x) => x.path);
    expect(asked).toContain("/robots.txt");
    for (const p of ["/private/staff", "/level3", "/menu.pdf", "/steal"])
      expect([p, asked.includes(p)]).toEqual([p, false]);
    // Other sites are never even looked up.
    expect(lookups.filter((n) => n !== "salon.test")).toEqual([]);
    expect(hits.every((x) => x.ua === USER_AGENT)).toBe(true);
    expect(r.pages.map((p) => p.text).join(" ")).not.toContain("door codes");
  });

  it("stops at the page limit and the time limit", async () => {
    layout();
    const few = await importWebsite(new URL(site("/")), { policy: local, maxPages: 2 });
    expect(few.pages).toHaveLength(2);
    expect(few.limited).toBe("pages");
    // A page that hangs is given up after the per-request limit; the others are still imported.
    routes["/about"] = () => undefined;
    const t0 = Date.now();
    const slow = await importWebsite(new URL(site("/")), { policy: { ...local, timeoutMs: 300 } });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(slow.pages.map((p) => new URL(p.url).pathname)).toContain("/prices");
    expect(slow.pages.map((p) => new URL(p.url).pathname)).not.toContain("/about");
    // The whole import's time: once it is over, no further page is fetched.
    let clock = 0;
    const late = await importWebsite(new URL(site("/")), {
      policy: local,
      now: () => Date.now() + (++clock > 2 ? 10 * 60_000 : 0),
    });
    expect(late.limited).toBe("time");
    expect(late.pages.map((p) => new URL(p.url).pathname)).toEqual(["/"]);
  });

  it("refuses a site whose robots.txt disallows us, and a first page that is blocked or empty", async () => {
    routes["/robots.txt"] = (_q, res) =>
      res
        .writeHead(200, { "content-type": "text/plain" })
        .end("User-agent: SalonKnowledgeBot\nDisallow: /\n");
    routes["/"] = page("<p>Welcome to the salon with plenty of words here.</p>");
    await expect(importWebsite(new URL(site("/")), { policy: local })).rejects.toThrow(
      /robots.txt doesn't allow/,
    );
    expect(hits.map((x) => x.path)).toEqual(["/robots.txt"]);
    routes["/robots.txt"] = (_q, res) => res.writeHead(404).end();
    routes["/"] = page("<script>only script</script>");
    await expect(importWebsite(new URL(site("/")), { policy: local })).rejects.toThrow(
      /No text found/,
    );
    expect(
      await fails(importWebsite(new URL(`http://metadata.test:${port}/`), { policy: local })),
    ).toBe("BLOCKED");
  });

  it("follows the first page's redirect to the site's own address, then stays on that site", async () => {
    routes["/robots.txt"] = (_q, res) => res.writeHead(404).end();
    routes["/"] = redirect(`http://salon.test:${port}/home`);
    routes["/home"] = page(
      `<p>Home page of the salon, with more than enough words to be kept.</p><a href="/about">About</a>`,
    );
    routes["/about"] = redirect("http://169.254.169.254/");
    const r = await importWebsite(new URL(site("/")), { policy: local });
    expect(r.siteUrl).toBe(site("/home"));
    expect(r.pages.map((p) => new URL(p.url).pathname)).toEqual(["/home"]);
  });
});
