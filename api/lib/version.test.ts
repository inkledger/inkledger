import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findPackage, minClientOf, serverVersion, versionInfo } from "./version";

const ROOT = path.join(import.meta.dirname, "../..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };

describe("the server's version", () => {
  afterEach(() => {
    delete process.env.INKLEDGER_RELEASED;
  });

  it("is package.json's, from the sources (api/lib) and from the built server (dist/)", () => {
    expect(serverVersion()).toBe(pkg.version);
    expect(findPackage(path.join(ROOT, "api/lib")).version).toBe(pkg.version);
    // The image: /app/dist/boot.js beside /app/package.json.
    const app = fs.mkdtempSync(path.join(os.tmpdir(), "ikl-version-"));
    try {
      fs.mkdirSync(path.join(app, "dist"));
      fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "inkledger", version: "9.8.7" }));
      expect(findPackage(path.join(app, "dist")).version).toBe("9.8.7");
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  it("the minimum app versions fall back to x.y.0 when missing, unreadable or above the server", () => {
    expect(minClientOf({}, "0.3.4")).toEqual({ desktop: "0.3.0", android: "0.3.0" });
    expect(minClientOf({ inkledger: { minClient: { desktop: "0.3.2", android: "nope" } } }, "0.3.4")).toEqual({ desktop: "0.3.2", android: "0.3.0" });
    expect(minClientOf({ inkledger: { minClient: { desktop: "0.4.0", android: "0.3.4" } } }, "0.3.4")).toEqual({ desktop: "0.3.0", android: "0.3.4" });
  });

  it("is a release only when the image was built from a tag", () => {
    expect(versionInfo()).toMatchObject({ version: pkg.version, released: false, releaseUrl: null });
    process.env.INKLEDGER_RELEASED = "1";
    expect(versionInfo()).toMatchObject({ released: true, releaseUrl: `https://github.com/inkledger/inkledger/releases/tag/v${pkg.version}` });
  });
});
