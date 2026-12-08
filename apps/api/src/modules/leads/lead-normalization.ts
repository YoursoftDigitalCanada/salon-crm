// Copied from ai-agent-platform apps/api/src/modules/lead/lead-normalization.ts (normalizeLeadPhone,
// normalizeLeadEmail, defaultCountry, splitContactName) and apps/api/src/modules/voice/e164.ts (normalizeE164).
// Changes for the salon CRM (Phase 14): the country is the salon's (tenants.country) and any two-letter country is
// taken, not only US/CA/GB/AU/IN; a number that doesn't parse is a 400 on the `phone` field in our error shape; an
// email is checked by the shared schema already, so here it is only trimmed and lower-cased.
import { BadRequestException } from "@nestjs/common";
import { type CountryCode, getCountries, parsePhoneNumberFromString } from "libphonenumber-js";

const COUNTRIES = new Set<string>(getCountries());

const invalidPhone = () =>
  new BadRequestException({ code: "VALIDATION_ERROR", message: "Enter a valid phone number", fields: { phone: ["Enter a valid phone number"] } });

/** As the agent's normalizeE164 (strict): the number in E.164, or a 400. */
export function normalizeE164(value: string, defaultCountry: CountryCode, options: { strict?: boolean } = {}): string {
  const trimmed = value.trim();
  const parsed = parsePhoneNumberFromString(trimmed, defaultCountry);
  const normalized = parsed?.number ?? fallbackE164(trimmed);
  if (!normalized || !/^\+[1-9]\d{7,14}$/.test(normalized) || (options.strict && !parsed?.isValid())) throw invalidPhone();
  return normalized;
}

function fallbackE164(value: string) {
  if (value.trim().startsWith("+")) return `+${value.trim().slice(1).replace(/\D/g, "")}`;
  return null;
}

/** A lead's phone as typed → E.164 with the salon's country; null when empty. */
export function normalizeLeadPhone(value?: string | null, countryCode?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return normalizeE164(stripIndianTrunkPrefix(trimmed), defaultCountry(trimmed, countryCode), { strict: true });
}

/** As normalizeLeadPhone, but a number that can't be read gives null (a Meta lead is kept anyway, with what was typed). */
export function tryLeadPhone(value?: string | null, countryCode?: string | null): string | null {
  try {
    return normalizeLeadPhone(value, countryCode);
  } catch {
    return null;
  }
}

export function normalizeLeadEmail(value?: string | null): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : null;
}

export function defaultCountry(value: string, countryCode?: string | null): CountryCode {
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

export function splitContactName(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] ?? null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}
