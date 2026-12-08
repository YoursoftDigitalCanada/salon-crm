// Copied from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/voice/e164.ts. Changed: returns null instead of
// throwing Nest's BadRequestException, and the caller picks the default country (Exotel sends Indian numbers in local
// form, e.g. 08047112233, so its webhook reads them as IN; the agent read everything as US). A withheld caller ID is
// not a number: Twilio's TwiML request-parameters page says From then "contains anonymous, unknown, or other
// descriptions", which this returns null for, so the call keeps the raw text and the caller is treated as hidden
// (nothing starts with "+"). Numeric stand-ins some carriers send for withheld numbers are not in Twilio's docs: to be
// confirmed with a real anonymous test call (logged From), not guessed here.
import { type CountryCode, parsePhoneNumberFromString } from "libphonenumber-js";

export function normalizeE164(value: string, defaultCountry: CountryCode = "US"): string | null {
  const trimmed = value.trim();
  const parsed = parsePhoneNumberFromString(trimmed, defaultCountry);
  const normalized = parsed?.number ?? fallbackE164(trimmed);
  return normalized && /^\+[1-9]\d{7,14}$/.test(normalized) ? normalized : null;
}

function fallbackE164(value: string) {
  if (value.trim().startsWith("+")) return `+${value.trim().slice(1).replace(/\D/g, "")}`;
  return null;
}
