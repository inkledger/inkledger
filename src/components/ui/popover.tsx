"use client";

import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { cn } from "@/lib/utils";
import { surface } from "@/components/app/surface";

function Popover({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

/**
 * The focus already went somewhere else once the content left (Radix gives it back to the trigger
 * a timeout later): a slow machine runs that timeout after the next click, and taking the focus
 * from what was just opened would close it (Layout on the Desk, picked right after an issue).
 * Not the page nor what holds the trigger (a Dialog takes the focus of a child removed): the
 * trigger gets it back then, as it does when the trigger isn't known.
 */
function focusMovedOn(trigger: Element | null) {
  const active = document.activeElement;
  return trigger !== null && trigger.isConnected && active !== null && active !== document.body && !active.contains(trigger);
}

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  container,
  onCloseAutoFocus,
  ref,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & {
  /** Portal target: inside a Dialog, its content (scroll lock and focus trap). */
  container?: HTMLElement | null;
}) {
  // The trigger, while it names the open content (aria-controls): where the focus goes back.
  const trigger = React.useRef<Element | null>(null);
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        {...surface("menu", { elevation: 2 })}
        align={align}
        sideOffset={sideOffset}
        ref={node => {
          if (node) trigger.current = node.id ? document.querySelector(`[aria-controls="${CSS.escape(node.id)}"]`) : null;
          if (typeof ref === "function") ref(node);
          else if (ref) ref.current = node;
        }}
        onCloseAutoFocus={event => {
          onCloseAutoFocus?.(event);
          if (!event.defaultPrevented && focusMovedOn(trigger.current)) event.preventDefault();
        }}
        className={cn(
          "bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-72 origin-[var(--radix-popover-content-transform-origin)] rounded-xl border p-4 shadow-lg outline-clear",
          className
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

function PopoverAnchor({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />;
}

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
