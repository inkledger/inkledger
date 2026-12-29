// What the caller's own agents read of the server's repositories (docs/work/reference-code.md): the
// ones an administrator opened to their role or team, and whether they want them at all (a developer
// on their own checkout turns them off). Anyone signed in: nothing here runs a model.
import { z } from "zod";
import type { CodeSources } from "@contracts/code";
import { setReadsRepositories } from "../code/access";
import { sourcesOf } from "../code/read";
import { record } from "../lib/audit";
import { createRouter, protectedProcedure } from "../middleware";

export const codeRouter = createRouter({
  mine: protectedProcedure.query(({ ctx }): Promise<CodeSources> => sourcesOf(ctx.user)),

  setMine: protectedProcedure.input(z.strictObject({ on: z.boolean() })).mutation(async ({ ctx, input }) => {
    await setReadsRepositories(ctx.user.id, input.on);
    await record(ctx, "code.setMine", { target: { type: "user", id: ctx.user.id, ownerUserId: ctx.user.id }, after: { on: input.on } });
    return { on: input.on };
  }),
});
