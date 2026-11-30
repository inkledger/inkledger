import { describe, expect, it } from "vitest";
import { CHAT_TRACK_MIN_PX, chatIssueBounds, chatIssuePlacement, chatListBeside, chatTrackMin } from "./chatIssue";

describe("chat issue layout", () => {
  it("opens the issue beside the conversation when both keep their least width, else over it", () => {
    // Compact (14 px): 46rem = 644 px.
    expect(chatIssuePlacement(644, 14)).toBe("side");
    expect(chatIssuePlacement(643, 14)).toBe("over");
    // Comfortable (16 px): the same region is too narrow.
    expect(chatIssuePlacement(700, 16)).toBe("over");
    expect(chatIssuePlacement(736, 16)).toBe("side");
    // A phone, a wide desktop.
    expect(chatIssuePlacement(366, 14)).toBe("over");
    expect(chatIssuePlacement(1400, 16)).toBe("side");
    // Not measured yet: over (nothing drawn beside a chat not yet laid out).
    expect(chatIssuePlacement(0, 14)).toBe("over");
  });

  it("lets the list yield to the chat and its issue unless all three fit", () => {
    // Without the issue: beside the chat from xl (80rem), as ever.
    expect(chatListBeside(1120, 14, false)).toBe(true);
    expect(chatListBeside(1119, 14, false)).toBe(false);
    // With it: only from 110rem (1540 px compact, 1760 comfortable); a 1440 px window's region yields.
    expect(chatListBeside(1160, 14, true)).toBe(false);
    expect(chatListBeside(1540, 14, true)).toBe(true);
    expect(chatListBeside(1700, 16, true)).toBe(false);
    expect(chatListBeside(1760, 16, true)).toBe(true);
  });

  it("grows the chat's track beside the list to hold both panes", () => {
    expect(chatTrackMin(14, false)).toBe(CHAT_TRACK_MIN_PX);
    expect(chatTrackMin(14, true)).toBe(644);
    expect(chatTrackMin(16, true)).toBe(736);
    // The list (320 px) still fits beside it at the region's xl threshold (80rem), in both densities.
    expect(80 * 14 - chatTrackMin(14, true)).toBeGreaterThanOrEqual(320);
    expect(80 * 16 - chatTrackMin(16, true)).toBeGreaterThanOrEqual(320);
  });

  it("keeps the conversation's least width when the issue is dragged wider", () => {
    expect(chatIssueBounds({ container: 1000, viewport: 1440, remPx: 14 })).toEqual({ min: 336, max: 692 });
    // Narrow: the issue keeps its own least width.
    expect(chatIssueBounds({ container: 644, viewport: 1024, remPx: 14 })).toEqual({ min: 336, max: 336 });
  });
});
