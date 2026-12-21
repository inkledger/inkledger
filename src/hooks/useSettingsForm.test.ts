import { describe, expect, it, vi } from "vitest";
import { fakeTrpc } from "@/lib/testing/fakeTrpc";

vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc({}) }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const { optimisticSettings } = await import("./useSettingsForm");

type View = { a: number; b: number };

/** The settings as the cache holds them, and what was asked of it. */
function cache(start: View) {
  let data: View | undefined = start;
  const invalidate = vi.fn(() => Promise.resolve());
  return {
    get data() {
      return data;
    },
    invalidate,
    api: {
      cancel: () => Promise.resolve(),
      getData: () => data,
      setData: (_input: undefined, next: View) => {
        data = next;
      },
      invalidate,
    },
  };
}

describe("settings saved as they change", () => {
  it("an earlier save failing late never takes back a later one; the newest settled reads the truth again", async () => {
    const c = cache({ a: 0, b: 0 });
    const save = optimisticSettings(c.api);
    const first = await save.onMutate({ a: true });
    const second = await save.onMutate({ b: true });
    expect(c.data).toEqual({ a: 1, b: 1 });
    save.onSuccess({ a: 0, b: 1 }, { b: true }, second);
    save.onSettled(undefined, null, { b: true }, second);
    save.onError(new Error("timeout"), { a: true }, first);
    save.onSettled(undefined, new Error("timeout"), { a: true }, first);
    expect(c.data).toEqual({ a: 0, b: 1 });
    expect(c.invalidate).toHaveBeenCalledTimes(1);
    expect(toasts.error).toHaveBeenCalledTimes(1);
  });

  it("the newest save refused puts back what was there", async () => {
    const c = cache({ a: 0, b: 0 });
    const save = optimisticSettings(c.api);
    const only = await save.onMutate({ a: true });
    save.onError(new Error("refused"), { a: true }, only);
    expect(c.data).toEqual({ a: 0, b: 0 });
  });

  it("a form's save says it was saved; a switch's doesn't", async () => {
    toasts.success.mockClear();
    const c = cache({ a: 0, b: 0 });
    const form = optimisticSettings(c.api, { savedToast: true });
    form.onSuccess({ a: 1, b: 0 }, { a: true }, await form.onMutate({ a: true }));
    expect(toasts.success).toHaveBeenCalledTimes(1);
    const quiet = optimisticSettings(c.api);
    quiet.onSuccess({ a: 1, b: 1 }, { b: true }, await quiet.onMutate({ b: true }));
    expect(toasts.success).toHaveBeenCalledTimes(1);
  });
});
