// Phase 11 workflow messages by WhatsApp (PLAN.md §2I nudges; review log #65): the owner builds a workflow that sends
// "We miss you" on WhatsApp after a visit. The salon's template for it is approved, with the salon's name in its footer
// and an Unsubscribe link button. A client who opted in finishes a visit: the run log says it went by WhatsApp, and the
// message's link opens the client's unsubscribe page, which names the salon with its address and phone (CASL).
// CHANNELS_MODE=fake plays Meta.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { at, BOOK, call, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a WhatsApp workflow step sends the approved template; its Unsubscribe link names the salon", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Nudge Salon");
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const [t] = await sql<{ id: string }>("SELECT id FROM tenants WHERE slug = $1", [s.slug]);
  await sql("UPDATE branches SET address = '12 King St W', city = 'Toronto', phone = '+14165550142' WHERE tenant_id = $1", [t!.id]);

  // The template shows its Unsubscribe button; sent to Meta and approved.
  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  const row = page.getByTestId("wa-template-reactivation");
  await row.getByRole("button", { name: "Edit We miss you" }).click();
  const tdialog = page.getByRole("dialog");
  await expect(tdialog.getByRole("group", { name: "Reply buttons" })).toContainText("Unsubscribe");
  await tdialog.getByRole("button", { name: "Send to Meta" }).click();
  await expect(row).toContainText("In review");
  expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId: acct.account.wabaId, name: "reactivation_v1", language: "en", event: "APPROVED" } })).status()).toBe(200);
  await expect(row).toContainText("Approved");

  // The workflow: after a visit, "We miss you" on WhatsApp.
  await page.goto(`${WEB}/workflows`);
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("WhatsApp nudge");
  await dialog.getByRole("button", { name: "Remove step 1" }).click();
  await dialog.getByRole("button", { name: "WhatsApp message" }).click();
  await dialog.getByLabel("WhatsApp message", { exact: true }).selectOption("reactivation");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("switch", { name: "Turn on WhatsApp nudge" }).click();
  await expect(page.getByRole("switch", { name: "Turn off WhatsApp nudge" })).toHaveAttribute("aria-checked", "true");

  const client = await call(page, s.token, "/clients", { firstName: "Leena", lastName: "Shah", phone: `+91${phone()}`, optInWhatsapp: true, optInMarketing: true });
  const appt = await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.asha, startsAt: at("10:00"), clientId: client.id });
  await call(page, s.token, `/appointments/${appt.id}/complete`, {});

  await page.getByRole("button", { name: "Actions for WhatsApp nudge" }).click();
  await page.getByRole("menuitem", { name: "Run log" }).click();
  const run = page.getByRole("dialog").getByTestId("wf-run");
  await expect(run).toContainText("Leena Shah");
  await expect(run).toContainText("WhatsApp: We miss you: sent by WhatsApp");

  // What Meta got: the template, its link button filled with the client's unsubscribe token.
  const mobile = (await sql<{ phone_e164: string }>("SELECT phone_e164 FROM clients WHERE id = $1", [client.id]))[0]!.phone_e164;
  let token = "";
  await expect
    .poll(async () => {
      const calls = (await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${acct.account.phoneNumberId}`)).json()) as { data: { body: { to?: string; template?: { name: string; components: { type: string; sub_type?: string; parameters: { text?: string }[] }[] } } }[] };
      const m = calls.data.find((c) => c.body.to === mobile.slice(1) && c.body.template?.name === "reactivation_v1");
      token = m?.body.template?.components.find((x) => x.sub_type === "url")?.parameters[0]?.text ?? "";
      return token;
    })
    .not.toBe("");

  // The client opens it: who sent it, how to reach them, and one press to stop.
  const visitor = await page.context().browser()!.newContext({ locale: "en-GB" });
  const v = await visitor.newPage();
  await v.goto(`${BOOK}/unsubscribe/${token}`);
  await expect(v.getByTestId("unsubscribe-salon")).toHaveText("WhatsApp Nudge Salon · 12 King St W, Toronto · +14165550142");
  await v.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(v.getByTestId("unsubscribe-done")).toContainText("You're unsubscribed");
  await visitor.close();
});
