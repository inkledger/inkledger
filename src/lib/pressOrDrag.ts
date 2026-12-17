import { DRAG_SLOP } from "@/modules/hit";

/** What a press needs of a pointer event. */
type Pointer = { button: number; buttons: number; clientX: number; clientY: number };

/**
 * A control that is also a handle (the widget's pill, a button over most of its window): a press that
 * moves past DRAG_SLOP px moves the window instead (`move` says when, once), and the click its release may
 * make afterwards is swallowed; less is a click. A native drag can eat the release (Windows' move loop,
 * macOS' window drag), so the next press starts over. A click without a pointer (the keyboard's Enter or
 * Space, `detail` 0) always acts.
 */
export function pressOrDrag(slop = DRAG_SLOP) {
  let press: { x: number; y: number } | null = null;
  let dragged = false;
  return {
    down(e: Pointer): void {
      dragged = false;
      press = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
    },
    /** True once, when the press becomes a drag: the window's drag starts then. */
    move(e: Pointer): boolean {
      if (!press) return false;
      // The primary button went up where the control never heard it: no press any more.
      if ((e.buttons & 1) === 0) {
        press = null;
        return false;
      }
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= slop) return false;
      press = null;
      dragged = true;
      return true;
    },
    /** The pointer went up or was taken away (pointerup, pointercancel). */
    end(): void {
      press = null;
    },
    /** Whether a click acts: not the one that ends a drag. */
    click(detail: number): boolean {
      if (detail === 0) return true;
      const was = dragged;
      dragged = false;
      return !was;
    },
  };
}
