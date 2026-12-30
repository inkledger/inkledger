import type { ReactNode } from "react";
import type { Tone } from "@/lib/jira";
import { Dot } from "@/components/app/Chip";
import { cn } from "@/lib/utils";

/** Something to know before going on, in words, with a dot of its tone centred on the first line (never by colour alone). */
export function DotNote({ tone = "warning", role, className, children }: { tone?: Tone; role?: "status"; className?: string; children: ReactNode }) {
  return (
    <p role={role} className={cn("flex items-start gap-2 text-body-sm", className)}>
      <span className="icon-first-line">
        <Dot tone={tone} />
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}
