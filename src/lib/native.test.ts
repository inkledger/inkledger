import { afterEach, describe, expect, it, vi } from "vitest";
import { isExternalHref, isNative, nativeCommandOf, setWidgetEnabled, showNativeWindow, TRAY_TIMERS_SINCE, versionAtLeast, WIDGET_PILL_SINCE, WIDGET_SINCE, widgetAttention, widgetHide, widgetMinimize, widgetShow, widgetStatus } from "./native";

describe("native bridge", () => {
  it("is off in the browser", () => {
    expect(isNative()).toBe(false);
  });

  it("tells links that leave the app", () => {
    const origin = "https://mac.tail1234.ts.net";
    expect(isExternalHref("https://jira.example.it/browse/DEMO-1", origin)).toBe(true);
    expect(isExternalHref("mailto:a@b.it", origin)).toBe(true);
    expect(isExternalHref("/issues/DEMO-1", origin)).toBe(false);
    expect(isExternalHref("https://mac.tail1234.ts.net/board", origin)).toBe(false);
    expect(isExternalHref("javascript:alert(1)", origin)).toBe(false);
  });
});

describe("the menu bar's list of timers", () => {
  it("only apps from the version that has set_tray_timers get it", () => {
    expect(versionAtLeast("0.2.0", TRAY_TIMERS_SINCE)).toBe(false);
    expect(versionAtLeast("0.3.0", TRAY_TIMERS_SINCE)).toBe(true);
    expect(versionAtLeast("0.10.1", TRAY_TIMERS_SINCE)).toBe(true);
    expect(versionAtLeast("1.0.0-beta.1", TRAY_TIMERS_SINCE)).toBe(true);
    expect(versionAtLeast("0.2.9", "0.3.0")).toBe(false);
  });

  it("native-command: the bare name of older apps and the shortcuts, or one aimed at a timer", () => {
    expect(nativeCommandOf("toggle")).toEqual({ cmd: "toggle" });
    expect(nativeCommandOf({ cmd: "stop", issueKey: "APP-1", connectionId: 2 })).toEqual({ cmd: "stop", issueKey: "APP-1", connectionId: 2 });
  });
});

describe("the floating widget's commands", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only apps from the version that has the widget get them", () => {
    expect(versionAtLeast("0.2.9", WIDGET_SINCE)).toBe(false);
    expect(versionAtLeast("0.3.0", WIDGET_SINCE)).toBe(true);
    // The pill: an app of 0.3.0 has the widget but not widget_minimize (the page hides its button).
    expect(versionAtLeast("0.3.0", WIDGET_PILL_SINCE)).toBe(false);
    expect(versionAtLeast("0.3.1", WIDGET_PILL_SINCE)).toBe(true);
  });

  it("are no-ops in the browser", async () => {
    vi.stubGlobal("window", {});
    await expect(setWidgetEnabled(true)).resolves.toBeUndefined();
    await expect(widgetStatus()).resolves.toBeUndefined();
    await expect(widgetAttention()).resolves.toBeUndefined();
    await expect(widgetShow()).resolves.toBeUndefined();
    await expect(widgetHide()).resolves.toBeUndefined();
    await expect(widgetMinimize(true)).resolves.toBeUndefined();
  });

  it("go to the app by their names and arguments", async () => {
    const calls: [string, unknown][] = [];
    const invoke = (cmd: string, args?: Record<string, unknown>) => {
      calls.push([cmd, args]);
      return Promise.resolve({ enabled: true, open: false });
    };
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } });
    await setWidgetEnabled(false);
    expect(await widgetStatus()).toEqual({ enabled: true, open: false });
    await widgetAttention();
    await widgetShow();
    await widgetHide();
    await widgetMinimize(true);
    // The main window forward, on one of its pages when given (the widget's "Open issue").
    await showNativeWindow();
    await showNativeWindow("/issues/3/10042?k=APP-7");
    expect(calls).toEqual([
      ["set_widget_enabled", { enabled: false }],
      ["widget_status", undefined],
      ["widget_attention", undefined],
      ["widget_show", undefined],
      ["widget_hide", undefined],
      ["widget_minimize", { minimized: true }],
      ["show_window", undefined],
      ["show_window", { path: "/issues/3/10042?k=APP-7" }],
    ]);
  });
});
