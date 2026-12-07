// French (Canadian) on the booking site and the dashboard (PLAN.md §0 "Languages", review log #25: Quebec requires it).
import { expect, test } from "@playwright/test";
import { PASSWORD, uniqueEmail, WEB } from "../support/session";
import { BOOK, bookPublic, salon } from "./fixtures";

test.describe("French for a browser set to Canadian French", () => {
  test.use({ locale: "fr-CA", timezoneId: "America/Toronto" });

  test("the booking site opens in French, through to the manage page", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${BOOK}/b/${s.slug}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("heading", { name: "Que désirez-vous?" })).toBeVisible();
    await page.getByTestId("service").filter({ hasText: "Cut" }).click();
    await page.getByRole("button", { name: "Continuer" }).click();
    await expect(page.getByRole("heading", { name: "Avec qui?" })).toBeVisible();
    await expect(page.getByTestId("staff-any")).toContainText("N'importe qui");

    const b = await bookPublic(page, s, "10:00");
    const manage = new URL(b.manageUrl);
    await page.goto(`${BOOK}${manage.pathname}${manage.search}`);
    await expect(page.getByRole("heading", { name: "Bonjour Ann, voici votre réservation" })).toBeVisible();
    await expect(page.getByTestId("manage-status")).toHaveText("Confirmée");
    await expect(page.getByRole("button", { name: "Annuler la réservation" })).toBeVisible();
  });

  test("signing up from a French browser: French pages, a French profile, and a Canadian salon (CAD, Toronto)", async ({ page }) => {
    await page.goto(`${WEB}/register`);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("heading", { name: "Créez le compte de votre salon" })).toBeVisible();
    await page.getByLabel("Votre nom").fill("Chloé Tremblay");
    await page.getByLabel("Nom du salon").fill("Salon Érable");
    await page.getByLabel("Courriel").fill(uniqueEmail("fr"));
    await page.getByLabel("Mot de passe", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Créer le compte" }).click();
    await expect(page).toHaveURL(`${WEB}/onboarding`);
    await expect(page.getByRole("heading", { name: "Configurer Salon Érable" })).toBeVisible();
    await expect(page.getByLabel("Pays", { exact: true })).toHaveValue("CA");
    await expect(page.getByLabel("Fuseau horaire")).toHaveValue("America/Toronto");
    await expect(page.getByLabel("Devise")).toHaveValue("CAD");
    await expect(page.getByLabel("Langue pour les clients")).toHaveValue("fr");
  });
});

test.describe("French picked by hand", () => {
  test.use({ locale: "en-GB" });

  test("picking Français on the booking site and on the dashboard, remembered after a reload", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${BOOK}/b/${s.slug}`);
    await page.getByLabel("Language").selectOption("fr");
    await expect(page.getByRole("heading", { name: "Que désirez-vous?" })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Langue")).toBeVisible();

    await page.context().clearCookies(); // the salon above was made in this browser: sign out of it
    await page.goto(`${WEB}/login`);
    await page.getByLabel("Language").selectOption("fr");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.getByRole("heading", { name: "Bon retour" })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Langue")).toBeVisible();
  });
});
