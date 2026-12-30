// The five tools' reading side (docs/work/reference-code.md): what app.ts asks for each repository, and
// how the answers become one. Built once: what a commit leaves out is looked for once for each.
import type { CodeCall } from "../tools";
import type { CodeTools } from "./app";
import { EACH, LINE_COST } from "./budget";
import { compose } from "./compose";
import { glob, grep, read } from "./files";
import { NOTHING_MISSING, ToolError, type Found, type Missing } from "./found";
import { isHeavy, readGit } from "./gitArgs";
import { git, written } from "./history";
import type { Place } from "./library";
import { createMissing } from "./missing";
import type { UnitResult } from "./readings";

function charsOf(f: Found): number {
  switch (f.kind) {
    case "files":
      return f.files.reduce((n, x) => n + EACH + x.path.length + x.lines.reduce((m, l) => m + l.text.length + LINE_COST, 0), 0);
    case "read":
      return f.files.reduce((n, x) => n + x.text((rel) => rel).length, 0);
    case "commits":
      return f.commits.reduce((n, c) => n + EACH + c.head.length + c.body.length, 0);
    case "authors":
      return f.authors.reduce((n, a) => n + EACH + a.name.length + a.subjects.reduce((m, s) => m + s.length + LINE_COST, 0), 0);
    case "count":
      return 0;
    case "text":
      return f.text((rel) => rel).length;
  }
}

function find(place: Place, call: CodeCall, missing: Missing, signal: AbortSignal): Promise<Found> {
  switch (call.tool) {
    case "glob":
      return glob(place, call.args, missing, signal);
    case "grep":
      return grep(place, call.args, missing, signal);
    case "read":
      return read(place, call.args, missing, signal);
    case "git":
      return git(place, readGit(call.args.command), missing, signal);
  }
}

export function createCodeTools(): CodeTools {
  const missingOf = createMissing();
  return {
    async run(place, call, signal): Promise<UnitResult> {
      try {
        const missing = await missingOf(place);
        signal.throwIfAborted();
        const found = await find(place, call, missing, signal);
        return { text: "", error: false, found, chars: charsOf(found) };
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        const found: Found = { kind: "text", text: e.said, notes: [], missing: NOTHING_MISSING };
        return { text: "", error: true, found, chars: charsOf(found) };
      }
    },
    compose,
    weight(call) {
      if (call.tool !== "git") return "short";
      try {
        return isHeavy(readGit(call.args.command)) ? "heavy" : "short";
      } catch {
        // Refused before anything is read.
        return "short";
      }
    },
    passes(call) {
      if (call.tool !== "git") return 1;
      try {
        const { search } = readGit(call.args.command);
        return search ? written(search.text).length : 1;
      } catch {
        return 1;
      }
    },
  };
}
