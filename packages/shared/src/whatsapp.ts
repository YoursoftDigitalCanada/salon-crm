import { z } from "zod";

/** Meta's ids (WABA, phone number): digits. */
const metaId = z.string().trim().regex(/^\d{5,32}$/, "Not a Meta id");

/**
 * What the salon's browser sends after Meta's Embedded Signup popup (PLAN.md review log #54): the exchangeable code
 * from the login callback (valid 5 minutes) and the new account's ids from the WA_EMBEDDED_SIGNUP message.
 */
export const waSignupSchema = z.object({
  code: z.string().trim().min(10, "Missing code").max(2048),
  wabaId: metaId,
  phoneNumberId: metaId,
});
export type WaSignupInput = z.infer<typeof waSignupSchema>;

export interface WaAccountView {
  /** Whether this server can connect WhatsApp at all (the platform's Meta app is set up, or the local stand-in). */
  available: boolean;
  fake: boolean;
  /** What the page needs to open Meta's popup. */
  signup: { appId: string; configId: string; graphVersion: string } | null;
  account: {
    wabaId: string;
    phoneNumberId: string;
    displayNumber: string;
    qualityRating: string | null;
    connectedAt: string;
  } | null;
}
