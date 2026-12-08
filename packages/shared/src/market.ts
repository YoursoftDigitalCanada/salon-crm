// Launch market defaults (PLAN.md §0, review log #25): Canada first, India second. A new salon's country comes from what
// the owner picks, or else from their time zone; currency, the first tax rate and phone reading follow the country.

/** Default time zone for a new salon when the browser sends none. */
export const DEFAULT_TIME_ZONE = "America/Toronto";
/** Country of a new salon when neither it nor a known time zone says otherwise. */
export const DEFAULT_COUNTRY = "CA";

const INDIA_TIME_ZONES = ["Asia/Kolkata", "Asia/Calcutta"];

/** The country a new salon is in, read from its time zone: India's zone → IN; Canada's or any other → CA. */
export function countryForZone(timeZone: string | null | undefined): string {
  if (timeZone && INDIA_TIME_ZONES.includes(timeZone)) return "IN";
  return DEFAULT_COUNTRY;
}

/**
 * A mobile number as people in the salon's country write it, for form hints and error messages (Phase 17: no Indian
 * example for a Canadian salon). Copied from libphonenumber-js's own examples (getExampleNumber(country,
 * examples.mobile.json).formatInternational()); a country not listed gets Canada's, the launch market.
 */
export const PHONE_EXAMPLES: Record<string, string> = {
  CA: "+1 506 234 5678",
  US: "+1 201 555 0123",
  IN: "+91 81234 56789",
  GB: "+44 7400 123456",
  AE: "+971 50 123 4567",
  AU: "+61 412 345 678",
  SG: "+65 8123 4567",
};
export const phoneExample = (country: string | null | undefined): string => PHONE_EXAMPLES[(country ?? "").toUpperCase()] ?? PHONE_EXAMPLES[DEFAULT_COUNTRY]!;

/** A client's phone as typed: international ("+1 416…") or local ("416-555-0123"), which the API reads in the salon's country. */
export const PHONE_INPUT = /^\+?(?:[\s().-]*\d){7,15}[\s().-]*$/;
