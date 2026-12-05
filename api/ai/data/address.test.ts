// A data source's host (api/ai/data/address.ts): a repository's rules, inkledger's own database
// never (by name or address, whatever it is called), and the tests' override that lets loopback
// and the database's own server through but still not inkledger's own database on it.
import { describe, expect, it } from "vitest";
import { assertSafeDataHost, DataHostError } from "./address";

const DB = "postgres://inkledger:x@db.internal:5432/inkledger";
const names: Record<string, string[]> = { "db.internal": ["10.0.0.5"], "alias.internal": ["10.0.0.5"], "orders.internal": ["10.0.0.9"], "meta.internal": ["169.254.169.254"] };
const resolve = async (h: string) => {
  const a = names[h];
  if (!a) throw new Error("ENOTFOUND");
  return a;
};
const check = (host: string, o: { port?: number; database?: string; allowLocal?: boolean; databaseUrl?: string } = {}) =>
  assertSafeDataHost({ host, port: o.port ?? 5432, database: o.database ?? "orders" }, { databaseUrl: o.databaseUrl ?? DB, allowLocal: o.allowLocal ?? false, resolve });
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof DataHostError) return e.problem;
    throw e;
  }
};

describe("a data source's host", () => {
  it("a private network host is fine: its addresses come back to connect to", async () => {
    expect(await check("orders.internal")).toEqual(["10.0.0.9"]);
    expect(await check("10.1.2.3")).toEqual(["10.1.2.3"]);
  });

  it("loopback, link-local, metadata, the server's neighbours, unknown names and inkledger's database host are refused", async () => {
    for (const h of ["127.0.0.1", "localhost", "::1", "169.254.169.254", "meta.internal", "db", "inkledger-db", "nowhere.internal", "db.internal", "alias.internal"]) expect(await problem(check(h)), h).toBe("host");
  });

  it("inkledger's own database is refused by its own name, whatever host it is reached by (and with the override too)", async () => {
    expect(await problem(check("db.internal", { database: "inkledger" }))).toBe("ownDatabase");
    expect(await problem(check("alias.internal", { database: "inkledger", allowLocal: true }))).toBe("ownDatabase");
    expect(await problem(check("10.0.0.5", { database: "inkledger", allowLocal: true }))).toBe("ownDatabase");
  });

  it("the tests' override lets loopback and the database's server through, for another database or port", async () => {
    const local = "postgres://u:p@127.0.0.1:54331/e2e_x";
    expect(await check("127.0.0.1", { allowLocal: true, databaseUrl: local, database: "e2e_x_data" })).toEqual(["127.0.0.1"]);
    expect(await check("127.0.0.1", { allowLocal: true, databaseUrl: local, database: "e2e_x", port: 5432 })).toEqual(["127.0.0.1"]);
    expect(await problem(check("127.0.0.1", { allowLocal: true, databaseUrl: local, database: "e2e_x", port: 54331 }))).toBe("ownDatabase");
    expect(await problem(check("nowhere.internal", { allowLocal: true }))).toBe("host");
  });
});
