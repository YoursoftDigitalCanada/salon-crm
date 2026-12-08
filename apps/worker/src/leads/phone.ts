// Copied from ai-agent-platform apps/api/src/modules/lead/lead-normalization.ts (normalizeLeadPhone, defaultCountry,
// stripIndianTrunkPrefix) and apps/api/src/modules/voice/e164.ts (normalizeE164), as the API's
// apps/api/src/modules/leads/lead-normalization.ts adapts them: the salon's country; here a number that can't be read
// gives null instead of an error (a Lead Ads lead is kept with what the person typed).
import { type CountryCode, getCountries, parsePhoneNumberFromString } from "libphonenumber-js";

const COUNTRIES = new Set<string>(getCountries());

function defaultCountry(value: string, countryCode?: string | null): CountryCode {
  const configured = countryCode?.trim().toUpperCase();
  if (configured && COUNTRIES.has(configured)) return configured as CountryCode;
  const digits = value.replace(/\D/g, "");
  if (digits.length === 10 && /^[6-9]/.test(digits)) return "IN";
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits.slice(1))) return "IN";
  return "US";
}

function stripIndianTrunkPrefix(value: string) {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits.slice(1))) return digits.slice(1);
  return value;
}

export function leadPhoneE164(value?: string | null, countryCode?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const parsed = parsePhoneNumberFromString(stripIndianTrunkPrefix(trimmed), defaultCountry(trimmed, countryCode));
  const n = parsed?.number;
  return n && parsed.isValid() && /^\+[1-9]\d{7,14}$/.test(n) ? n : null;
}
