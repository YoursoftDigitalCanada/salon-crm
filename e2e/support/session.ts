// Signs a fresh owner in for browser tests: register through the API from the page's own request context, so the
// refresh cookie lands in the browser, then finish the setup wizard so the dashboard opens.
import { expect, type Page } from "@playwright/test";

// E2E_API_ORIGIN / E2E_WEB_ORIGIN: only for running one spec against servers on other ports (the defaults are the suite's).
export const API = `${process.env.E2E_API_ORIGIN ?? "http://localhost:4000"}/api/v1`;
export const WEB = process.env.E2E_WEB_ORIGIN ?? "http://localhost:4173";
export const PASSWORD = "correct horse battery";

let n = 0;
export const uniqueEmail = (tag: string) => `${tag}.${Date.now().toString(36)}.${process.pid}.${++n}@e2e.test`;
/** A distinct client IP per flow so per-IP rate limits never couple tests (the API trusts the proxy header). */
export const uniqueIp = () => `198.19.${(process.pid + n) % 250}.${++n % 250}`;

export interface Owner {
  email: string;
  token: string;
  tenantId: string;
}

const withoutNulls = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));

export async function registerOwner(page: Page, opts: { onboard?: boolean; businessName?: string; timezone?: string } = {}): Promise<Owner> {
  const email = uniqueEmail("owner");
  const headers = { origin: WEB, "x-forwarded-for": uniqueIp() };
  const r = await page.request.post(`${API}/auth/register`, { headers, data: { name: "Owner E2E", email, password: PASSWORD, businessName: opts.businessName ?? "E2E Salon", timezone: opts.timezone ?? "Asia/Kolkata" } });
  expect(r.status()).toBe(201);
  const body = await r.json();
  const token = body.accessToken as string;
  if (opts.onboard ?? true) {
    const auth = { ...headers, authorization: `Bearer ${token}` };
    const state = await (await page.request.get(`${API}/onboarding`, { headers: auth })).json();
    const steps = [
      { step: "business", data: withoutNulls(state.business) },
      { step: "hours", data: { days: state.hours } },
      { step: "services", data: { services: [] } },
      { step: "team", data: {} },
      { step: "branding", data: { brandColor: null } },
    ];
    for (const s of steps) {
      const res = await page.request.patch(`${API}/onboarding`, { headers: auth, data: s });
      expect(res.status(), `${s.step}: ${await res.text()}`).toBe(200);
    }
  }
  return { email, token, tenantId: body.tenant.id as string };
}
