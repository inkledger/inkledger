// Answers that take longer than a connection should be held (docs/work/reference-code.md): one not ready
// in a while leaves a ticket, and goes on; whoever has the ticket asks for it later. The waiting is done
// by the app between the agent and the server, never by the model. A ticket is long and random, tied to
// the repository it reads, and forgotten soon after its answer is ready: nothing is kept on disk.
import { randomBytes } from "node:crypto";
import type { PendingAnswer, ToolAnswer } from "../tools";

/** How long a request waits for its answer before it leaves a ticket. */
export const HOLD_MS = 20_000;
const KEPT_MS = 10 * 60_000;
/** Tickets there may be at once: past it a request simply waits. */
const TICKETS_MAX = 200;

type Entry = { repositoryId: number; answer: Promise<ToolAnswer>; settled: boolean };

export function createPending(o: { holdMs?: number; keptMs?: number } = {}) {
  const holdMs = o.holdMs ?? HOLD_MS;
  const tickets = new Map<string, Entry>();

  /** The answer, or null when it isn't ready within the time a request is held. */
  async function within(answer: Promise<ToolAnswer>): Promise<ToolAnswer | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), holdMs)));
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  function keep(repositoryId: number, answer: Promise<ToolAnswer>): string {
    const ticket = randomBytes(24).toString("base64url");
    const entry: Entry = { repositoryId, answer, settled: false };
    tickets.set(ticket, entry);
    const forget = () => {
      entry.settled = true;
      setTimeout(() => tickets.delete(ticket), o.keptMs ?? KEPT_MS).unref?.();
    };
    answer.then(forget, forget);
    return ticket;
  }

  return {
    async start(repositoryId: number, answer: Promise<ToolAnswer>): Promise<ToolAnswer | PendingAnswer> {
      if (tickets.size >= TICKETS_MAX) return answer;
      return (await within(answer)) ?? { ok: false, code: "pending", ticket: keep(repositoryId, answer) };
    },
    /** What a ticket's answer is now; null for a ticket that isn't there, or is of another repository. */
    async collect(repositoryId: number, ticket: string): Promise<ToolAnswer | PendingAnswer | null> {
      const entry = tickets.get(ticket);
      if (!entry || entry.repositoryId !== repositoryId) return null;
      return (await within(entry.answer)) ?? { ok: false, code: "pending", ticket };
    },
  };
}
