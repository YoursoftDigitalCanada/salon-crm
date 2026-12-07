// Phase 5 end to end: client import (acceptance #10: 5,000 clients from a Fresha-style CSV → duplicates flagged →
// merge → export to Excel), import mistakes, filtered CSV export, and Settings → Consent forms.
import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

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
const total = async (page: Page, token: string, query = "") =>
  (
    await (
      await page.request.get(`${API}/clients?limit=1${query}`, { headers: headers(token) })
    ).json()
  ).total as number;

/** Names that look nothing alike (seeded, so every run builds the same file). */
function nameMaker(seed: number) {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const letters = "abcdefghijklmnopqrstuvwxyz";
  return (n: number) => {
    let w = "";
    for (let i = 0; i < n; i++) w += letters[Math.floor(rnd() * 26)];
    return w[0]!.toUpperCase() + w.slice(1);
  };
}
const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = (rows: string[][]) =>
  Buffer.from(rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n");

// The column names the API's own import test uses for a Fresha-style export, plus one column the salon doesn't need.
const HEADERS = [
  "First Name",
  "Last Name",
  "Mobile Number",
  "Email",
  "Gender",
  "Date of Birth",
  "Notes",
  "Tags",
  "Client ID",
];

test.describe("Acceptance #10", () => {
  test("import 5,000 clients from a Fresha CSV → duplicates are flagged → merge works; export to Excel", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const owner = await registerOwner(page);
    await post(page, owner.token, "/clients", {
      firstName: "Kavya",
      lastName: "Menon",
      phone: "+919876500007",
    });

    const word = nameMaker(7);
    const data: string[][] = [];
    for (let i = 0; i < 5000; i++) {
      const phone = `98765${String(i).padStart(5, "0")}`;
      data.push([
        word(6),
        word(8),
        i % 2 ? phone : `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
        `c${i}@mail.test`,
        i % 3 ? "Female" : "Male",
        `${(i % 28) + 1}/${(i % 12) + 1}/19${70 + (i % 30)}`,
        "",
        i % 10 === 0 ? "Fresha VIP" : "",
        `F-${i}`,
      ]);
    }
    data[10] = ["", "", "9123456789", "nameless@mail.test", "", "", "", "", "F-10"]; // no name → not imported
    data[20] = ["Bad", "Phone", "12345", "", "", "", "", "", "F-20"]; // invalid phone → not imported
    data[30] = ["Bad", "Email", "9811111111", "nope", "", "", "", "", "F-30"]; // invalid email → not imported
    data[41] = [word(6), word(8), "98765 00040", "", "", "", "", "", "F-41"]; // same phone as the row before → skipped
    data[4000] = ["Nisha", "Kapoor", "", "c3000@mail.test", "", "", "", "", "F-4000"]; // same email as client 3000 → flagged
    const lookAlike = `${data[3000]![0]} ${data[3000]![1]}`;

    // Upload and check the columns.
    await page.goto(`${WEB}/contacts`);
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Import clients", level: 1 })).toBeVisible();
    await expect(page.getByLabel("Coming from")).toHaveValue("fresha");
    await page
      .getByTestId("import-file")
      .setInputFiles({
        name: "fresha-clients.csv",
        mimeType: "text/csv",
        buffer: csv([HEADERS, ...data]),
      });
    await expect(page.getByText("5000 rows in fresha-clients.csv")).toBeVisible();
    await expect(page.getByLabel("Import column Mobile Number as")).toHaveValue("phone");
    await expect(page.getByLabel("Import column Date of Birth as")).toHaveValue("birthday");
    await expect(page.getByLabel("Import column Client ID as")).toHaveValue("");
    await expect(page.getByLabel("Birthdays are written")).toHaveValue("dmy");

    // Run it and watch it finish.
    await page.getByRole("button", { name: "Import 5000 rows" }).click();
    await expect(page.getByText("Done: 4995 new clients added.")).toBeVisible({ timeout: 120_000 });
    const totals = page.locator(".cl-import-totals");
    await expect(
      totals.getByText("Rows not imported").locator("xpath=following-sibling::dd"),
    ).toHaveText("3");
    await expect(
      totals.getByText("Skipped: phone already used").locator("xpath=following-sibling::dd"),
    ).toHaveText("2");
    expect(await total(page, owner.token)).toBe(4996);

    // The report lists every row that didn't come in, with the reason.
    const [report] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download report" }).first().click(),
    ]);
    expect(report.suggestedFilename()).toMatch(/^import-[0-9a-f]{8}-report\.csv$/);
    const lines = (await readFile((await report.path())!, "utf8"))
      .replace(/^﻿/, "")
      .trim()
      .split("\r\n");
    expect(lines.slice(1).map((l) => l.split(",").slice(0, 2).join(","))).toEqual([
      "9,Already a client",
      "12,Not imported",
      "22,Not imported",
      "32,Not imported",
      "43,Already a client",
    ]);

    // Duplicates are flagged; merging keeps one record.
    await page.getByRole("button", { name: /^Review \d+ possible duplicates?$/ }).click();
    await expect(page.getByRole("heading", { name: "Duplicates", level: 1 })).toBeVisible();
    const pair = page
      .getByRole("listitem")
      .filter({ hasText: "Nisha Kapoor" })
      .filter({ hasText: lookAlike });
    await expect(pair.getByText("Same email")).toBeVisible();
    await pair
      .getByRole("button", { name: `Keep ${lookAlike} and merge Nisha Kapoor into it` })
      .click();
    await page
      .getByRole("dialog", { name: `Merge Nisha Kapoor into ${lookAlike}?` })
      .getByRole("button", { name: "Merge" })
      .click();
    await expect(page.getByText("Clients merged")).toBeVisible();
    await expect(pair).toHaveCount(0);
    expect(await total(page, owner.token)).toBe(4995);

    // Export everyone to Excel.
    await page.getByRole("button", { name: "All clients" }).click();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export clients" });
    await expect(dialog.getByRole("radio", { name: "All clients" })).toBeChecked();
    await expect(dialog.getByRole("radio", { name: "Excel (.xlsx)" })).toBeChecked();
    await dialog.getByRole("button", { name: "Export", exact: true }).click();
    await expect(dialog.getByText("4995 clients are ready to download.")).toBeVisible({
      timeout: 60_000,
    });
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: "Download" }).click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/^clients-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile((await file.path())!);
    const sheet = wb.worksheets[0]!;
    expect(sheet.rowCount).toBe(4996);
    const head = (sheet.getRow(1).values as unknown[]).slice(1);
    const col = (name: string) => head.indexOf(name) + 1;
    expect(col("Phone")).toBeGreaterThan(0);
    const phones = new Set<string>();
    sheet.eachRow((r, n) => n > 1 && phones.add(String(r.getCell(col("Phone")).value ?? "")));
    expect(phones.has("+919876500050")).toBe(true);
    expect(phones.has("+919876500007")).toBe(true);
  });
});

test.describe("Import mistakes", () => {
  test("an unreadable file, a missing name column and two columns on one field are explained before anything is saved", async ({
    page,
  }) => {
    const owner = await registerOwner(page);
    await page.goto(`${WEB}/contacts/import`);
    const input = page.getByTestId("import-file");

    await input.setInputFiles({
      name: "old.xls",
      mimeType: "application/vnd.ms-excel",
      buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]),
    });
    await expect(page.getByRole("alert")).toBeVisible();
    await input.setInputFiles({
      name: "empty.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Name,Phone\r\n"),
    });
    await expect(
      page.getByRole("alert").filter({ hasText: "The file has headers but no clients" }),
    ).toBeVisible();

    await input.setInputFiles({
      name: "list.csv",
      mimeType: "text/csv",
      buffer: csv([
        ["Name", "Phone", "Cell"],
        ["Asha Rao", "9800000011", "9800000012"],
      ]),
    });
    await expect(page.getByText("1 row in list.csv")).toBeVisible();
    const start = page.getByRole("button", { name: "Import 1 row" });
    await page.getByLabel("Import column Name as").selectOption("");
    await expect(
      page.getByText("Pick the column that holds the first name or the full name."),
    ).toBeVisible();
    await expect(start).toBeDisabled();
    await page.getByLabel("Import column Name as").selectOption("fullName");
    await page.getByLabel("Import column Cell as").selectOption("phone");
    await page.getByLabel("Import column Phone as").selectOption("phone");
    await expect(page.getByText("Two columns are set to the same field.")).toBeVisible();
    await expect(start).toBeDisabled();
    await page.getByLabel("Import column Cell as").selectOption("");
    await start.click();
    await expect(page.getByText("Done: 1 new client added.")).toBeVisible({ timeout: 30_000 });
    expect(await total(page, owner.token)).toBe(1);
    await expect(
      page.getByRole("listitem").filter({ hasText: "list.csv" }).getByText("Done"),
    ).toBeVisible();
  });
});

test.describe("Export", () => {
  test("only the clients matching the filters go into the CSV", async ({ page }) => {
    // The audit rows for each export and download are checked in the API tests (there is no audit screen yet).
    const owner = await registerOwner(page);
    for (const n of ["Alpha", "Beta", "Gamma"])
      await post(page, owner.token, "/clients", { firstName: n, lastName: "Salonclient" });
    await post(page, owner.token, "/clients", { firstName: "Zeta", lastName: "Other" });
    await page.goto(`${WEB}/contacts`);
    await page.getByPlaceholder("Search name, phone or email").fill("salonclient");
    await expect(page.getByText("1–3 of 3")).toBeVisible();
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export clients" });
    await expect(
      dialog.getByRole("radio", { name: "The 3 clients matching the filters" }),
    ).toBeChecked();
    await dialog.getByRole("radio", { name: "CSV" }).check();
    await dialog.getByRole("button", { name: "Export", exact: true }).click();
    await expect(dialog.getByText("3 clients are ready to download.")).toBeVisible({
      timeout: 30_000,
    });
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: "Download" }).click(),
    ]);
    expect(file.suggestedFilename()).toMatch(/\.csv$/);
    const text = await readFile((await file.path())!, "utf8");
    expect(text).toContain("Alpha");
    expect(text).toContain("Gamma");
    expect(text).not.toContain("Zeta");
  });
});

test.describe("Settings → Consent forms", () => {
  test("write a form, lock its text once signed, copy it to a new version and turn the old one off", async ({
    page,
  }) => {
    const owner = await registerOwner(page);
    await page.goto(`${WEB}/settings/consent`);
    await expect(page.getByText("No consent forms yet.")).toBeVisible();

    const add = page.getByRole("form", { name: "Add consent form" });
    await add.getByRole("button", { name: "Add consent form" }).click();
    await expect(add.getByText("Required").first()).toBeVisible();
    await add.getByLabel("Form name").fill("Hair colour consent");
    await add
      .getByLabel("Text the client agrees to")
      .fill("I agree to a patch test.\n\nI have shared my allergies.");
    await add.getByRole("button", { name: "Add consent form" }).click();
    const list = page.getByRole("list", { name: "Consent forms" });
    await expect(list.getByText("Hair colour consent")).toBeVisible();
    await expect(list.getByText("Not signed yet")).toBeVisible();

    // Same name again (any case) is refused on the field.
    await add.getByLabel("Form name").fill("hair COLOUR consent");
    await add.getByLabel("Text the client agrees to").fill("Other text");
    await add.getByRole("button", { name: "Add consent form" }).click();
    await expect(add.getByText("A form with this name already exists")).toBeVisible();

    // A client signs it (through the API: the signing pad has its own test); the text is then locked.
    const forms = (
      await (
        await page.request.get(`${API}/consent-forms`, { headers: headers(owner.token) })
      ).json()
    ).data as { id: string }[];
    const c = await post(page, owner.token, "/clients", { firstName: "Tara" });
    const sig = await page.evaluate(() => {
      const cv = document.createElement("canvas");
      cv.width = 300;
      cv.height = 100;
      const g = cv.getContext("2d")!;
      g.moveTo(10, 50);
      g.lineTo(290, 60);
      g.stroke();
      return cv.toDataURL("image/png");
    });
    await post(page, owner.token, `/clients/${c.id}/consents`, {
      formId: forms[0]!.id,
      signature: sig,
    });
    await page.reload();
    await expect(list.getByText("Signed once · text locked")).toBeVisible();
    await list.getByRole("button", { name: "Edit Hair colour consent" }).click();
    const edit = page.getByRole("form", { name: "Edit Hair colour consent" });
    await expect(edit.getByLabel("Text the client agrees to")).toBeDisabled();
    await expect(
      edit.getByText("Clients have signed this text, so it can't change."),
    ).toBeVisible();
    await edit.getByRole("checkbox", { name: /Can be signed/ }).uncheck();
    await edit.getByRole("button", { name: "Save changes" }).click();
    await expect(list.getByText("Off", { exact: true })).toBeVisible();

    // Copy it to write a new version.
    await list.getByRole("button", { name: "Copy to change text" }).click();
    await expect(add.getByLabel("Form name")).toHaveValue("Hair colour consent (new version)");
    await add
      .getByLabel("Text the client agrees to")
      .fill("I agree to a patch test 48 hours before.");
    await add.getByRole("button", { name: "Add consent form" }).click();
    await expect(list.getByText("Hair colour consent (new version)")).toBeVisible();

    // Only the new version can be signed now; the client keeps the old signed copy.
    const active = (
      await (
        await page.request.get(`${API}/consent-forms?active=true`, {
          headers: headers(owner.token),
        })
      ).json()
    ).data as { name: string }[];
    expect(active.map((f) => f.name)).toEqual(["Hair colour consent (new version)"]);
    await page.goto(`${WEB}/contacts/${c.id}`);
    await page
      .getByRole("tablist", { name: "Profile sections" })
      .getByRole("tab", { name: "Consent" })
      .click();
    await expect(page.getByRole("button", { name: /Hair colour consent/ })).toBeVisible();

    // Remove the new version.
    await page.goto(`${WEB}/settings/consent`);
    await list.getByRole("button", { name: "Remove Hair colour consent (new version)" }).click();
    await page
      .getByRole("dialog", { name: "Remove Hair colour consent (new version)?" })
      .getByRole("button", { name: "Remove form" })
      .click();
    await expect(list.getByText("Hair colour consent (new version)")).toHaveCount(0);
  });
});
