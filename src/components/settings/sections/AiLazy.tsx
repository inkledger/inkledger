import { lazyPart } from "@/components/app/lazyPart";

/** Settings › AI: its code only once the category is opened (while it comes, the part says it is busy). */
const AiSection = lazyPart(() => import("./Ai").then(m => m.default));

export function AiSectionLazy() {
  return <AiSection />;
}
