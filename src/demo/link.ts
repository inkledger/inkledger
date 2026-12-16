// The static demo's transport: tRPC calls answered in the page from the recording (store.ts),
// never over the network. Changes are refused for now, with a message saying why.
import { TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import type { AppRouter } from "../../api/router";
import { answerFor } from "./store";

export const NOT_IN_DEMO = "Not available in the demo: try the full app in Codespaces.";

export const demoLink: TRPCLink<AppRouter> = () => ({ op }) =>
  observable((observer) => {
    const answer = op.type === "query" ? answerFor(op.path, op.input) : undefined;
    if (answer) {
      observer.next({ result: { type: "data", data: answer.output } });
      observer.complete();
    } else {
      if (op.type === "query") console.warn(`[demo] not recorded: ${op.path} ${JSON.stringify(op.input ?? null)}`);
      observer.error(TRPCClientError.from(new Error(NOT_IN_DEMO)));
    }
    return () => undefined;
  });
