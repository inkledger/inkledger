// scripts/docker-update.mjs's cluster modes, their pure parts: what is pending, the careful default
// until migrations are classified, nginx's upstream for a colour, the arguments.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SingleUpdateStep } from "../scripts/docker-cluster-plan.mjs";
import { canarySwitchNote, clusterFlag, colourOf, otherColour, parseArgs, migrationVerdict, parseDotEnv, setsHttpsPublicUrl, singleUpdateSteps, upstreamConf } from "../scripts/docker-cluster-plan.mjs";

describe("docker-update --cluster", () => {
  it("the new image's own report decides: compatible only when every pending migration is, and nothing else would change", () => {
    const report = (db: Record<string, unknown>) => ({ migrations: [], db: { pending: [], skipped: [], changed: [], unknown: [], dataPending: [], ...db } });
    expect(migrationVerdict(report({})).verdict).toBe("compatible");
    expect(migrationVerdict(report({ pending: [{ tag: "0082_a", compat: "compatible" }] }))).toMatchObject({ verdict: "compatible", pending: ["0082_a"] });
    expect(migrationVerdict(report({ pending: [{ tag: "0082_a", compat: "compatible" }, { tag: "0083_b", compat: "breaking" }] }))).toMatchObject({ verdict: "breaking", pending: ["0082_a", "0083_b"] });
    expect(migrationVerdict(report({ pending: [{ tag: "0082_a", compat: "compatible" }] })).reason).not.toContain("0083");
    // A data step would run on start: the old version may not read what it writes.
    expect(migrationVerdict(report({ dataPending: ["fill-x"] })).verdict).toBe("breaking");
    // Rows the image doesn't know (an abandoned canary, a skipped or rewritten migration).
    for (const k of ["skipped", "changed", "unknown"]) expect(migrationVerdict(report({ [k]: [{ tag: "0081_x" }] })).verdict).toBe("breaking");
    // An image from before dataPending, or a report that can't be read.
    expect(migrationVerdict({ db: { pending: [] } }).verdict).toBe("breaking");
    expect(migrationVerdict(null).verdict).toBe("breaking");
    expect(migrationVerdict({ migrations: [] }).verdict).toBe("breaking");
    expect(migrationVerdict(report({ pending: [{ tag: 1 }] })).verdict).toBe("breaking");
  });

  it("the upstream names its colour, and the first start's file is blue's", () => {
    expect(colourOf(upstreamConf("green"))).toBe("green");
    expect(upstreamConf("green")).toContain("server inkledger-web-green:47823 resolve;");
    expect(colourOf("upstream web {}")).toBeNull();
    // Another HTTPS port (a test copy): the cookie's name carries it, the hash reads that one.
    expect(upstreamConf("blue", 8444)).toContain("hash $cookie_ikl_session_8444;");
    expect(upstreamConf("blue", 443)).toContain("hash $cookie_ikl_session;");
    // "consistent" with resolved servers spreads one session over every replica (nginx 1.31).
    expect(upstreamConf("blue", 443)).not.toMatch(/hash [^;]* consistent;/);
    // The plain-HTTP redirect keeps a port other than 443.
    expect(upstreamConf("blue", 443)).toContain("return 301 https://$host$request_uri;");
    expect(upstreamConf("blue", 8444)).toContain("return 301 https://$host:8444$request_uri;");
    // The redirect answers the server's own name only (the default server drops the others).
    expect(upstreamConf("blue")).toContain("include /etc/nginx/state/server_name.conf;");
    expect(otherColour("blue")).toBe("green");
    expect(readFileSync(path.resolve(__dirname, "../deploy/nginx/upstream.conf"), "utf8")).toBe(upstreamConf("blue"));
  });

  it("arguments: the old flags, one mode at a time, a commit or off for the canary", () => {
    expect(parseArgs(["--dry-run", "--no-backup"])).toMatchObject({ dry: true, noBackup: true, cluster: false, canary: null, restore: null });
    expect(parseArgs(["--cluster", "--rehearse-rollback"])).toMatchObject({ cluster: true, rehearse: true });
    expect(parseArgs(["--canary", "0fef6783"]).canary).toBe("0fef6783");
    expect(parseArgs(["--canary", "off"]).canary).toBe("off");
    expect(parseArgs(["--restore", "/backups/x.dump"]).restore).toBe("/backups/x.dump");
    expect(parseArgs(["--cluster", "--restore", "/backups/x.dump", "--yes"])).toMatchObject({ cluster: true, yes: true });
    expect(() => parseArgs(["--canary", "main"])).toThrow();
    expect(() => parseArgs(["--canary"])).toThrow();
    expect(() => parseArgs(["--restore", "--cluster"])).toThrow();
    expect(() => parseArgs(["--canary", "0fef6783", "--restore", "x"])).toThrow();
    expect(() => parseArgs(["--canary", "0fef6783", "--rehearse-rollback"])).toThrow();
    expect(parseArgs(["--restore", "x", "--stay-stopped"]).stayStopped).toBe(true);
    expect(() => parseArgs(["--cluster", "--stay-stopped"])).toThrow();
    expect(parseArgs(["--restore", "x"]).keepOff).toBeNull();
    expect(parseArgs(["--restore", "x", "--keep-off", "Ann,bob"]).keepOff).toEqual(["ann", "bob"]);
    expect(parseArgs(["--restore", "x", "--keep-off", "none"]).keepOff).toEqual([]);
    expect(() => parseArgs(["--restore", "x", "--keep-off"])).toThrow();
    expect(() => parseArgs(["--cluster", "--keep-off", "ann"])).toThrow();
    // A typo never falls back to the single stack's update.
    expect(() => parseArgs(["--clustr"])).toThrow();
  });

  it("INKLEDGER_CLUSTER is unset, 0 or 1, nothing else", () => {
    expect(clusterFlag(undefined)).toBe(false);
    expect(clusterFlag("")).toBe(false);
    expect(clusterFlag("0")).toBe(false);
    expect(clusterFlag("1")).toBe(true);
    expect(() => clusterFlag("true")).toThrow();
    expect(() => clusterFlag(" 1")).toThrow();
  });

  it("reads compose's .env and the canary's PUBLIC_URL", () => {
    expect(parseDotEnv("# c\nWEB_REPLICAS=3\nexport INKLEDGER_HTTPS_PORT='8444'\nX=\"a b\"\nY=v # note\nbad line")).toEqual({ WEB_REPLICAS: "3", INKLEDGER_HTTPS_PORT: "8444", X: "a b", Y: "v" });
    expect(setsHttpsPublicUrl("PUBLIC_URL=https://time.example.com:8443\n")).toBe(true);
    expect(setsHttpsPublicUrl("PUBLIC_URL=http://time.example.com:8443")).toBe(false);
    expect(setsHttpsPublicUrl("# PUBLIC_URL=https://x\n")).toBe(false);
  });

  it("a canary redeployed while switched off in the app: said, with where to turn it on; on or never set: nothing", () => {
    expect(canarySwitchNote("false\n")).toMatch(/switched OFF.*\/cluster/);
    expect(canarySwitchNote("true")).toBeNull();
    expect(canarySwitchNote("")).toBeNull();
    expect(canarySwitchNote(undefined)).toBeNull();
  });
});

describe("docker-update (single stack)", () => {
  it("builds first, then stops the app and dumps it right before the swap: no write after the dump is lost or sent twice by a rollback", () => {
    const steps = singleUpdateSteps({ backup: true });
    const at = (s: SingleUpdateStep) => steps.indexOf(s);
    expect(at("dump")).toBeGreaterThan(at("build"));
    expect(at("stop-app")).toBeGreaterThan(at("build"));
    expect(at("dump")).toBeGreaterThan(at("stop-app"));
    expect(at("swap")).toBe(at("dump") + 1);
    expect(steps).toEqual(["keep-previous", "build", "stop-app", "dump", "swap"]);
  });

  it("--no-backup: no dump and no stop ahead of the swap", () => {
    expect(singleUpdateSteps({ backup: false })).toEqual(["keep-previous", "build", "swap"]);
  });
});
