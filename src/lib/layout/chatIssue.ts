import { REGION_REM } from "./regions";
import { splitBounds, type SplitBounds } from "./split";

/**
 * The Chat tab with the chat's issue open beside the conversation (docs/work/issue-chat.md): where the issue
 * goes for the room there is, in rem so that density moves it. Pure, so the rules are tested without a browser.
 *
 * - The list, the conversation and the issue side by side from a region of `CHAT_THREE_REM`: the chat's track
 *   beside the list grows to hold both of its panes (`chatTrackMin`).
 * - Narrower, the list yields and the chat is shown alone (as below `xl`, where it is anyway): the issue beside
 *   the conversation while both keep their least width (`CHAT_SIDE_REM`), else over the chat, full screen.
 */

/** The conversation's least width beside the issue. */
export const CHAT_CONVERSATION_MIN_REM = 22;
/** The issue's least width beside the conversation. */
export const CHAT_ISSUE_MIN_REM = 24;
/** From this width the issue fits beside the conversation. */
export const CHAT_SIDE_REM = CHAT_CONVERSATION_MIN_REM + CHAT_ISSUE_MIN_REM;
/** From this width the list stays beside the conversation and the issue (each about half of a 60% track). */
export const CHAT_THREE_REM = 110;
/** The chat's track beside the list, as before the issue: 380 px. */
export const CHAT_TRACK_MIN_PX = 380;

export type ChatIssuePlacement = "side" | "over";

/** Where the issue opens in a Chat tab region `width` px wide, with the root font at `remPx`. */
export function chatIssuePlacement(width: number, remPx: number): ChatIssuePlacement {
  const rem = width / (remPx > 0 ? remPx : 16);
  return rem >= CHAT_SIDE_REM ? "side" : "over";
}

/**
 * Whether the list stays beside the chat in a region `width` px wide: from `xl` (80rem) as ever, from
 * `CHAT_THREE_REM` while the issue is beside the conversation (else the list yields: thread and issue first).
 */
export function chatListBeside(width: number, remPx: number, issueBeside: boolean): boolean {
  const rem = width / (remPx > 0 ? remPx : 16);
  return rem >= (issueBeside ? CHAT_THREE_REM : REGION_REM.xl);
}

/** The chat track's least width beside the list (px): both panes' least widths while the issue is beside it. */
export function chatTrackMin(remPx: number, issueBeside: boolean): number {
  return issueBeside ? Math.max(CHAT_TRACK_MIN_PX, Math.round(CHAT_SIDE_REM * remPx)) : CHAT_TRACK_MIN_PX;
}

/** The issue pane's limits in a chat `container` px wide: the conversation keeps its least width. */
export function chatIssueBounds({ container, viewport, remPx }: { container: number; viewport: number; remPx: number }): SplitBounds {
  return splitBounds({ container, viewport, paneMin: Math.round(CHAT_ISSUE_MIN_REM * remPx), mainMin: Math.round(CHAT_CONVERSATION_MIN_REM * remPx), viewportShare: 0.7 });
}
