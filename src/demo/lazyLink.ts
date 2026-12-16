// The demo's link, loaded only by the demo's build: the app's build never calls this, so
// neither it nor the demo's code ends up in the app's bundle (checked by scripts/check-demo-free.mjs).
import type { TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import type { AppRouter } from "../../api/router";

export function lazyDemoLink(): TRPCLink<AppRouter> {
  return (runtime) => {
    const link = import("./link").then((m) => m.demoLink(runtime));
    return ({ op, next }) =>
      observable((observer) => {
        let stop = () => undefined as void;
        let stopped = false;
        void link.then((l) => {
          if (stopped) return;
          const sub = l({ op, next }).subscribe(observer);
          stop = () => sub.unsubscribe();
        });
        return () => {
          stopped = true;
          stop();
        };
      });
  };
}
