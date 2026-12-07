// Phase 6 end to end: the walk-in queue. People join today's line, are moved, served (an appointment starts now),
// finished, or leave.
import { expect, type Page, test } from "@playwright/test";
import { openDay, post, setup, type Setup } from "./fixtures";

test.use({ timezoneId: "America/Los_Angeles" });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const join = (page: Page, s: Setup, name: string, extra: Record<string, unknown> = {}) =>
  post(page, s.token, "/walk-ins", { name, ...extra });

async function openQueue(page: Page) {
  await page.getByRole("button", { name: /^Walk-ins/ }).click();
  return page.getByRole("dialog", { name: "Walk-ins" });
}

test.describe("Walk-in queue", () => {
  test("add people, move one up, serve and finish", async ({ page }) => {
    const s = await setup(page);
    await post(page, s.token, "/clients", { firstName: "Anna" });
    await openDay(page);
    const panel = await openQueue(page);
    await expect(panel.getByText("Nobody is waiting.")).toBeVisible();

    await panel.getByRole("button", { name: "Add a walk-in" }).click();
    let form = panel.getByRole("form", { name: "Add a walk-in" });
    await expect(form.getByRole("button", { name: "Add to the line" })).toBeDisabled();
    await form.getByPlaceholder("Search by name or phone").fill("Ann");
    await form.getByRole("button", { name: /^Anna/ }).click();
    await form.getByLabel("Service").selectOption({ label: "Cut · 30 min" });
    await form.getByRole("button", { name: "Add to the line" }).click();
    await expect(page.getByText("Added: number 1 in line")).toBeVisible();

    await panel.getByRole("button", { name: "Add a walk-in" }).click();
    form = panel.getByRole("form", { name: "Add a walk-in" });
    await form.getByLabel("Name").fill("Ravi");
    await form.getByLabel("Phone").fill("98111 22233");
    await form.getByLabel("Note").fill("Beard trim");
    await form.getByRole("button", { name: "Add to the line" }).click();
    await expect(page.getByText("Added: number 2 in line")).toBeVisible();

    const waiting = panel.getByRole("list", { name: "Waiting" });
    await expect(waiting.getByRole("listitem")).toHaveCount(2);
    await expect(waiting.getByRole("listitem", { name: "Ravi" })).toContainText(
      "No service yet · Anyone available",
    );
    await expect(waiting.getByRole("button", { name: "Move Anna up" })).toBeDisabled();
    await waiting.getByRole("button", { name: "Move Ravi up" }).click();
    await expect(waiting.getByRole("listitem").first()).toHaveAccessibleName("Ravi");

    // Ravi hasn't picked a service: choose it while starting
    const ravi = waiting.getByRole("listitem", { name: "Ravi" });
    await ravi.getByRole("button", { name: "Serve" }).click();
    const serve = ravi.getByRole("group", { name: "Serve Ravi" });
    await expect(serve.getByRole("button", { name: "Start" })).toBeDisabled();
    await serve.getByLabel("Service").selectOption({ label: "Cut · 30 min" });
    await serve.getByLabel("Stylist").selectOption({ label: "Bela" });
    await serve.getByRole("button", { name: "Start" }).click();
    await expect(page.getByText("Started")).toBeVisible();
    const chair = panel.getByRole("list", { name: "Being served" });
    await expect(chair.getByRole("listitem", { name: "Ravi" })).toContainText("Cut · Bela");
    await expect(panel.getByText("1 waiting")).toBeVisible();

    await chair
      .getByRole("listitem", { name: "Ravi" })
      .getByRole("button", { name: "Done" })
      .click();
    await expect(page.getByText("Finished")).toBeVisible();
    await expect(panel.getByRole("list", { name: "Being served" })).toHaveCount(0);
    await panel.getByLabel("Show those served or gone today").check();
    await expect(
      panel
        .getByRole("list", { name: "Served or gone today" })
        .getByRole("listitem", { name: "Ravi" }),
    ).toContainText("Served");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Walk-ins, 1 waiting" })).toBeVisible();
  });

  test("nobody free: it says so and they keep their place", async ({ page }) => {
    const s = await setup(page);
    for (const [name, staffId] of [
      ["A", s.staff.asha],
      ["B", s.staff.bela],
    ] as const) {
      const w = await join(page, s, name, { serviceId: s.cut, staffId });
      await post(page, s.token, `/walk-ins/${w.id}/serve`, {});
    }
    await join(page, s, "Chandra", { serviceId: s.cut });
    await openDay(page);
    const panel = await openQueue(page);
    const chandra = panel
      .getByRole("list", { name: "Waiting" })
      .getByRole("listitem", { name: "Chandra" });
    await chandra.getByRole("button", { name: "Serve" }).click();
    await chandra
      .getByRole("group", { name: "Serve Chandra" })
      .getByRole("button", { name: "Start" })
      .click();
    await expect(page.getByText("Nobody who does this service is free now")).toBeVisible();
    await expect(chandra).toBeVisible();
    await expect(panel.getByText("2 being served")).toBeVisible();
  });

  test("someone gives up and leaves the line", async ({ page }) => {
    const s = await setup(page);
    await join(page, s, "Dev");
    await join(page, s, "Esha");
    await openDay(page);
    const panel = await openQueue(page);
    await panel.getByRole("button", { name: "Dev left" }).click();
    await expect(page.getByText("Left the line")).toBeVisible();
    const waiting = panel.getByRole("list", { name: "Waiting" });
    await expect(waiting.getByRole("listitem")).toHaveCount(1);
    await expect(waiting.getByRole("listitem", { name: "Esha" })).toContainText("1");
    await panel.getByLabel("Show those served or gone today").check();
    await expect(
      panel
        .getByRole("list", { name: "Served or gone today" })
        .getByRole("listitem", { name: "Dev" }),
    ).toContainText("Left");
  });
});
