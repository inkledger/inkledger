// The static demo's transport: tRPC calls answered in the page, never over the network. Queries
// come from the recording (store.ts) with the visitor's changes on it (overlay.ts); the changes the
// demo takes are in mutations.ts, the others are refused with a message saying why.
import { TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { addDays, startOfDay } from "@contracts/time";
import { t } from "@contracts/i18n";
import type { AppRouter } from "../../api/router";
import { DemoRefusal, demoMutation, demoQuery } from "./mutations";
import type { DemoWorklog } from "./overlay";
import { answerFor } from "./store";


/** The visitor's worklogs on a day, as the day's list shows them (for the overlap check). */
function sameDay(started: Date): DemoWorklog[] {
  const from = startOfDay(started);
  const answer = answerFor("worklogs.list", { from: from.toISOString(), to: addDays(from, 1).toISOString() });
  return Array.isArray(answer?.output) ? (answer.output as DemoWorklog[]) : [];
}

function answer(op: { type: string; path: string; input: unknown }): { output: unknown } | undefined {
  if (op.type === "query") return answerFor(op.path, op.input) ?? demoQuery(op.path, op.input);
  if (op.type === "mutation") return demoMutation(op.path, op.input, sameDay);
  return undefined;
}

export const demoLink: TRPCLink<AppRouter> = () => ({ op }) =>
  observable((observer) => {
    try {
      const found = answer(op);
      if (found) {
        observer.next({ result: { type: "data", data: found.output } });
        observer.complete();
      } else {
        console.warn(`[demo] ${op.type === "query" ? "not recorded" : "not in the demo"}: ${op.path} ${JSON.stringify(op.input ?? null)}`);
        observer.error(TRPCClientError.from(new Error(t("ui.demo.notInDemo"))));
      }
    } catch (e) {
      // A refusal is the demo's answer (an overlap); anything else is the demo's own fault: said loud.
      if (!(e instanceof DemoRefusal)) console.error(`[demo] failed: ${op.path}`, e);
      observer.error(TRPCClientError.from(e instanceof DemoRefusal ? e : new Error(t("ui.demo.notInDemo"))));
    }
    return () => undefined;
  });
