import { BadRequestException, type PipeTransform, SetMetadata } from "@nestjs/common";
import type { ZodTypeAny, z } from "zod";

/** Routes marked @Public() skip the global auth guard (health checks, login, public booking pages, webhooks). */
export const IS_PUBLIC = "salon:isPublic";
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Validate a body/query with zod. Failure = 400 { error: { code: "VALIDATION_ERROR", fields: { path: [messages] } } }. */
export class ZodPipe<S extends ZodTypeAny> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const r = this.schema.safeParse(value ?? {});
    if (r.success) return r.data as z.infer<S>;
    const fields: Record<string, string[]> = {};
    for (const issue of r.error.issues) {
      const key = issue.path.length ? issue.path.join(".") : "_";
      (fields[key] ??= []).push(issue.message);
    }
    throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Some fields are invalid", fields });
  }
}
