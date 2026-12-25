import type { z } from "zod";

/**
 * Deletes from `value`, in place, the keys `schema` rejects as unrecognized: a newer server writes record fields an
 * older one does not declare, and one such key would fail the whole reply. True when something was removed.
 */
export function dropUnknownKeys(schema: z.ZodType, value: unknown): boolean {
  let dropped = false;
  for (const issue of schema.safeParse(value).error?.issues ?? []) {
    if (issue.code !== "unrecognized_keys") continue;
    let target = value as any;
    for (const step of issue.path) target = target[step];
    for (const key of issue.keys) delete target[key];
    dropped = true;
  }
  return dropped;
}
