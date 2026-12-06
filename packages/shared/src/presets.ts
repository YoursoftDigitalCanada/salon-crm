// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
import type { BUSINESS_TYPES } from "./validation";

/**
 * What a new salon starts with (PLAN.md phase 2: "preset seeds services/hours/modules").
 * Module lists follow the reference app's presets; the starter services are editable defaults, priced 0 so the owner sets real prices.
 */
export const ALL_MODULES = ["bookings", "crm", "pos", "inventory", "notifications"] as const;
export type ModuleKey = (typeof ALL_MODULES)[number];

export interface PresetService {
  category: string;
  name: string;
  durationMin: number;
  bufferAfterMin?: number;
}

export interface BusinessPreset {
  modules: ModuleKey[];
  services: PresetService[];
}

const SALON: PresetService[] = [
  { category: "Hair", name: "Haircut", durationMin: 45, bufferAfterMin: 10 },
  { category: "Hair", name: "Blow-dry", durationMin: 30 },
  { category: "Hair", name: "Hair colour", durationMin: 120, bufferAfterMin: 15 },
  { category: "Skin", name: "Facial", durationMin: 60 },
  { category: "Nails", name: "Manicure", durationMin: 45 },
];

export const PRESETS: Record<(typeof BUSINESS_TYPES)[number], BusinessPreset> = {
  salon: { modules: ["bookings", "crm", "pos", "inventory", "notifications"], services: SALON },
  barbershop: {
    modules: ["bookings", "crm", "pos", "inventory", "notifications"],
    services: [
      { category: "Cuts", name: "Haircut", durationMin: 30 },
      { category: "Cuts", name: "Beard trim", durationMin: 20 },
      { category: "Cuts", name: "Haircut & beard", durationMin: 50, bufferAfterMin: 5 },
      { category: "Shave", name: "Hot towel shave", durationMin: 30 },
    ],
  },
  spa: {
    modules: ["bookings", "crm", "pos", "notifications"],
    services: [
      { category: "Massage", name: "Swedish massage (60 min)", durationMin: 60, bufferAfterMin: 15 },
      { category: "Massage", name: "Deep tissue massage (60 min)", durationMin: 60, bufferAfterMin: 15 },
      { category: "Body", name: "Body scrub", durationMin: 45, bufferAfterMin: 15 },
      { category: "Skin", name: "Facial", durationMin: 60 },
    ],
  },
  nail_studio: {
    modules: ["bookings", "crm", "pos", "inventory", "notifications"],
    services: [
      { category: "Nails", name: "Manicure", durationMin: 45 },
      { category: "Nails", name: "Pedicure", durationMin: 60 },
      { category: "Nails", name: "Gel polish", durationMin: 60 },
      { category: "Nails", name: "Nail extensions", durationMin: 90 },
    ],
  },
  beauty_clinic: {
    modules: ["bookings", "crm", "pos", "notifications"],
    services: [
      { category: "Skin", name: "Consultation", durationMin: 30 },
      { category: "Skin", name: "Chemical peel", durationMin: 45, bufferAfterMin: 15 },
      { category: "Hair removal", name: "Laser hair removal (session)", durationMin: 30, bufferAfterMin: 10 },
    ],
  },
  other: { modules: [...ALL_MODULES], services: [] },
};

/** Default tax per country for new salons; the owner can change it. India: GST 18% on salon services (SAC 9997). */
export function defaultTax(country: string): { name: string; rate: string; inclusive: boolean } | null {
  if (country === "IN") return { name: "GST 18%", rate: "18", inclusive: true };
  return null;
}

export function defaultCurrency(country: string): string {
  const map: Record<string, string> = { IN: "INR", CA: "CAD", US: "USD", GB: "GBP", AE: "AED", AU: "AUD", SG: "SGD" };
  return map[country] ?? "USD";
}
