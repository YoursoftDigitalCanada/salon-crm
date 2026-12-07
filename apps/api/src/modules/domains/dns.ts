// DNS look-ups for salons' own domains (PLAN.md §4 "Custom domains"). live = the system's resolver, a short timeout and
// one retry; fake = records set through POST /dev/dns (DNS_MODE=fake, development and tests only), kept in Redis.
import { Resolver } from "node:dns/promises";
import type { Redis } from "ioredis";

export type RecordType = "TXT" | "CNAME" | "A";
export interface DnsLookup {
  /** The values at `name`; [] when there are none or the name doesn't exist. Throws DnsUnavailable when DNS can't answer. */
  lookup(type: RecordType, name: string): Promise<string[]>;
}

export class DnsUnavailable extends Error {}

/** "No such record" answers: an empty list, not a failure. */
const NONE = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN", "ENONAME"]);

export class LiveDns implements DnsLookup {
  private readonly r = new Resolver({ timeout: 4000, tries: 2 });

  async lookup(type: RecordType, name: string): Promise<string[]> {
    try {
      if (type === "TXT") return (await this.r.resolveTxt(name)).map((chunks) => chunks.join(""));
      if (type === "CNAME") return (await this.r.resolveCname(name)).map((h) => h.toLowerCase().replace(/\.$/, ""));
      return await this.r.resolve4(name);
    } catch (err) {
      if (NONE.has((err as NodeJS.ErrnoException).code ?? "")) return [];
      throw new DnsUnavailable(String((err as Error).message));
    }
  }
}

export const devDnsKey = (type: RecordType, name: string) => `devdns:${type}:${name.toLowerCase().replace(/\.$/, "")}`;

export class FakeDns implements DnsLookup {
  constructor(private readonly redis: Redis) {}

  async lookup(type: RecordType, name: string): Promise<string[]> {
    return (await this.redis.smembers(devDnsKey(type, name))).sort();
  }
}
