import { afterAll, describe, expect, it, vi } from "vitest";

/** Just enough of a DOM node: what it holds, by reference. */
class FakeNode {
  private readonly children: FakeNode[];
  constructor(children: FakeNode[] = []) {
    this.children = children;
  }
  contains(other: FakeNode): boolean {
    return other === this || this.children.some(child => child.contains(other));
  }
}
vi.stubGlobal("Node", FakeNode);
afterAll(() => void vi.unstubAllGlobals());

const { leftElement } = await import("./dom");

describe("a drag leaving a drop zone", () => {
  const child = new FakeNode();
  const zone = new FakeNode([child]);
  const leave = (relatedTarget: FakeNode | null) => leftElement({ currentTarget: zone, relatedTarget } as unknown as Parameters<typeof leftElement>[0]);

  // Crossing a row or an icon inside the zone fired dragleave on it: the highlight blinked.
  it("into one of the zone's own children has not left it", () => {
    expect(leave(child)).toBe(false);
  });

  it("out of the zone, or out of the window, has", () => {
    expect(leave(new FakeNode())).toBe(true);
    expect(leave(null)).toBe(true);
  });
});
