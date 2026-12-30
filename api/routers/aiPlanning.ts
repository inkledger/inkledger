// The analyses of an issue made before 0.3.7, read only: the newest, the earlier versions, and
// whether the issue changed since. Anyone with useAi who sees the issue in their own catalogue
// reads them, whatever their AI policy and the server's switch say: nothing calls a model.
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { AiPlanningState } from "@contracts/aiPlanning";
import { t as tr } from "@contracts/i18n";
import { createRouter, permProcedure } from "../middleware";
import { issueConnection } from "../providers/connections";
import { issueKeyInput } from "../lib/inputs";
import { analysisView, anchorOf, doneRunsOf, issueRowOf, requesterNames } from "../ai/planning/store";

export const aiPlanningRouter = createRouter({
  // Empty: there are no runs to list any more. Kept while Settings › AI › Repositories still refreshes it.
  runs: permProcedure("manageServer").query((): never[] => []),

  get: permProcedure("useAi")
    .input(z.strictObject({ issueKey: issueKeyInput, connectionId: z.number().int().positive().optional() }))
    .query(async ({ ctx, input }): Promise<AiPlanningState> => {
      const conn = await issueConnection(ctx.user.id, input.issueKey, input.connectionId);
      const row = await issueRowOf(ctx.user.id, conn.id, input.issueKey);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: tr("server.issues.notFound") });
      const runs = await doneRunsOf(anchorOf(conn, row.remoteId));
      const names = await requesterNames(runs);
      const readable = runs.flatMap((run) => {
        const view = analysisView(run, names);
        return view ? [{ run, view }] : [];
      });
      const [first, ...earlier] = readable;
      const seenAt = first?.run.sourceUpdatedAt?.getTime() ?? null;
      return {
        current: first?.view ?? null,
        earlier: earlier.map((r) => r.view),
        changedSince: seenAt !== null && row.remoteUpdatedAt !== null && row.remoteUpdatedAt > seenAt,
      };
    }),
});
