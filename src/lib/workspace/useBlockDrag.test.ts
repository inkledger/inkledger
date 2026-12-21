import { describe, expect, it } from "vitest";
import { createElement, type KeyboardEvent, type PointerEvent, type FocusEvent } from "react";
import { renderToString } from "react-dom/server";
import { useBlockDrag } from "./useBlockDrag";

type Said = { what: string; anchorId: string | null };

/** The hook's handlers, taken from one drawing, and what it announced. */
function handlers() {
  const said: Said[] = [];
  let out: ReturnType<typeof useBlockDrag> | undefined;
  function Probe() {
    out = useBlockDrag({
      root: { current: null },
      areas: [{ areaId: "main", axis: "column" }],
      countIn: () => 2,
      indexOf: () => 0,
      onDrop: () => undefined,
      announce: (drag, what) => said.push({ what, anchorId: drag?.anchorId ?? null }),
    });
    return null;
  }
  renderToString(createElement(Probe));
  return { h: out!, said };
}

const key = (k: string) => ({ key: k, preventDefault: () => undefined }) as unknown as KeyboardEvent<HTMLElement>;
const press = () => ({ button: 0, pointerId: 1, clientX: 0, clientY: 0, currentTarget: { closest: () => null, setPointerCapture: () => undefined } }) as unknown as PointerEvent<HTMLElement>;
const blur = {} as FocusEvent<HTMLElement>;

describe("a block picked up with the keyboard", () => {
  it("is put back when focus leaves its handle", () => {
    const { h, said } = handlers();
    h.onKeyDown(key(" "), "a", "main");
    h.onHandleBlur(blur, "a");
    expect(said).toEqual([{ what: "picked", anchorId: "a" }, { what: "cancelled", anchorId: "a" }]);
  });

  it("is put back when a pointer presses a handle, which then moves as usual", () => {
    const { h, said } = handlers();
    h.onKeyDown(key("Enter"), "a", "main");
    h.onPointerDown(press(), "b", "main");
    expect(said).toEqual([{ what: "picked", anchorId: "a" }, { what: "cancelled", anchorId: "a" }]);
    // Nothing held any more: the keyboard picks up again.
    h.onKeyDown(key(" "), "b", "main");
    expect(said.at(-1)).toEqual({ what: "picked", anchorId: "b" });
  });
});
