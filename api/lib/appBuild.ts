import fs from "node:fs";
import path from "node:path";
import superjson from "superjson";
import { TRPC_ERROR_CODES_BY_KEY } from "@trpc/server/rpc";
import { APP_BUILD_CHANGED, APP_BUILD_HEADER, APP_BUILD_META } from "@contracts/appBuild";
import { env } from "./env";

let cached: string | null | undefined;

/**
 * This server's build: APP_BUILD when set (tests), else the one written in
 * the built page; none in development (the dev server rebuilds as it goes).
 */
export function serverBuild(): string | null {
  if (process.env.APP_BUILD) return process.env.APP_BUILD;
  if (cached !== undefined) return cached;
  cached = null;
  if (env.isProduction) {
    try {
      const html = fs.readFileSync(path.resolve(import.meta.dirname, "../dist/public/index.html"), "utf8");
      cached = new RegExp(`<meta name="${APP_BUILD_META}" content="([^"]+)"`).exec(html)?.[1] ?? null;
    } catch {
      // no built page (tests, a bare API): no check
    }
  }
  return cached;
}

/**
 * A page from an older build talks to an API it doesn't know: the answer that tells it to reload, as
 * tRPC says an error (one for every call of a batch); null when the builds match, or either is unknown
 * (older apps, development). Given before any procedure is looked up: one it still calls may be gone.
 */
export function staleBuildAnswer(req: Request): Response | null {
  const theirs = req.headers.get(APP_BUILD_HEADER);
  const ours = serverBuild();
  if (!theirs || !ours || theirs === ours) return null;
  const error = { message: APP_BUILD_CHANGED, code: TRPC_ERROR_CODES_BY_KEY.CONFLICT, data: { code: "CONFLICT", httpStatus: 409 } };
  return Response.json({ error: superjson.serialize(error) }, { status: 409 });
}
