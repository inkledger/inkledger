import { EventEmitter } from "node:events";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { databaseGone, outlivesPostgres } from "./connection";

afterEach(() => vi.restoreAllMocks());

describe("a connection Postgres closes", () => {
  it("doesn't end the process, idle or in use, and an idle one is written in the log", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Never connected: only its events are looked at.
    const pool = outlivesPostgres(new pg.Pool({ connectionString: "postgres://nobody@127.0.0.1:1/none" }));
    const client = new EventEmitter() as pg.PoolClient;
    pool.emit("connect", client);
    const lost = new Error("terminating connection due to administrator command");
    // An "error" nobody listens to is thrown.
    expect(() => client.emit("error", lost)).not.toThrow();
    expect(() => pool.emit("error", lost, client)).not.toThrow();
    expect(log).toHaveBeenCalledWith("[db] connection lost:", lost.message);
  });
});

// As a real Postgres 16 gave them, stopped (fast, immediate) under a query, in a transaction and before one.
describe("the database not answering", () => {
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
  const query = (cause: Error) => new DrizzleQueryError("select 1", [], cause);
  it.each([
    ["stopped under a query", query(coded("terminating connection due to administrator command", "57P01"))],
    ["killed under a query", query(new Error("Connection terminated unexpectedly"))],
    ["gone inside a transaction", query(new Error("Client has encountered a connection error and is not queryable"))],
    ["not there, for a query", query(coded("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED"))],
    ["not there, for a transaction", coded("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
    ["no such host", query(coded("getaddrinfo ENOTFOUND db", "ENOTFOUND"))],
    ["still starting", query(coded("the database system is starting up", "57P03"))],
    ["told by a procedure", new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: query(new Error("Connection terminated unexpectedly")) })],
  ])("%s", (_when, e) => expect(databaseGone(e)).toBe(true));

  it.each([
    ["a query that is wrong", query(coded('column "nope" does not exist', "42703"))],
    ["another service out of reach", new TypeError("fetch failed", { cause: coded("connect ECONNREFUSED 10.0.0.9:443", "ECONNREFUSED") })],
    ["a refusal", new TRPCError({ code: "NOT_FOUND", message: "no" })],
    ["nothing", undefined],
  ])("not: %s", (_what, e) => expect(databaseGone(e)).toBe(false));
});
