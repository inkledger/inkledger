import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseAssets } from "@contracts/version";
import { REFRESH_MS, releaseFiles, releaseFilesReader } from "./releaseFiles";

const V = "0.3.7";
const apps = releaseAssets(V);
const all = Object.values(apps).filter(f => f !== apps.manifest && f !== apps.sums);
const answer = (files: unknown, version = V) => new Response(JSON.stringify({ version, platforms: {}, files }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A reader over GitHub's answers in turn, on a clock the test moves. */
function reading(...answers: (() => Response | Promise<Response>)[]) {
  const fetched = vi.fn<(url: string) => Promise<Response>>(() => Promise.resolve().then(answers.shift() ?? (() => Promise.reject(new Error("unexpected call")))));
  vi.stubGlobal("fetch", fetched);
  let now = 0;
  const read = releaseFilesReader(V, () => now);
  return { read, fetched, later: () => void (now += REFRESH_MS) };
}

describe("the files of this server's release", () => {
  it("are read once until they may have grown, then never again once all are there", async () => {
    const r = reading(() => answer([apps.windowsSetup]), () => answer(all));
    expect(await r.read()).toEqual([apps.windowsSetup]);
    expect(await r.read()).toEqual([apps.windowsSetup]);
    expect(r.fetched).toHaveBeenCalledTimes(1);
    expect(r.fetched.mock.calls[0][0]).toBe(`https://github.com/inkledger/inkledger/releases/download/v${V}/latest.json`);
    r.later();
    // Refreshed behind the answer.
    expect(await r.read()).toEqual([apps.windowsSetup]);
    await vi.waitFor(async () => expect(await r.read()).toEqual(all));
    r.later();
    await r.read();
    expect(r.fetched).toHaveBeenCalledTimes(2);
  });

  it("none yet: the release is out before its first app", async () => {
    expect(await reading(() => new Response("", { status: 404 })).read()).toEqual([]);
  });

  it("can't tell: GitHub unreachable or failing, a listing without files or of another version", async () => {
    for (const a of [() => Promise.reject(new Error("offline")), () => new Response("", { status: 503 }), () => new Response("<html>"), () => answer(undefined), () => answer(all, "9.9.9")]) {
      expect(await reading(a).read()).toBeNull();
    }
  });

  it("a failure later keeps what was known", async () => {
    const r = reading(() => answer([apps.android]), () => Promise.reject(new Error("offline")));
    await r.read();
    r.later();
    await r.read();
    expect(await r.read()).toEqual([apps.android]);
  });

  it("a server that isn't a release asks nobody", async () => {
    vi.stubEnv("INKLEDGER_RELEASED", "0");
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    expect(await releaseFiles()).toBeNull();
    expect(fetched).not.toHaveBeenCalled();
  });
});
