import { z } from "zod";
import { optionalText } from "./onboarding";

/** The public booking page (PLAN.md §D, §7 "Public"): book with a name and a phone, no account. */

const uuid = (what: string) => z.string().uuid(`Unknown ${what}`);
/** As the client typed it ("98123 45678", "+91 98123 45678"): read in the salon's country by the API. */
const phoneInput = z
  .string()
  .trim()
  .min(5, "Enter your phone number")
  .max(30, "That doesn't look like a phone number");
const turnstileToken = z.string().max(2048).optional();

export const OTP_LENGTH = 6;
export const OTP_TTL_MIN = 10;
export const OTP_MAX_ATTEMPTS = 5;

/** POST /public/:slug/otp: text a one-time code to this phone. */
export const publicOtpSchema = z.object({ phone: phoneInput, turnstileToken });
export type PublicOtp = z.infer<typeof publicOtpSchema>;

/** POST /public/:slug/bookings. */
export const publicBookingSchema = z.object({
  branchId: uuid("branch").optional(),
  serviceIds: z
    .array(uuid("service"))
    .min(1, "Pick at least one service")
    .max(5, "At most 5 services in one booking"),
  /** A stylist, or "any" (when the salon allows it). */
  staffId: z.union([z.literal("any"), uuid("staff member")]).default("any"),
  /** The slot's instant, as availability returned it. */
  startsAt: z.string().datetime({ offset: true, message: "Pick a time" }),
  firstName: z.string().trim().min(1, "Enter your name").max(100, "At most 100 characters"),
  lastName: z.string().trim().max(100, "At most 100 characters").optional(),
  phone: phoneInput,
  email: z
    .union([
      z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
      z.literal("").transform(() => undefined),
    ])
    .optional(),
  notes: optionalText(500),
  /** The code texted by /otp, when the salon asks for it. */
  otpCode: z
    .string()
    .trim()
    .regex(new RegExp(`^\\d{${OTP_LENGTH}}$`), `Enter the ${OTP_LENGTH}-digit code`)
    .optional(),
  turnstileToken,
  /** Offers and news (marketing). Booking messages need no opt-in. */
  optInMarketing: z.boolean().default(false),
});
export type PublicBooking = z.infer<typeof publicBookingSchema>;
