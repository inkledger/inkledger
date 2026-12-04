// A structured answer checked the same way whoever wrote it: JSON, then the schema.
import type { z } from "zod";
import { AiError } from "./types";

/** The answer parsed and validated against `schema`; anything else is a "bad" answer, never retried. */
export function checkedAnswer<T>(schema: z.ZodType<T>, content: string, provider: "local" | "claude" = "local"): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new AiError("bad", "the answer is not JSON", provider);
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) throw new AiError("bad", "the answer doesn't match the schema", provider);
  return checked.data;
}
