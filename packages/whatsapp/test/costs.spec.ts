import type { Fetch } from "@salon/channels";
import { waBillable, waCostCategory, waPricingAnalytics } from "../src";

describe("WhatsApp message costs (review log #71)", () => {
  it("maps Meta's pricing categories to ours and never guesses an unknown one", () => {
    expect(["marketing", "marketing_lite", "referral_conversion", "group_marketing"].map(waCostCategory)).toEqual(["marketing", "marketing", "marketing", "marketing"]);
    expect(["utility", "group_utility"].map(waCostCategory)).toEqual(["utility", "utility"]);
    expect(["authentication", "authentication-international", "AUTHENTICATION_INTERNATIONAL"].map(waCostCategory)).toEqual(["authentication", "authentication", "authentication"]);
    expect(["service", "group_service", "SERVICE"].map(waCostCategory)).toEqual(["service", "service", "service"]);
    expect(waCostCategory("something_new")).toBeNull();
    expect(waBillable("regular")).toBe(true);
    expect(waBillable("REGULAR")).toBe(true);
    expect(["free_customer_service", "free_entry_point", "free_group_customer_service"].map(waBillable)).toEqual([false, false, false]);
  });

  it("asks Meta for daily cost and volume by category and type, with the account's currency", async () => {
    const urls: string[] = [];
    const f: Fetch = async (url) => {
      urls.push(url);
      const body = {
        currency: "INR",
        pricing_analytics: {
          data: [
            {
              data_points: [
                { start: 1765065600, end: 1765152000, country: "IN", pricing_type: "REGULAR", pricing_category: "MARKETING", volume: 3, cost: 2.6 },
                { start: 1765152000, end: 1765238400, country: "IN", pricing_type: "FREE_CUSTOMER_SERVICE", pricing_category: "SERVICE", volume: 5, cost: 0 },
                { start: 1765152000, end: 1765238400, pricing_type: "REGULAR", pricing_category: "UTILITY", volume: "2", cost: "0.2300" },
                { end: 1, pricing_type: "REGULAR", pricing_category: "UTILITY", volume: 1, cost: 1 },
              ],
            },
          ],
        },
        id: "waba1",
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    const r = await waPricingAnalytics(f, "tok", "waba1", new Date(1765065600_000), new Date(1765324800_000), "https://g.test");
    expect(urls[0]).toBe(
      "https://g.test/v25.0/waba1?fields=currency,pricing_analytics.start(1765065600).end(1765324800).granularity(DAILY).metric_types(COST,VOLUME).dimensions(PRICING_CATEGORY,PRICING_TYPE)",
    );
    expect(r).toEqual({
      currency: "INR",
      points: [
        { day: "2025-12-07", category: "MARKETING", pricingType: "REGULAR", volume: 3, cost: 2.6 },
        { day: "2025-12-08", category: "SERVICE", pricingType: "FREE_CUSTOMER_SERVICE", volume: 5, cost: 0 },
        { day: "2025-12-08", category: "UTILITY", pricingType: "REGULAR", volume: 2, cost: 0.23 },
      ],
    });
  });
});
