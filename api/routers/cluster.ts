import { z } from "zod";
import { createRouter, permProcedure } from "../middleware";
import { clusterSnapshot, processCount } from "../cluster/snapshot";
import { CANARY_KEY, setCanaryEnabled } from "../cluster/canary";

/** The Cluster page (manageServer): the processes on this database, their jobs, the schema, the canary's switch. */
export const clusterRouter = createRouter({
  status: permProcedure("manageServer").query(() => clusterSnapshot()),

  /** How many processes beat, and how many went silent: Settings' summary line, without the whole read. */
  summary: permProcedure("manageServer").query(() => processCount()),

  /**
   * The canary's light switch: off, it keeps running but answers every page with a link to
   * production (api/cluster/canary.ts). What it runs is changed by the deploy script alone.
   */
  setCanary: permProcedure("manageServer")
    .input(z.strictObject({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await setCanaryEnabled(input.enabled);
      ctx.audit.set({ target: { type: "server", id: CANARY_KEY }, after: { enabled: input.enabled } });
      return { enabled: input.enabled };
    }),
});
