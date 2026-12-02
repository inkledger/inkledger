import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";
import { surface } from "@/components/app/surface";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-body-sm font-medium press disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-clear focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
  {
    variants: {
      variant: {
        default:
          "bg-action text-action-foreground shadow-xs hover:bg-action/90 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none",
        destructive:
          "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
        outline:
          "border [--bw:1px] bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        // A part of a connected group (§4.6): a quiet fill of its own, so the gap between parts shows.
        tonal: "bg-muted/70 text-foreground hover:bg-accent hover:text-accent-foreground disabled:text-muted-foreground disabled:opacity-100",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        // A text link has no box: no side padding (pad-optical is for labels in a box).
        link: "text-primary-strong underline-offset-4 hover:underline px-0!",
      },
      size: {
        // Text buttons too: a 44 px tall tap on a touch screen, the look unchanged.
        // Optical padding (docs/design-system.md §4.5): the sides match the space above the cap height, an
        // icon at an end sits as far from the edge as from the top (pad-optical, icon-lead read --h).
        default: "[--h:var(--control-h)] h-(--h) pad-optical icon-lead relative coarse:after:absolute coarse:after:inset-x-0 coarse:after:top-1/2 coarse:after:h-touch coarse:after:-translate-y-1/2 coarse:after:content-['']",
        sm: "[--h:calc(var(--spacing)*8)] h-(--h) rounded-md gap-1.5 pad-optical icon-lead relative coarse:after:absolute coarse:after:inset-x-0 coarse:after:top-1/2 coarse:after:h-touch coarse:after:-translate-y-1/2 coarse:after:content-['']",
        lg: "[--h:calc(var(--spacing)*10)] h-(--h) rounded-md pad-optical icon-lead relative coarse:after:absolute coarse:after:inset-x-0 coarse:after:top-1/2 coarse:after:h-touch coarse:after:-translate-y-1/2 coarse:after:content-['']",
        // A 44 px tap on a touch screen around the same icon (no layout change).
        icon: "[--h:var(--control-h)] size-control relative coarse:after:absolute coarse:after:left-1/2 coarse:after:top-1/2 coarse:after:size-touch coarse:after:-translate-x-1/2 coarse:after:-translate-y-1/2 coarse:after:content-['']",
        "icon-sm": "[--h:calc(var(--spacing)*8)] size-8 relative coarse:after:absolute coarse:after:left-1/2 coarse:after:top-1/2 coarse:after:size-touch coarse:after:-translate-x-1/2 coarse:after:-translate-y-1/2 coarse:after:content-['']",
        "icon-lg": "[--h:calc(var(--spacing)*10)] size-10 relative coarse:after:absolute coarse:after:left-1/2 coarse:after:top-1/2 coarse:after:size-touch coarse:after:-translate-x-1/2 coarse:after:-translate-y-1/2 coarse:after:content-['']",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      {...surface("control", { on: variant === "default" || variant === "outline" || variant === "destructive" || variant === "tonal" })}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
