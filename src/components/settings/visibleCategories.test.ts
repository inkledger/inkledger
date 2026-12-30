import { describe, expect, it, vi } from "vitest";
import type { Permission } from "@contracts/accounts";
import { fakeTrpc } from "@/lib/testing/fakeTrpc";

vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc({}) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: null }) }));
vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh)", maxTouchPoints: 0 });

const { visibleCategories } = await import("./sections");
const ids = (permissions: Permission[], aiOn: boolean) => visibleCategories(permissions, aiOn).map((c) => c.id);

describe("Settings › AI while the server's AI switch is off", () => {
  it("on: whoever holds useAi, manageUsers or manageServer sees it", () => {
    for (const p of ["useAi", "manageUsers", "manageServer"] as const) expect(ids([p], true)).toContain("ai");
  });

  it("off: only who manages the server or its users (to turn it back on, to prepare policies)", () => {
    expect(ids(["manageServer"], false)).toContain("ai");
    expect(ids(["manageUsers"], false)).toContain("ai");
    expect(ids(["useAi"], false)).not.toContain("ai");
  });

  it("Cluster: only who manages the server", () => {
    expect(ids(["manageServer"], true)).toContain("cluster");
    expect(ids(["manageUsers", "useAi"], true)).not.toContain("cluster");
  });

  it("Repositories: only who manages the server, Agent access is everyone's and names none", () => {
    expect(ids(["manageServer"], true)).toContain("repositories");
    expect(ids(["manageUsers", "useAi"], true)).not.toContain("repositories");
    const agents = visibleCategories([], true).find((c) => c.id === "agents");
    expect(`${agents?.label} ${agents?.description} ${agents?.keywords}`).toMatch(/^Agent access (?!.*repositor)/i);
  });

  it("the other categories don't change", () => {
    expect(ids(["useAi"], false)).toEqual(ids(["useAi"], true).filter((id) => id !== "ai"));
  });
});
