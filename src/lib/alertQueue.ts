/**
 * The floating widget's alerts (src/pages/Widget.tsx), as a pure model: one alert in front at a time,
 * the others waiting in order of arrival. The alerts are the user's open questions of the kinds the
 * widget answers (a coding agent's tracker write, a stopped timer to log), plus one made up here for
 * each coding agent's timer whose session went quiet (still counting, the user's to stop).
 *
 * What this window alone remembers (put off with "Later", kept running, answered here) lives in a
 * `QueueMemory`: it never reaches the server, so the main window and the other devices ask as before.
 */

/** The kinds of question the widget shows, as decisions.list names them. */
export const WIDGET_DECISION_KINDS = ["agent-write", "timer-log"] as const;
export type WidgetDecisionKind = (typeof WIDGET_DECISION_KINDS)[number];

/** What the queue reads of a decision (decisions.list's items fit). */
export type QueueDecision = { id: string; kind: string; state: string; createdAt: number };
/** What the queue reads of a timer (timers.list's items fit). */
export type QueueTimer = { issueKey: string; connectionId: number; state: string; byAgent?: { label: string; live: boolean } | null };

export type Alert<D extends QueueDecision, T extends QueueTimer> =
  | { id: string; kind: "agent-write"; createdAt: number; decision: D }
  | { id: string; kind: "timer-log"; createdAt: number; decision: D }
  | { id: string; kind: "agent-quiet"; createdAt: number; timer: T };

export type QueueMemory = {
  /** When this window first saw each quiet agent timer running (alert id → epoch ms): its place in the queue. */
  readonly quietSince: ReadonlyMap<string, number>;
  /** Quiet timers the user chose to keep running here: no alert until the session is live and quiet again. */
  readonly kept: ReadonlySet<string>;
  /** Put off here ("Later"), oldest first: each goes behind every other alert, in the order put off. */
  readonly deferred: readonly string[];
  /** Answered here: gone at once, whatever the list still says until it refetches. */
  readonly answered: ReadonlySet<string>;
};

export const emptyMemory: QueueMemory = { quietSince: new Map(), kept: new Set(), deferred: [], answered: new Set() };

/** The alert of a coding agent's quiet timer: one per timer (tracker and key). */
export const quietAlertId = (t: { issueKey: string; connectionId: number }): string => `quiet:${t.connectionId}:${t.issueKey}`;

const isWidgetKind = (kind: string): kind is WidgetDecisionKind => (WIDGET_DECISION_KINDS as readonly string[]).includes(kind);
/** Still waiting for an answer: open, or being answered (shown busy). */
const isOpen = (d: QueueDecision) => d.state === "open" || d.state === "resolving";
/** A coding agent's timer still counting while its session is quiet. */
const isQuiet = (t: QueueTimer) => t.state === "running" && !!t.byAgent && !t.byAgent.live;

/**
 * The memory brought up to date with what the lists say now (`now`: this moment, epoch ms): a timer
 * quiet for the first time takes its place at `now`; one no longer quiet (live again, paused, gone)
 * is forgotten, kept running included, so the next time its session goes quiet it asks again; what was
 * put off or answered and is no longer asked is forgotten too. The same memory when nothing changed.
 */
export function remember<D extends QueueDecision, T extends QueueTimer>(memory: QueueMemory, decisions: readonly D[], timers: readonly T[], now: number): QueueMemory {
  const quiet = new Set(timers.filter(isQuiet).map(quietAlertId));
  const asked = new Set([...decisions.filter(d => isWidgetKind(d.kind) && isOpen(d)).map(d => d.id), ...quiet]);
  const quietSince = new Map([...memory.quietSince].filter(([id]) => quiet.has(id)));
  for (const id of quiet) if (!quietSince.has(id)) quietSince.set(id, now);
  const kept = new Set([...memory.kept].filter(id => quiet.has(id)));
  const deferred = memory.deferred.filter(id => asked.has(id));
  const answered = new Set([...memory.answered].filter(id => asked.has(id)));
  const same =
    quietSince.size === memory.quietSince.size &&
    [...quietSince].every(([id, at]) => memory.quietSince.get(id) === at) &&
    kept.size === memory.kept.size &&
    deferred.length === memory.deferred.length &&
    answered.size === memory.answered.size;
  return same ? memory : { quietSince, kept, deferred, answered };
}

/**
 * Every alert in the order the widget shows them: by arrival (`createdAt`; a quiet timer from when this
 * window first saw it quiet; ties by id, so the order never flickers), then the ones put off here, in
 * the order they were put off. The first is the one in front.
 */
export function alertQueue<D extends QueueDecision, T extends QueueTimer>(decisions: readonly D[], timers: readonly T[], memory: QueueMemory): Alert<D, T>[] {
  const alerts: Alert<D, T>[] = [];
  for (const d of decisions) {
    if (!isWidgetKind(d.kind) || !isOpen(d) || memory.answered.has(d.id)) continue;
    const at = { id: d.id, createdAt: d.createdAt, decision: d };
    alerts.push(d.kind === "agent-write" ? { ...at, kind: "agent-write" } : { ...at, kind: "timer-log" });
  }
  for (const timer of timers) {
    if (!isQuiet(timer)) continue;
    const id = quietAlertId(timer);
    if (memory.kept.has(id) || memory.answered.has(id)) continue;
    alerts.push({ id, kind: "agent-quiet", createdAt: memory.quietSince.get(id) ?? Number.MAX_SAFE_INTEGER, timer });
  }
  const later = (id: string) => memory.deferred.indexOf(id);
  return alerts.sort((a, b) => {
    const [la, lb] = [later(a.id), later(b.id)];
    if (la !== lb) return la === -1 ? -1 : lb === -1 ? 1 : la - lb;
    return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

/** "Later" in this window: the alert goes behind every other one (put off again, to the very back). */
export const putOff = (memory: QueueMemory, id: string): QueueMemory => ({ ...memory, deferred: [...memory.deferred.filter(d => d !== id), id] });

/** "Keep running" on a quiet agent timer: no alert for it here until its session is live and quiet again. */
export const keepRunning = (memory: QueueMemory, id: string): QueueMemory => ({ ...memory, kept: new Set([...memory.kept, id]) });

/** Answered from this window: out of the queue at once (the list says so too on its next fetch). */
export const answeredHere = (memory: QueueMemory, id: string): QueueMemory => ({ ...memory, answered: new Set([...memory.answered, id]) });

/**
 * Whether the alert now in front asks for the user's attention (the window comes forward): only one
 * this window has never had in front. One put off that comes back to the front is not news. `seen`
 * gets the id.
 */
export function needsAttention(head: string | undefined, seen: Set<string>): boolean {
  if (head === undefined || seen.has(head)) return false;
  seen.add(head);
  return true;
}

/**
 * Whether the widget stays a pill: any alert in the queue this window has never had (`known`), in
 * front or behind it, restores the full widget, so a request never waits hidden in the pill; alerts
 * already known leave it as the user put it. Reads `known` only (see `learnAlerts`).
 */
export function staysMinimized(minimized: boolean, ids: readonly string[], known: ReadonlySet<string>): boolean {
  return minimized && ids.every(id => known.has(id));
}

/**
 * Whether the queue holds an alert this window has never had (it then comes forward, wherever the
 * alert sits in the queue); `known` gets every id.
 */
export function learnAlerts(ids: readonly string[], known: Set<string>): boolean {
  const fresh = ids.filter(id => !known.has(id));
  for (const id of fresh) known.add(id);
  return fresh.length > 0;
}

/**
 * Whether the widget's window should be on screen: while an alert waits or a timer runs (paused
 * timers alone do not keep it up). Null until both lists are in: nothing is shown or hidden on a guess.
 */
export function shouldShow(loaded: boolean, alerts: number, timers: readonly { state: string }[]): boolean | null {
  if (!loaded) return null;
  return alerts > 0 || timers.some(t => t.state === "running");
}
