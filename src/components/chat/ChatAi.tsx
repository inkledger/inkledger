import { Bot } from "lucide-react";
import { cn } from "@/lib/utils";

/** The AI's mark beside the lines it wrote in older chats: the same size and shape as a person's avatar, never their initials. */
export function AiAvatar({ className }: { className?: string }) {
  return (
    <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-soft text-primary-strong", className)} aria-hidden>
      <Bot className="h-4 w-4" />
    </span>
  );
}
