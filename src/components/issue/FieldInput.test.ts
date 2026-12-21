import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { Field, Value } from "./FieldInput";

type Box = { checked: boolean; onCheckedChange: (on: boolean | "indeterminate") => void };
const boxes: Box[] = [];
// Each option's checkbox as drawn: whether it shows ticked, what a tick or untick sends.
vi.mock("@/components/ui/checkbox", () => ({ Checkbox: (p: Box) => (boxes.push(p), null) }));

const { FieldInput } = await import("./FieldInput");

const field = { id: "components", name: "Components", type: "multiChoice", required: true, options: [{ id: "a", name: "API" }, { id: "b", name: "Web" }] } as unknown as Field;

/** Draws the field holding `value`, ticks or unticks option `index`: the value it sent. */
function toggle(value: Value | undefined, index: number, on: boolean) {
  boxes.length = 0;
  const onChange = vi.fn();
  renderToString(createElement(FieldInput, { field, value, onChange, provider: "Jira" }));
  boxes[index].onCheckedChange(on);
  return onChange.mock.calls[0]?.[0] as Value | undefined;
}

describe("a multi-choice field", () => {
  it("adds and takes off options", () => {
    expect(toggle(undefined, 0, true)).toEqual(["a"]);
    expect(toggle(["a", "b"], 0, false)).toEqual(["b"]);
  });

  // Ticked and unticked again, a required field read as filled: the form let Create through.
  it("is empty again, not an empty list, once its last option is unticked", () => {
    expect(toggle(["a"], 0, false)).toBeUndefined();
  });
});
