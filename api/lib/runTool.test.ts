import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("running a tool for the backups", () => {
  it("gives its output, its error text on a failure, and takes extra exit codes as success", async () => {
    const { runTool } = await import("./runTool");
    expect(await runTool("/bin/sh", ["-c", "printf \"$X\""], { env: { ...process.env, X: "from env" } })).toBe("from env");
    await expect(runTool("/bin/sh", ["-c", "echo broken >&2; exit 3"])).rejects.toThrow("broken");
    await expect(runTool("/bin/sh", ["-c", "exit 4"])).rejects.toThrow("sh exited with 4");
    expect(await runTool("/bin/sh", ["-c", "exit 1"], { okCodes: [0, 1] })).toBe("");
  });

  it("makes a file only its owner reads, empty, from the first byte", async () => {
    const { privateFile } = await import("./runTool");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-private-"));
    const p = path.join(dir, "f");
    fs.writeFileSync(p, "old", { mode: 0o644 });
    fs.chmodSync(p, 0o644);
    privateFile(p);
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(p, "utf8")).toBe("");
    fs.rmSync(dir, { recursive: true });
  });
});
