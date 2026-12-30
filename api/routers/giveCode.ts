// What every way of giving access asks about code (docs/work/reference-code.md): a role, a team or an
// account's sign-in may open repositories, and only whoever reads them, or manages the server, hands that on.
import { TRPCError } from "@trpc/server";
import { t } from "@contracts/i18n";
import { mayGiveCode, type Account, type CodeOpeners, type Reader } from "../queries/accounts";

/** Refused, before anything is written, when these open a repository `me` doesn't read; `why`: how it is said. */
export async function assertMayGiveCode(me: Account, given: CodeOpeners, db?: Reader, why: "server.code.mayNotGive" | "server.sso.mapOpensCode" = "server.code.mayNotGive"): Promise<void> {
  if (!(await mayGiveCode(me, given, db))) throw new TRPCError({ code: "FORBIDDEN", message: t(why) });
}
