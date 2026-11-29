// How often one person may do a chat thing (in memory, one process: inkledger runs one). A burst
// past the limit is refused with a clear message, never queued.
import { TRPCError } from "@trpc/server";
import { CHAT_TYPING_EVERY_MS } from "@contracts/chat";
import { t } from "@contracts/i18n";
import { createRateLimiter } from "../lib/security";

/** Messages per person: a person writes, a script floods. */
export const SEND_PER_MINUTE = 30;
/** Uploads per person per minute. */
export const UPLOADS_PER_MINUTE = 20;

/** Per user (typing: per user and thread); named, so refusals show in /api/metrics (typing only dedupes: not counted). */
export const CHAT_LIMITS = {
  send: createRateLimiter(SEND_PER_MINUTE, 60_000, { name: "chat_send" }),
  upload: createRateLimiter(UPLOADS_PER_MINUTE, 60_000, { name: "chat_upload" }),
  // Faster than this only repeats what the others already show.
  typing: createRateLimiter(1, CHAT_TYPING_EVERY_MS - 200, { name: "chat_typing", quiet: true }),
};

type Limiter = ReturnType<typeof createRateLimiter>;

/** True when this one fits (and counts it). */
export function fits(limiter: Limiter, key: string): boolean {
  return limiter.hit(key) === 0;
}

/** Refused with "slow down" past the limit. */
export function throttle(limiter: Limiter, key: string): void {
  if (!fits(limiter, key)) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: t("server.chat.slowDown") });
}

/** The key a person's typing in a thread is counted under. */
export const typingKey = (userId: number, threadId: number) => `${userId}:${threadId}`;

/** Test helper: forget every window. */
export function resetChatLimits(): void {
  for (const limiter of Object.values(CHAT_LIMITS)) limiter.clear();
}
