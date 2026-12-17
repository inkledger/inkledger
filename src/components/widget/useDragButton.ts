import { useRef, type MouseEvent, type PointerEvent } from "react";
import { pressOrDrag } from "@/lib/pressOrDrag";
import { isNative, startWindowDrag } from "@/lib/native";

/**
 * A button that is also the window's handle (the pill's): a click acts, a press that moves drags the
 * window (`pressOrDrag`) and acts not. Its props, spread on the button.
 */
export function useDragButton(onPress: () => void) {
  const gesture = useRef(pressOrDrag()).current;
  return {
    onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
      gesture.down(e);
      // The moves past the button's edge count too (the pill is little more than the button).
      if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: PointerEvent<HTMLButtonElement>) => {
      if (gesture.move(e) && isNative()) void startWindowDrag().catch(() => undefined);
    },
    onPointerUp: () => gesture.end(),
    onPointerCancel: () => gesture.end(),
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      if (gesture.click(e.detail)) onPress();
    },
  };
}
