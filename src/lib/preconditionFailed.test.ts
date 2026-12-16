import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { onPreconditionFailed } from "./preconditionFailed";

const failed = (data: Record<string, unknown>) =>
  TRPCClientError.from({ error: { message: "refused", code: -32600, data: { code: "PRECONDITION_FAILED", httpStatus: 412, ...data } } } as never);

function watched() {
  const client = new QueryClient();
  const invalidated = vi.spyOn(client, "invalidateQueries").mockResolvedValue();
  return { client, keys: () => invalidated.mock.calls.map(([f]) => JSON.stringify(f?.queryKey)) };
}

describe("a refused precondition", () => {
  it("the AI switch being off reads auth.me again (nothing else tells this page)", () => {
    const { client, keys } = watched();
    onPreconditionFailed(client, failed({ aiRefusal: "off" }));
    expect(keys()).toContain(JSON.stringify([["auth", "me"]]));
  });

  it("any other one (a pinboard, a read-only server) leaves auth.me alone", () => {
    const { client, keys } = watched();
    onPreconditionFailed(client, failed({}));
    expect(keys()).toEqual([JSON.stringify([["connections", "list"]])]);
  });
});
