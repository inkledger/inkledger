// The names an administrator writes for a data source (contracts/aiData.ts): what is a pattern,
// what it matches (case aside, missing leading parts as *), what a run is shown.
import { describe, expect, it } from "vitest";
import { columnMasked, isColumnPattern, isTablePattern, nameMatches, tableShown } from "./aiData";

describe("data source name patterns", () => {
  it("tables: one or two parts; columns: up to three; identifiers or * only", () => {
    for (const ok of ["orders", "app.orders", "*.orders", "app.*", "Orders_2", "a$b", " app.orders "]) expect(isTablePattern(ok), ok).toBe(true);
    for (const bad of ["", "a.b.c", "app.", ".orders", "app..x", "app.ord*", "9lives", "app.\"x\"", "a b", "app.orders;drop", "x".repeat(64)]) expect(isTablePattern(bad), bad).toBe(false);
    for (const ok of ["email", "customers.email", "app.customers.email", "*.*.email", "app.customers.*"]) expect(isColumnPattern(ok), ok).toBe(true);
    for (const bad of ["a.b.c.d", "", "app.customers.", "e-mail"]) expect(isColumnPattern(bad), bad).toBe(false);
  });

  it("match whole parts, case aside; a shorter pattern means any schema (or table)", () => {
    expect(nameMatches("orders", ["app", "orders"])).toBe(true);
    expect(nameMatches("ORDERS", ["app", "orders"])).toBe(true);
    expect(nameMatches("app.orders", ["other", "orders"])).toBe(false);
    expect(nameMatches("app.*", ["app", "anything"])).toBe(true);
    expect(nameMatches("order", ["app", "orders"])).toBe(false);
    expect(nameMatches("a.b.c", ["app", "orders"])).toBe(false);
    expect(columnMasked(["email"], "app", "customers", "Email")).toBe(true);
    expect(columnMasked(["customers.email"], "crm", "customers", "email")).toBe(true);
    expect(columnMasked(["app.customers.*"], "app", "customers", "id")).toBe(true);
    expect(columnMasked(["app.customers.email"], "app", "orders", "email")).toBe(false);
  });

  it("a table is shown when allowed (or nothing is listed) and not denied: denying wins", () => {
    const none = { allowTables: [], denyTables: [] };
    expect(tableShown(none, "app", "orders")).toBe(true);
    expect(tableShown({ allowTables: ["app.*"], denyTables: [] }, "crm", "orders")).toBe(false);
    expect(tableShown({ allowTables: ["app.*"], denyTables: ["secrets"] }, "app", "secrets")).toBe(false);
    expect(tableShown({ allowTables: [], denyTables: ["app.*"] }, "app", "orders")).toBe(false);
  });
});
