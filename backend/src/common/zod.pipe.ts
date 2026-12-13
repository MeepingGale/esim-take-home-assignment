import { BadRequestException, type PipeTransform } from "@nestjs/common";
import type { ZodType } from "zod";

/** Parses a request value with a zod schema (stripping unknown keys); failure is HTTP 400 `{ error: "VALIDATION", details }`. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (!r.success) throw new BadRequestException({ error: "VALIDATION", details: r.error.issues });
    return r.data;
  }
}
