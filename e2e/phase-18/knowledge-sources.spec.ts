// Phase 18D: the owner's own knowledge on the Knowledge base page, against the production builds. A text document
// uploaded is read in the background and becomes a document with its passages; a wrong file is refused in the page;
// a note added in place reaches the knowledge by itself and can be edited and removed; a website address the server
// must never fetch (this machine) fails with the reason, and is removed.
import { expect, test } from "@playwright/test";
import { registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("Knowledge sources", () => {
  test("a text document uploaded is read and shows as a document with its passages; a wrong file is refused", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByText("No documents yet")).toBeVisible();
    await expect(page.getByText("come later")).toHaveCount(0);

    await page.getByTestId("kb-upload-input").setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: Buffer.from("not a document") });
    await expect(page.getByText("photo.png is not a PDF, Word (.docx), text or Markdown file.")).toBeVisible();

    await page.getByTestId("kb-upload-input").setInputFiles({ name: "parking.txt", mimeType: "text/plain", buffer: Buffer.from("Parking: free spaces behind the building, enter from Maple Lane.") });
    const row = page.getByTestId("kb-upload").filter({ hasText: "parking.txt" });
    await expect(row.getByTestId("kb-upload-status")).toHaveText("Ready", { timeout: 20_000 });
    const doc = page.getByTestId("kb-document").filter({ hasText: "parking.txt" });
    await expect(doc).toBeVisible({ timeout: 20_000 });
    await expect(doc).toContainText("Document");
    await doc.getByRole("button", { name: "Show" }).click();
    await expect(doc).toContainText("enter from Maple Lane");

    await row.getByRole("button", { name: "Remove parking.txt" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByTestId("kb-upload")).toHaveCount(0);
    await expect(page.getByTestId("kb-document").filter({ hasText: "parking.txt" })).toHaveCount(0, { timeout: 10_000 });
  });

  test("a note added in place reaches the knowledge, can be edited and removed", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByText("No notes yet")).toBeVisible();
    await page.getByRole("button", { name: "Add note" }).click();
    const form = page.getByTestId("kb-note-form");
    await form.getByRole("textbox", { name: "Title" }).fill("What to bring");
    await form.getByRole("textbox", { name: "Text" }).fill("Bring a photo of the style you would like.");
    await form.getByRole("button", { name: "Save note" }).click();
    await expect(page.getByTestId("kb-note")).toContainText("What to bring");
    const doc = page.getByTestId("kb-document").filter({ hasText: "What to bring" });
    await expect(doc).toBeVisible({ timeout: 20_000 });
    await expect(doc).toContainText("Note");

    await page.getByRole("button", { name: "Edit What to bring" }).click();
    await page.getByTestId("kb-note-form").getByRole("textbox", { name: "Text" }).fill("Bring a photo of the style, and arrive ten minutes early.");
    await page.getByTestId("kb-note-form").getByRole("button", { name: "Save note" }).click();
    await expect(page.getByTestId("kb-note")).toContainText("arrive ten minutes early");
    await doc.getByRole("button", { name: "Show" }).click();
    await expect(doc).toContainText("arrive ten minutes early", { timeout: 20_000 });

    await page.getByRole("button", { name: "Remove What to bring" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByTestId("kb-note")).toHaveCount(0);
    await expect(page.getByTestId("kb-document").filter({ hasText: "What to bring" })).toHaveCount(0, { timeout: 10_000 });
  });

  test("a website address on this machine is refused by the import, with the reason; the website can be removed", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/ai/knowledge`);
    await page.getByRole("textbox", { name: "Website address" }).fill("http://localhost/");
    await page.getByRole("button", { name: "Import" }).click();
    const site = page.getByTestId("kb-website");
    await expect(site.getByTestId("kb-website-status")).toHaveText("Failed", { timeout: 20_000 });
    await expect(site).toContainText("not a public website address");

    await page.getByRole("button", { name: "Remove website" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByTestId("kb-website")).toHaveCount(0);
  });
});
