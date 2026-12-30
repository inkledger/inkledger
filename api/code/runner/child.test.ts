import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { constants, getPriority } from "node:os";
import { decodeLines, follow, whole } from "./child";
import { startsWhole, stopStarted } from "./machine";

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
    await expect(whole(endless, never)).rejects.toMatchObject({ code: "tooBig", message: "> 32 MB" });
    expect(endless.signalCode).toBe("SIGKILL");
    expect(await follow(spawn("yes"), never, () => false)).toMatchObject({ enough: true, code: null });
  });

  it("one that can't start is said", async () => {
    await expect(whole(spawn("/no/such/program"), never)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

/**
 * A program that starts another on its own output at once and waits for it, as git does for an alias. The other says which process it is and how it gives way, then never ends by itself.
 */
const CHILD = "process.stdout.write(process.pid + ' ' + require('node:os').getPriority() + '\\n'); require('node:net').createServer().listen(0, '127.0.0.1')";
const PARENT = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(CHILD)}], { stdio: ["ignore", "inherit", "inherit"] })`;

describe("a program that starts another", () => {
  // Nothing is left on the machine of whoever runs this, not even when it fails.
  const others: number[] = [];
  afterEach(() => {
    for (const other of others.splice(0)) {
      try {
        process.kill(other, "SIGKILL");
      } catch {
        // Gone, as it should be.
      }
    }
  });

  /** The program, and what `end` does once the other is under way. Over: nothing holds its output any more. */
  async function ended(end: (stop: AbortController) => boolean): Promise<{ priority: number; ending: Promise<unknown> }> {
    const child = startsWhole(process.execPath, ["-e", PARENT], { stdio: ["ignore", "pipe", "pipe"] });
    const stop = new AbortController();
    let said = "";
    const ending = follow(child, stop.signal, (piece) => {
      said += piece.toString();
      if (!said.includes("\n")) return true;
      others.push(Number(said.split(" ")[0]));
      return end(stop);
    });
    await ending.catch(() => undefined);
    return { priority: Number(said.split(" ")[1]), ending };
  }

  it("is over with it: left, with enough read, or past what an answer may be", async () => {
    const bad = () => {
      throw new Error("too big");
    };
    const left = await ended((stop) => (stop.abort(new Error("left")), true));
    await expect(left.ending).rejects.toThrow("left");
    // The other gives way as the first does.
    expect(left.priority).toBe(Math.max(getPriority(), constants.priority.PRIORITY_BELOW_NORMAL));
    await expect((await ended(() => false)).ending).resolves.toMatchObject({ enough: true });
    await expect((await ended(bad)).ending).rejects.toThrow("too big");
  });

  it("is stopped with it when the runner stops", async () => {
    // Said as whatever the runner no longer takes: to be asked again, not a failure of the program's.
    await expect((await ended(() => (stopStarted(), true))).ending).rejects.toMatchObject({ code: "busy" });
  });

  it("is never told to stop once it is over: its number may be another's", async () => {
    const child = startsWhole(process.execPath, ["-e", ""], { stdio: ["ignore", "pipe", "pipe"] });
    await follow(child, never, () => true);
    const kill = vi.spyOn(process, "kill");
    try {
      expect(child.kill("SIGKILL")).toBe(false);
      stopStarted();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

it("each line in the encoding it was written in", () => {
  expect(decodeLines(Buffer.concat([Buffer.from("-attivit\xe0\n", "latin1"), Buffer.from("+attività\n\ufeffx")]))).toBe("-attività\n+attività\n\ufeffx");
});
