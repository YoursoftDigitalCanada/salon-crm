import { z } from "zod";
import { WAITLIST_TIMES, waitlistDays } from "./appointments";
import { optionalText } from "./onboarding";
import { dateSchema } from "./setup";

/** The public booking page (PLAN.md §D, §7 "Public"): book with a name and a phone, no account. */

const uuid = (what: string) => z.string().uuid(`Unknown ${what}`);
/** As the client typed it ("98123 45678", "+91 98123 45678"): read in the salon's country by the API. */
const phoneInput = z
  .string()
  .trim()
  .min(5, "Enter your phone number")
  .max(30, "That doesn't look like a phone number");
/** The bot-check widget's token (Turnstile or hCaptcha, whichever the API names in `captcha`). */
const captchaToken = z.string().max(4096).optional();
/** The older name of captchaToken (Turnstile-only booking pages); still accepted. */
const turnstileToken = captchaToken;

export const OTP_LENGTH = 6;
export const OTP_TTL_MIN = 10;
export const OTP_MAX_ATTEMPTS = 5;

/** POST /public/:slug/otp: text a one-time code to this phone. */
export const publicOtpSchema = z.object({ phone: phoneInput, captchaToken, turnstileToken });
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
  captchaToken,
  turnstileToken,
  /** Offers and news (marketing). Booking messages need no opt-in. */
  optInMarketing: z.boolean().default(false),
  /**
   * Booking messages (confirmation, reminders) on WhatsApp: Meta's opt-in, worded with the salon's name. Not marketing,
   * and it never undoes an unsubscribe (Phase 17).
   */
  optInWhatsapp: z.boolean().default(false),
  /** Booked through the widget on the salon's own website rather than its booking page (shown as the booking's source). */
  via: z.enum(["page", "widget"]).default("page"),
});
export type PublicBooking = z.infer<typeof publicBookingSchema>;

/**
 * PATCH /public/bookings/:ref?token=: the client's own change from the manage link in their confirmation, within the
 * salon's cancel and reschedule windows.
 */
export const publicManageSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cancel"), reason: optionalText(500) }),
  z.object({
    action: z.literal("reschedule"),
    /** The new slot's instant, as availability returned it. */
    startsAt: z.string().datetime({ offset: true, message: "Pick a time" }),
    /** Another stylist (only when one stylist does the whole booking). */
    staffId: uuid("staff member").optional(),
  }),
]);
export type PublicManage = z.infer<typeof publicManageSchema>;

/** GET /public/bookings/:ref?token=: the manage link's token. */
export const publicManageQuerySchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/, "This link isn't valid"),
});

/**
 * POST /public/:slug/waitlist (PLAN.md §7 "Public", §B "waitlist with auto-offer"): no free time that suits? Leave a
 * name and phone, the service, a stylist or anyone, the days (at most a month) and a time of day; the salon's offers
 * go to them first come, first served.
 */
export const publicWaitlistSchema = z
  .object({
    branchId: uuid("branch").optional(),
    serviceId: uuid("service"),
    staffId: z.union([z.literal("any"), uuid("staff member")]).default("any"),
    dateFrom: dateSchema,
    dateTo: dateSchema,
    timePref: z.enum(WAITLIST_TIMES).default("any"),
    firstName: publicBookingSchema.shape.firstName,
    lastName: publicBookingSchema.shape.lastName,
    phone: phoneInput,
    email: publicBookingSchema.shape.email,
    notes: optionalText(500),
    otpCode: publicBookingSchema.shape.otpCode,
    captchaToken,
    turnstileToken,
    optInMarketing: z.boolean().default(false),
  })
  .superRefine(waitlistDays);
export type PublicWaitlist = z.infer<typeof publicWaitlistSchema>;
