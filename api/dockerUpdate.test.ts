// scripts/docker-update.mjs's cluster modes, their pure parts: what is pending, the careful default
// until migrations are classified, nginx's upstream for a colour, the arguments.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clusterFlag, colourOf, otherColour, parseArgs, parseDotEnv, pendingMigrations, pendingMigrationsCompat, setsHttpsPublicUrl, upstreamConf } from "../scripts/docker-cluster-plan.mjs";

const journal = { entries: [{ tag: "0000_baseline", when: 100 }, { tag: "0001_next", when: 200 }, { tag: "0002_last", when: 300 }] };

describe("docker-update --cluster", () => {
  it("pending migrations are those after the newest applied, null when the journal can't be read", () => {
    expect(pendingMigrations(journal, 300)).toEqual([]);
    expect(pendingMigrations(journal, 100)).toEqual(["0001_next", "0002_last"]);
    expect(pendingMigrations(journal, 0)).toHaveLength(3);
    expect(pendingMigrations(null, 0)).toBeNull();
    expect(pendingMigrations({ entries: [{ tag: "x" }] }, 0)).toBeNull();
  });

  it("only nothing pending is compatible until migrations are classified; unknown is breaking", () => {
    expect(pendingMigrationsCompat([]).verdict).toBe("compatible");
    expect(pendingMigrationsCompat(["0001_next"])).toMatchObject({ verdict: "breaking", pending: ["0001_next"] });
    expect(pendingMigrationsCompat(null).verdict).toBe("breaking");
  });

  it("the upstream names its colour, and the first start's file is blue's", () => {
    expect(colourOf(upstreamConf("green"))).toBe("green");
    expect(upstreamConf("green")).toContain("server inkledger-web-green:47823 resolve;");
    expect(colourOf("upstream web {}")).toBeNull();
    // Another HTTPS port (a test copy): the cookie's name carries it, the hash reads that one.
    expect(upstreamConf("blue", 8444)).toContain("hash $cookie_ikl_session_8444 consistent;");
    expect(upstreamConf("blue", 443)).toContain("hash $cookie_ikl_session consistent;");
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
});
