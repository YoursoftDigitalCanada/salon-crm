// Phase 10 CASL consent (PLAN.md §2I "unsubscribe links", review log #44): a client opens the unsubscribe link from a
// marketing message on the booking site, without signing in, and unsubscribes with one press; the salon sees it on the
// client's Marketing tab, with where each change came from. A forged link finds nothing.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { registerOwner, WEB } from "../support/session";

const BOOKING = "http://localhost:4174";
test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** The link the API puts in a marketing message (MarketingConsentService.unsubscribeUrl), with the E2E key. */
function unsubscribeLink(tenantId: string, clientId: string) {
  const body = `${tenantId}${clientId}`.replace(/-/g, "");
  const key = createHmac("sha256", Buffer.alloc(32, 11).toString("base64")).update("unsubscribe-link").digest();
  return `${BOOKING}/unsubscribe/${body}.${createHmac("sha256", key).update(body).digest("base64url").slice(0, 22)}`;
}

test("a client unsubscribes from the link in one press, and the salon sees it on their Marketing tab", async ({ page }) => {
  const owner = await registerOwner(page, { businessName: "Glow Unsub" });
  const client = await post(page, owner.token, "/clients", { firstName: "Maya", lastName: "Patel", email: "maya.unsub@e2e.test", optInMarketing: true, optInEmail: true });
  const link = unsubscribeLink(owner.tenantId, client.id);

  // The client, in a fresh browser: no sign-in.
  const visitor = await page.context().browser()!.newContext({ locale: "en-GB" });
  const v = await visitor.newPage();
  await v.goto(link);
  await expect(v.getByTestId("unsubscribe-ask")).toContainText("Stop offers and news from Glow Unsub?");
  await expect(v.getByTestId("unsubscribe-ask")).toContainText("Messages about your bookings");
  await v.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(v.getByTestId("unsubscribe-done")).toContainText("You're unsubscribed");
  // Opened again later: still unsubscribed, nothing to press.
  await v.reload();
  await expect(v.getByTestId("unsubscribe-done")).toBeVisible();
  await expect(v.getByRole("button", { name: "Unsubscribe" })).toHaveCount(0);

  // A forged link (another client id, the same signature): nothing found.
  await v.goto(link.replace(client.id.replace(/-/g, "").slice(0, 8), "00000000"));
  await expect(v.getByTestId("unsubscribe-missing")).toContainText("We couldn't find this link");
  await visitor.close();

  // The salon's side.
  await page.goto(`${WEB}/contacts/${client.id}`);
  await expect(page.getByText("No marketing")).toBeVisible();
  await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Marketing" }).click();
  await expect(page.getByTestId("marketing-status")).toContainText("Unsubscribed");
  const changes = page.getByTestId("marketing-change");
  await expect(changes.filter({ hasText: "Unsubscribe link" })).toHaveCount(2);
  await expect(changes.filter({ hasText: "Stopped offers and news" })).toContainText("Unsubscribe link");
  await expect(changes.filter({ hasText: "Agreed to offers and news" })).toContainText("Set by the salon");
  await expect(changes.filter({ hasText: "Agreed to offers and news" })).toContainText("Owner E2E");
});
