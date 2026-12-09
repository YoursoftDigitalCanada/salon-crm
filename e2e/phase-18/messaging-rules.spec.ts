// Phase 18F: Settings → Messaging rules. The owner turns automated client messages off: the dashboard and the Inbox say
// so, and a booking's confirmations are held and logged with the reason. SMS hours that overlap and a negative limit
// are refused in the form; valid hours, limits and a day's channels are saved; turned back on, the banner goes.
// CHANNELS_MODE=fake (the API's test mode) stands in for the providers; texts go to the platform's capture.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("the main switch, SMS hours and limits, channels by day", async ({ page }) => {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };

  // Settings → Messaging rules: everything on, nothing held.
  await page.goto(`${WEB}/settings/messaging`);
  const form = page.getByTestId("messaging-rules");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("rules-sender")).toContainText("platform's sender");
  const main = form.getByTestId("rules-automated");
  await expect(main).toBeChecked();

  // Off, saved: the dashboard and the Inbox say so.
  await main.uncheck();
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByText("Saved.")).toBeVisible();
  await page.goto(`${WEB}/`);
  await expect(page.getByTestId("automation-off-banner")).toContainText("Automated messages to clients are turned off");
  await page.goto(`${WEB}/inbox`);
  await expect(page.getByTestId("automation-off-banner")).toBeVisible();

  // A booking now: its confirmation is logged, not sent, with why.
  const service = await page.request.post(`${API}/services`, { headers, data: { name: "Cut", durationMin: 30, price: "40" } });
  expect(service.status()).toBe(201);
  const staff = await page.request.post(`${API}/staff`, { headers, data: { name: "Asha" } });
  await page.request.put(`${API}/staff/${(await staff.json()).id}/services`, { headers, data: { services: [{ serviceId: (await service.json()).id }] } });
  const client = await page.request.post(`${API}/clients`, { headers, data: { firstName: "Maya", phone: "+14165550177", email: "maya.rules@e2e.test" } });
  expect(client.status()).toBe(201);
  const day = new Date(Date.now() + 3 * 86_400_000);
  while (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);
  const booked = await page.request.post(`${API}/appointments`, {
    headers,
    data: { serviceIds: [(await service.json()).id], staffId: (await staff.json()).id, startsAt: `${day.toISOString().slice(0, 10)}T15:00:00.000Z`, clientId: (await client.json()).id },
  });
  expect(booked.status(), await booked.text()).toBe(201);
  await expect
    .poll(async () => ((await (await page.request.get(`${API}/messaging/log`, { headers })).json()).data as { status: string; error: string | null }[]).map((m) => `${m.status}: ${m.error}`))
    .toEqual(["failed: Not sent: automated messages are turned off (Settings → Messaging rules)", "failed: Not sent: automated messages are turned off (Settings → Messaging rules)"]);

  // The banner's way back.
  await page.getByTestId("automation-off-banner").getByRole("link", { name: "Messaging rules" }).click();
  await expect(page).toHaveURL(`${WEB}/settings/messaging`);

  // SMS hours: two times on Monday that overlap, and a negative limit, are refused in the form.
  await form.getByTestId("rules-hours-on").check();
  const monday = form.getByTestId("rules-hours-1");
  await monday.getByRole("button", { name: "Add a time" }).click();
  await monday.getByLabel("Monday from").nth(1).fill("12:00");
  await monday.getByLabel("Monday until").nth(1).fill("21:00");
  await form.getByLabel("Texts a day (salon)").fill("-1");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(monday.getByText("Overlaps another time")).toBeVisible();
  await expect(form.getByText("0 or more")).toBeVisible();

  // Fixed: Monday 09:00–12:00 and 20:00–02:00 (past midnight), limits 200 a day and 2 a client a day.
  await monday.getByLabel("Monday until").first().fill("12:00");
  await monday.getByLabel("Monday from").nth(1).fill("20:00");
  await monday.getByLabel("Monday until").nth(1).fill("02:00");
  await form.getByLabel("Texts a day (salon)").fill("200");
  await form.getByLabel("Texts a day (one client)").fill("2");
  // Channels by day: Sundays nothing, Saturdays texts only.
  await form.getByTestId("rules-schedule-on").check();
  await form.getByLabel("Sunday", { exact: true }).selectOption({ label: "No chat messages" });
  await form.getByLabel("Saturday", { exact: true }).selectOption({ label: "Text only" });
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByText("Saved.")).toBeVisible();
  const saved = await (await page.request.get(`${API}/messaging/rules`, { headers })).json();
  expect(saved.smsHours).toMatchObject({ enabled: true, days: expect.arrayContaining([[{ from: "09:00", to: "12:00" }, { from: "20:00", to: "02:00" }]]) });
  expect(saved.smsCaps).toEqual({ perDay: 200, perClientDay: 2, perClientWeek: null });
  expect(saved.daySchedule.days[0].chat).toEqual([]);
  expect(saved.daySchedule.days[6].chat).toEqual(["sms"]);

  // Back on: the banner goes.
  await main.check();
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByText("Saved.")).toBeVisible();
  await page.goto(`${WEB}/`);
  await expect(page.getByRole("heading").first()).toBeVisible();
  await expect(page.getByTestId("automation-off-banner")).toHaveCount(0);
});
