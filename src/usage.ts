import type { Usage } from "./backends/types.ts";
import { tokenFields } from "./run-schemas.ts";

/** The sum per field; a field neither side observed stays absent, so nothing becomes a false zero. */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a && !b) return undefined;
  const sum: Usage = {};
  for (const key of tokenFields) {
    const seen = [a?.[key], b?.[key]].filter((value): value is number => Number.isFinite(value));
    if (seen.length) sum[key] = seen.reduce((total, value) => total + value);
  }
  return sum;
}
