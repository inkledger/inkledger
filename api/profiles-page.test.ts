import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// The bundled page's own function, as the page has it.
const page = readFileSync(join(import.meta.dirname, "../src-tauri/ui/index.html"), "utf8");
const source = /const normalize = (raw => \{[\s\S]*?\n {6}\});/.exec(page)?.[1] ?? "";
const normalize = runInNewContext(`(${source})`) as (raw: string) => string;

// The same rule as the app's own parse_server (src-tauri/src/lib.rs, normalizes_server_addresses).
describe("the app's servers page", () => {
  it.each([
    ["mac.tail1234.ts.net", "https://mac.tail1234.ts.net"],
    ["192.168.1.20:47843", "https://192.168.1.20:47843"],
    ["my-mac.local:47843", "https://my-mac.local:47843"],
    ["localhost:3000", "http://localhost:3000"],
    [" 127.0.0.1:47823/board ", "http://127.0.0.1:47823/board"],
    ["[::1]:3000", "http://[::1]:3000"],
    ["http://192.168.1.20:3000", "http://192.168.1.20:3000"],
  ])("opens %s as %s", (typed, url) => {
    expect(normalize(typed)).toBe(url);
  });
});
