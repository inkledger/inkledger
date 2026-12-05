// A data source connection's settings (api/ai/data/db.ts): TLS as the mode says (the host's name
// checked, never the address connected to), and failures said as codes.
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { connectErrorOf, DataConnectError, tlsFor, withDataDb } from "./db";

const egress = vi.hoisted(() => [] as [string, unknown][]);
vi.mock("../../lib/egress", async (actual) => ({ ...(await actual<typeof import("../../lib/egress")>()), noteEgress: (host: string, status: unknown) => egress.push([host, status]) }));

describe("a data source connection", () => {
  it("verify-full checks the certificate against the CA for the host's name; require only encrypts; disable doesn't", () => {
    expect(tlsFor({ host: "db.example.it", sslMode: "verify-full", caCert: null })).toEqual({ rejectUnauthorized: true, servername: "db.example.it" });
    expect(tlsFor({ host: "db.example.it", sslMode: "verify-full", caCert: "PEM" })).toEqual({ rejectUnauthorized: true, ca: "PEM", servername: "db.example.it" });
    expect(tlsFor({ host: "10.0.0.9", sslMode: "verify-full", caCert: null })).toEqual({ rejectUnauthorized: true });
    expect(tlsFor({ host: "db.example.it", sslMode: "require", caCert: "PEM" })).toEqual({ rejectUnauthorized: false, servername: "db.example.it" });
    expect(tlsFor({ host: "db.example.it", sslMode: "disable", caCert: "PEM" })).toBe(false);
  });

  it("failures become codes, never the server's words", () => {
    const err = (code: string, message = "x") => Object.assign(new Error(message), { code });
    expect(connectErrorOf(err("28P01"))).toBe("auth");
    expect(connectErrorOf(err("28000"))).toBe("auth");
    expect(connectErrorOf(err("3D000"))).toBe("database");
    expect(connectErrorOf(err("DEPTH_ZERO_SELF_SIGNED_CERT"))).toBe("tls");
    expect(connectErrorOf(err("ERR_TLS_CERT_ALTNAME_INVALID"))).toBe("tls");
    expect(connectErrorOf(new Error("The server does not support SSL connections"))).toBe("tls");
    expect(connectErrorOf(new Error("Connection terminated due to connection timeout"))).toBe("timeout");
    expect(connectErrorOf(err("ECONNREFUSED"))).toBe("connect");
    expect(connectErrorOf("weird")).toBe("connect");
  });

  it("a connection counts as a call leaving the server (Settings → Network), by the source's host and port, failed or not", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const address = closed.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    egress.length = 0;
    const tried = withDataDb({ host: "db.example.it", ip: "127.0.0.1", port, database: "shop", login: "reader", password: "SENTINEL-pw", sslMode: "disable", caCert: null }, { ceilingMs: 5_000 }, async () => "never");
    await expect(tried).rejects.toBeInstanceOf(DataConnectError);
    expect(egress).toEqual([[`db.example.it:${port}`, "error"]]);
  });
});
