// Copied from ai-agent-platform (commit 00bfc6a) apps/api/src/modules/voice/e164.ts. Changed: returns null instead of
// throwing Nest's BadRequestException, and the caller picks the default country (Exotel sends Indian numbers in local
// form, e.g. 08047112233, so its webhook reads them as IN; the agent read everything as US).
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
