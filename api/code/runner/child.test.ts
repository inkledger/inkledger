import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { decodeLines, follow, whole } from "./child";

const never = new AbortController().signal;

describe("a program read as it goes", () => {
  it("given up on, it is over only once the program is", async () => {
    const child = spawn("sleep", ["1000"]);
    const stop = new AbortController();
    const reading = follow(child, stop.signal, () => true);
    const said = expect(reading).rejects.toThrow("left");
    stop.abort(new Error("left"));
    await said;
    expect(child.signalCode).toBe("SIGKILL");
  });

  it("stopped while it writes more than an answer may be, or once there is enough", async () => {
    const endless = spawn("yes");
    await expect(whole(endless, never)).rejects.toMatchObject({ code: "tooBig" });
    expect(endless.signalCode).toBe("SIGKILL");
    expect(await follow(spawn("yes"), never, () => false)).toMatchObject({ enough: true, code: null });
  });

  it("one that can't start is said", async () => {
    await expect(whole(spawn("/no/such/program"), never)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("each line in the encoding it was written in", () => {
  expect(decodeLines(Buffer.concat([Buffer.from("-attivit\xe0\n", "latin1"), Buffer.from("+attività\n\ufeffx")]))).toBe("-attività\n+attività\n\ufeffx");
});
