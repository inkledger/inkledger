import { describe, expect, it } from "vitest";
import { requestHost } from "./requestHost";

const headers = (h: Record<string, string>) => (name: string) => h[name];
const codespace = headers({ host: "localhost:47823", "x-forwarded-host": "fuzzy-space-47823.app.github.dev" });

describe("requestHost", () => {
  it("is the Host header by default, whatever a proxy forwards", () => {
    expect(requestHost(codespace, false)).toBe("localhost:47823");
  });

  it("is the forwarded host when the server trusts its proxy (the demo image)", () => {
    expect(requestHost(codespace, true)).toBe("fuzzy-space-47823.app.github.dev");
    expect(requestHost(headers({ host: "a", "x-forwarded-host": "b.app.github.dev, c" }), true)).toBe("b.app.github.dev");
  });

  it("falls back to Host when no proxy said anything", () => {
    expect(requestHost(headers({ host: "127.0.0.1:47823" }), true)).toBe("127.0.0.1:47823");
    expect(requestHost(headers({ host: "127.0.0.1:47823", "x-forwarded-host": " " }), true)).toBe("127.0.0.1:47823");
  });
});
