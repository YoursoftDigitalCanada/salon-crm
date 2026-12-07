// Phase 5 end to end: the Clients list (search, views, bulk actions) and a client's profile (edit, tags, notes,
// photos, consent signature, duplicates and merge) against the production builds.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

// A real 1×1 PNG, so the browser can draw it.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const headers = (token: string) => ({ authorization: `Bearer ${token}`, origin: WEB });

async function post<T = { id: string }>(
  page: Page,
  token: string,
  path: string,
  data: unknown,
): Promise<T> {
  const r = await page.request.post(`${API}${path}`, { headers: headers(token), data });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

async function openClients(page: Page) {
  await page.goto(`${WEB}/contacts`);
  await expect(page.locator('main[data-view="contacts"]')).toBeVisible();
  await expect(page.getByRole("heading", { name: "Clients", level: 1 })).toBeVisible();
}

test.describe("Clients list", () => {
  test("add a client: bad input stays on the field, a taken phone offers the existing client", async ({
    page,
  }) => {
    await registerOwner(page);
    await openClients(page);
    await expect(page.getByText("No clients yet")).toBeVisible();

    await page.getByRole("button", { name: "Add client" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Add client" }).click();
    await expect(dialog.getByText("Required")).toBeVisible();

    await dialog.getByLabel("First name").fill("Asha");
    await dialog.getByLabel("Last name").fill("Rao");
    await dialog.getByLabel("Phone", { exact: true }).fill("+919800000001");
    await dialog.getByLabel("Email").fill("not-an-email");
    await dialog.getByRole("button", { name: "Add client" }).click();
    await expect(dialog.getByText("Enter a valid email address")).toBeVisible();

    await dialog.getByLabel("Email").fill("asha@example.test");
    await dialog.getByRole("button", { name: "Add client" }).click();
    await expect(page.getByText("Client added")).toBeVisible();
    // A new client opens on their profile; the list has them too.
    await expect(page.getByRole("heading", { name: "Asha Rao", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "All clients" }).click();
    await expect(page.getByRole("row", { name: /Asha Rao/ })).toBeVisible();

    // Same phone again: the API refuses and the form offers to open the client who has it.
    await page.getByRole("button", { name: "Add client" }).first().click();
    await dialog.getByLabel("First name").fill("Someone");
    await dialog.getByLabel("Phone", { exact: true }).fill("+919800000001");
    await dialog.getByRole("button", { name: "Add client" }).click();
    await expect(dialog.getByText("Another client has this phone number")).toBeVisible();
    await dialog.getByRole("button", { name: "Open the existing client" }).click();
    await expect(page.getByRole("heading", { name: "Asha Rao", level: 1 })).toBeVisible();
  });

  test("search, pages and bulk actions over every matching client", async ({ page }) => {
    const owner = await registerOwner(page);
    const tag = await post(page, owner.token, "/tags", { name: "VIP" });
    for (let i = 1; i <= 30; i++)
      await post(page, owner.token, "/clients", {
        firstName: "Bulk",
        lastName: `Person ${String(i).padStart(2, "0")}`,
      });
    await post(page, owner.token, "/clients", { firstName: "Other", lastName: "Client" });

    await openClients(page);
    await expect(page.getByText("1–25 of 31")).toBeVisible();
    await page.getByPlaceholder("Search name, phone or email").fill("bulk");
    await expect(page.getByText("1–25 of 30")).toBeVisible();
    await expect(page.getByRole("row", { name: /Other Client/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("26–30 of 30")).toBeVisible();
    await expect(page.getByText("Page 2 of 2")).toBeVisible();
    await page.getByRole("button", { name: "Previous" }).click();

    // Select the page, then every match across pages, and tag them all.
    await page.getByRole("checkbox", { name: "Select this page" }).click();
    const bar = page.getByRole("region", { name: "Bulk actions" });
    await expect(bar.getByText("25 selected")).toBeVisible();
    await bar.getByRole("button", { name: "Select all 30 matching clients" }).click();
    await expect(bar.getByText("30 selected")).toBeVisible();
    await bar.getByRole("button", { name: "Add tag" }).click();
    await page.getByRole("menuitem", { name: "VIP" }).click();
    await expect(page.getByText("Tag added to 30 clients")).toBeVisible();
    const tagged = await (
      await page.request.get(`${API}/clients?tagIds=${tag.id}&limit=1`, {
        headers: headers(owner.token),
      })
    ).json();
    expect(tagged.total).toBe(30);

    // A new search starts the selection again. Each word must match: "person 0" is 01–09, 10, 20 and 30.
    await page.getByPlaceholder("Search name, phone or email").fill("person 0");
    await expect(page.getByText("1–12 of 12")).toBeVisible();
    await expect(bar).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Select this page" }).click();
    await bar.getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete 12 clients?" });
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("12 clients deleted")).toBeVisible();
    await expect(page.getByText("No clients match")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByText("1–19 of 19")).toBeVisible();
  });

  test("quick views filter by what the salon cares about", async ({ page }) => {
    const owner = await registerOwner(page);
    await post(page, owner.token, "/clients", { firstName: "New", lastName: "Face" });
    await openClients(page);
    const views = page.getByRole("tablist", { name: "Quick views" });
    await views.getByRole("tab", { name: /^New/ }).click();
    await expect(page.getByRole("row", { name: /New Face/ })).toBeVisible();
    await views.getByRole("tab", { name: /^Regulars/ }).click();
    await expect(page.getByText("No clients match")).toBeVisible();
    await expect(views.getByRole("tab", { name: /^Regulars/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });
  test("tags and segments: add, rename and remove them; a segment is saved from the current filters", async ({
    page,
  }) => {
    const owner = await registerOwner(page);
    await post(page, owner.token, "/clients", { firstName: "Anna", lastName: "Fernandes" });
    await post(page, owner.token, "/clients", { firstName: "Bela", lastName: "Shah" });
    await openClients(page);

    await page.getByRole("button", { name: "Tags & segments" }).click();
    const dialog = page.getByRole("dialog", { name: "Tags and segments" });
    await expect(dialog.getByText("No tags yet.")).toBeVisible();
    const add = dialog.getByRole("form", { name: "Add tag" });
    await add.getByRole("button", { name: "Add tag" }).click();
    await expect(add.getByText("Required")).toBeVisible();
    await add.getByLabel("Name").fill("VIP");
    await add.getByRole("button", { name: "Add tag" }).click();
    await expect(dialog.getByText("0 clients")).toBeVisible();
    await add.getByLabel("Name").fill("vip");
    await add.getByRole("button", { name: "Add tag" }).click();
    await expect(add.getByText("A tag with this name already exists")).toBeVisible();

    await dialog.getByRole("button", { name: "Edit tag VIP" }).click();
    const edit = dialog.getByRole("form", { name: "Edit tag VIP" });
    await edit.getByLabel("Name").fill("Gold");
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog.getByRole("button", { name: "Edit tag Gold" })).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // Save the current search as a segment, then manage it.
    await page.getByPlaceholder("Search name, phone or email").fill("anna");
    await expect(page.getByText("1–1 of 1")).toBeVisible();
    await page.getByRole("button", { name: "Save as segment" }).click();
    const save = page.getByRole("dialog", { name: "Save these filters as a segment" });
    await save.getByLabel("Segment name").fill("Annas");
    await save.getByRole("button", { name: "Save segment" }).click();
    await expect(save).toHaveCount(0);

    await page.getByRole("button", { name: "Tags & segments" }).click();
    await expect(dialog.getByText("1 client", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Rename segment Annas" }).click();
    await dialog
      .getByRole("form", { name: "Rename segment Annas" })
      .getByLabel("Name")
      .fill("Anna and friends");
    await dialog
      .getByRole("form", { name: "Rename segment Annas" })
      .getByRole("button", { name: "Save changes" })
      .click();
    await dialog.getByRole("button", { name: "Remove segment Anna and friends" }).click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog.getByText(/No saved segments/)).toBeVisible();
    await dialog.getByRole("button", { name: "Remove tag Gold" }).click();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(dialog.getByText("No tags yet.")).toBeVisible();
    expect(
      await (await page.request.get(`${API}/segments`, { headers: headers(owner.token) })).json(),
    ).toMatchObject({ data: [] });
  });
});

test.describe("Client profile", () => {
  test("edit, tags, notes and photos, each reflected on the timeline", async ({ page }) => {
    const owner = await registerOwner(page);
    await post(page, owner.token, "/tags", { name: "Bridal", color: "#d6336c" });
    const c = await post(page, owner.token, "/clients", {
      firstName: "Meera",
      lastName: "Iyer",
      phone: "+919800000002",
    });
    await page.goto(`${WEB}/contacts/${c.id}`);
    await expect(page.getByRole("heading", { name: "Meera Iyer", level: 1 })).toBeVisible();

    // Edit: a bad email stays on the field; a good one saves and shows in the header.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit Meera Iyer" });
    await dialog.getByRole("textbox", { name: "Email" }).fill("meera@");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog.getByText("Enter a valid email address")).toBeVisible();
    await dialog.getByRole("textbox", { name: "Email" }).fill("meera@example.test");
    await dialog.getByRole("checkbox", { name: "WhatsApp" }).check();
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("link", { name: "meera@example.test" })).toBeVisible();

    // Tags.
    await page.getByRole("button", { name: "Add tag" }).click();
    await page.getByRole("menuitem", { name: "Bridal" }).click();
    await expect(page.getByRole("button", { name: "Remove tag Bridal" })).toBeVisible();
    await page.getByRole("button", { name: "Remove tag Bridal" }).click();
    await expect(page.getByRole("button", { name: "Remove tag Bridal" })).toHaveCount(0);

    // Notes: an allergy note, pinned.
    const tabs = page.getByRole("tablist", { name: "Profile sections" });
    await tabs.getByRole("tab", { name: "Notes" }).click();
    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByText("Required")).toBeVisible();
    await page.getByLabel("New note").fill("Allergic to ammonia-based colour");
    await page.getByLabel("Type", { exact: true }).selectOption("allergy");
    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByText("Allergic to ammonia-based colour")).toBeVisible();
    await page.getByRole("button", { name: "Note actions" }).click();
    await page.getByRole("menuitem", { name: "Pin to top" }).click();
    await expect(page.getByRole("img", { name: "Pinned" })).toBeVisible();

    // Photos: a before photo shows as a thumbnail; a text file is refused.
    await tabs.getByRole("tab", { name: "Photos & files" }).click();
    await expect(page.getByText("No photos or files yet")).toBeVisible();
    await page
      .getByTestId("client-file-input")
      .setInputFiles({ name: "before.png", mimeType: "image/png", buffer: PNG });
    await expect(page.getByRole("link", { name: "Open Before photo" })).toBeVisible();
    await page
      .getByTestId("client-file-input")
      .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await expect(page.getByRole("alert")).toBeVisible();

    // Timeline has all of it, newest first.
    await tabs.getByRole("tab", { name: "Timeline" }).click();
    await expect(page.getByText("Allergic to ammonia-based colour")).toBeVisible();
    await expect(page.getByText("Before photo")).toBeVisible();
    await expect(page.getByText("Client added")).toBeVisible();
  });

  test("consent: the client signs in the box and the signed form is kept with the signature", async ({
    page,
  }) => {
    const owner = await registerOwner(page);
    await post(page, owner.token, "/consent-forms", {
      name: "Chemical treatment consent",
      body: "I understand the risks of chemical treatments.\n\nI have told the stylist about allergies.",
    });
    const c = await post(page, owner.token, "/clients", { firstName: "Kavya", lastName: "Nair" });
    await page.goto(`${WEB}/contacts/${c.id}`);
    await page
      .getByRole("tablist", { name: "Profile sections" })
      .getByRole("tab", { name: "Consent" })
      .click();
    await expect(page.getByText("No signed forms yet")).toBeVisible();

    await page.getByRole("button", { name: "Sign a consent form" }).click();
    const dialog = page.getByRole("dialog", { name: "Consent form" });
    await expect(dialog.getByText("I understand the risks of chemical treatments.")).toBeVisible();
    const save = dialog.getByRole("button", { name: "Save signature" });
    await expect(save).toBeDisabled();

    const pad = dialog.getByTestId("signature-pad");
    const box = (await pad.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++)
      await page.mouse.move(box.x + 30 + i * 12, box.y + box.height / 2 + (i % 2 ? -18 : 18));
    await page.mouse.up();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole("button", { name: /Chemical treatment consent/ }).click();
    const img = page.getByRole("img", { name: "Signature on Chemical treatment consent" });
    await expect(img).toBeVisible();
    expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  });

  test("duplicates: a likely duplicate is flagged and merging keeps one record with both histories", async ({
    page,
  }) => {
    const owner = await registerOwner(page);
    const keep = await post(page, owner.token, "/clients", {
      firstName: "Riya",
      lastName: "Kapoor",
      email: "riya@example.test",
    });
    const drop = await post(page, owner.token, "/clients", {
      firstName: "Riya",
      lastName: "Kapur",
      phone: "+919800000003",
      email: "riya@example.test",
    });
    await post(page, owner.token, `/clients/${drop.id}/notes`, { body: "Prefers evening slots" });

    await page.goto(`${WEB}/contacts/${keep.id}`);
    await page
      .getByRole("tablist", { name: "Profile sections" })
      .getByRole("tab", { name: "Duplicates" })
      .click();
    await expect(page.getByText("Riya Kapur")).toBeVisible();
    await expect(page.getByText("Same email")).toBeVisible();
    await page.getByRole("button", { name: "Merge into this client" }).click();
    await page
      .getByRole("dialog", { name: "Merge Riya Kapur into Riya Kapoor?" })
      .getByRole("button", { name: "Merge" })
      .click();
    await expect(page.getByText("Clients merged")).toBeVisible();
    await expect(page.getByText("No likely duplicates")).toBeVisible();

    // The kept client now has the phone and the note of the merged one.
    await expect(page.getByRole("link", { name: "+919800000003" })).toBeVisible();
    await page
      .getByRole("tablist", { name: "Profile sections" })
      .getByRole("tab", { name: "Notes" })
      .click();
    await expect(page.getByText("Prefers evening slots")).toBeVisible();
    expect(
      (
        await page.request.get(`${API}/clients/${drop.id}`, { headers: headers(owner.token) })
      ).status(),
    ).toBe(404);
  });

  test("an unknown client id shows not found with a way back", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/contacts/00000000-0000-4000-8000-000000000000`);
    await page.getByRole("button", { name: "All clients" }).click();
    await expect(page.getByRole("heading", { name: "Clients", level: 1 })).toBeVisible();
  });
});
