import { z } from "zod";
import { optionalText } from "./onboarding";

/**
 * Reviews (PLAN.md §D "Post-visit review request + rating collection", §7 POST /public/:slug/reviews, §11 feedback:
 * happy clients are sent on to Google, unhappy ones become a task for the manager).
 */
export const REVIEW_COMMENT_MAX = 2000;
/** A visit can be reviewed for this long after it. */
export const REVIEW_WINDOW_DAYS = 60;
/** At or below this, the manager gets a task to call the client back. */
export const REVIEW_UNHAPPY_MAX = 2;
/** At or above this, the client is offered the salon's Google review page. */
export const REVIEW_HAPPY_MIN = 4;

const rating = z
  .number({ invalid_type_error: "Pick 1 to 5 stars", required_error: "Pick 1 to 5 stars" })
  .int("Pick 1 to 5 stars")
  .min(1, "Pick 1 to 5 stars")
  .max(5, "Pick 1 to 5 stars");
/** The manage link's token, or the review link's key: both 43 base64url characters. */
const linkToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "This link isn't valid");
const refCode = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9-]+$/, "This link isn't valid");

/** POST /public/:slug/reviews. */
export const publicReviewSchema = z.object({
  ref: refCode,
  token: linkToken,
  rating,
  comment: optionalText(REVIEW_COMMENT_MAX),
  /** The client agrees to show it (first name and last initial) on the salon's page. */
  publish: z.boolean().default(true),
});
export type PublicReview = z.infer<typeof publicReviewSchema>;

/** GET /public/:slug/review/:ref?token=: what the review page shows before the stars. */
export const publicReviewQuerySchema = z.object({ token: linkToken });

/** GET /public/:slug/reviews: the salon's published reviews, newest first. */
export const publicReviewListSchema = z.object({
  before: z.string().datetime({ offset: true, message: "Use an ISO date-time" }).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type PublicReviewList = z.infer<typeof publicReviewListSchema>;

/** GET /reviews (the salon's own list). */
export const reviewQuerySchema = z.object({
  rating: z.coerce.number().int().min(1).max(5).optional(),
  staffId: z.string().uuid("Unknown staff member").optional(),
  /** "true": only those shown on the salon's page; "false": only hidden ones. */
  isPublic: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  before: z.string().datetime({ offset: true, message: "Use an ISO date-time" }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

/** PATCH /reviews/:id: show or hide it on the salon's page, and the salon's public reply (null removes it). */
export const reviewUpdateSchema = z
  .object({
    isPublic: z.boolean().optional(),
    reply: optionalText(REVIEW_COMMENT_MAX),
  })
  .refine((v) => v.isPublic !== undefined || v.reply !== undefined, "Nothing to change");
export type ReviewUpdate = z.infer<typeof reviewUpdateSchema>;
