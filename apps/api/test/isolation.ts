import { call, type Harness } from "./support";

export interface Probe {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  url: string;
  body?: unknown;
}

/**
 * Salon isolation (SUPERVISOR §3): another salon's token gets 404 for every id that belongs to this salon, on every
 * route, exactly as if the id didn't exist. Returns the failures so the assertion message names the route.
 */
export async function expectIsolated(h: Harness, outsiderToken: string, probes: Probe[]): Promise<void> {
  const leaks: string[] = [];
  for (const p of probes) {
    const r = await call(h, p.method, p.url, { token: outsiderToken, body: p.body });
    if (r.status !== 404) leaks.push(`${p.method} ${p.url} → ${r.status}`);
  }
  expect(leaks).toEqual([]);
}
