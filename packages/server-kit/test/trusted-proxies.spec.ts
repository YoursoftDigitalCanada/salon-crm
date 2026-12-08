// Phase 17 QA (Dev A; findings 2 and 4): only proxies on loopback or private ranges (or TRUSTED_PROXIES) may set
// X-Forwarded-For, and rate limits key an address the same way in api and voice (rateLimitIp).
import Fastify from "fastify";
import { baseEnvSchema, DEFAULT_TRUSTED_PROXIES, fastifyOptionsFor, loadEnv, rateLimitIp } from "../src";

const good = { DATABASE_URL: "postgresql://localhost:5432/x", REDIS_URL: "redis://localhost:6379" };

async function seen(trustedProxies: string[] | undefined, remoteAddress: string, xff: string): Promise<string> {
  const { trustProxy } = fastifyOptionsFor({ trustedProxies });
  const app = Fastify({ trustProxy });
  app.get("/", async (req) => req.ip);
  try {
    return (await app.inject({ method: "GET", url: "/", remoteAddress, headers: { "x-forwarded-for": xff } })).body;
  } finally {
    await app.close();
  }
}

describe("trusted proxies", () => {
  it("TRUSTED_PROXIES: empty is the private-range default; addresses and CIDRs are accepted; anything else is refused", () => {
    expect(loadEnv(baseEnvSchema, good).TRUSTED_PROXIES).toEqual([]);
    expect(fastifyOptionsFor({ trustedProxies: [] }).trustProxy).toEqual(DEFAULT_TRUSTED_PROXIES);
    expect(loadEnv(baseEnvSchema, { ...good, TRUSTED_PROXIES: " 10.1.0.0/16, fd00::/8 ,203.0.113.7" }).TRUSTED_PROXIES).toEqual(["10.1.0.0/16", "fd00::/8", "203.0.113.7"]);
    for (const bad of ["true", "*", "10.0.0.0/33", "fd00::/129", "example.com", "10.0.0.0/8/1"]) expect(() => loadEnv(baseEnvSchema, { ...good, TRUSTED_PROXIES: bad })).toThrow(/TRUSTED_PROXIES/);
  });

  it("a public client's X-Forwarded-For is ignored; a private-range proxy's is used; TRUSTED_PROXIES replaces the list", async () => {
    expect(await seen(undefined, "203.0.113.9", "198.51.100.1")).toBe("203.0.113.9");
    for (const proxy of ["127.0.0.1", "::1", "10.2.3.4", "172.20.0.5", "192.168.1.1", "fd12::1", "::ffff:172.18.0.2"]) expect([proxy, await seen(undefined, proxy, "198.51.100.1")]).toEqual([proxy, "198.51.100.1"]);
    expect(await seen(undefined, "172.32.0.1", "198.51.100.1")).toBe("172.32.0.1"); // just outside 172.16/12
    expect(await seen(["203.0.113.0/24"], "203.0.113.9", "198.51.100.1")).toBe("198.51.100.1");
    expect(await seen(["203.0.113.0/24"], "10.0.0.1", "198.51.100.1")).toBe("10.0.0.1");
  });

  it("rateLimitIp: IPv4-mapped in every spelling is the IPv4 address; IPv6 is its /64", () => {
    for (const ip of ["::ffff:203.0.113.9", "::FFFF:203.0.113.9", "::ffff:cb00:7109", "0:0:0:0:0:ffff:cb00:7109", "0:0:0:0:0:FFFF:203.0.113.9"]) expect([ip, rateLimitIp(ip)]).toEqual([ip, "203.0.113.9"]);
    expect(rateLimitIp("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("203.0.113.9")).toBe("203.0.113.9");
  });
});
