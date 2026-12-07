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
