import { EventEmitter } from "node:events";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { outlivesPostgres } from "./connection";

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
