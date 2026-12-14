// The checks every provider adapter passes, run from each adapter's own test
// against simulated or recorded answers, always through the binding (so
// errors arrive normalized and results are held to the contract, as in the
// app). The sync engine's own rules (replay of a cut pass, transfers,
// "missing", recreate with compensation) are tested with the engine (WP-08).
import { describe, expect, it } from "vitest";
import { STATUS_CATEGORIES, type EntryCapabilities } from "@contracts/providers";
import { instant, localDate, markdown } from "@contracts/values";
import { DAY_MS } from "@contracts/time";
import { bindSink, bindTracker, type BoundTracker, type CallMeta, type StoredConn, type StoredSinkConn } from "../core/bind";
import { ProviderError } from "../core/errors";
import { providerProblems } from "../core/validate";
import type { Checkpoint, ExternalRef, IssueRef, RemoteIssue, TimeInput, TimeSinkProvider, TrackerProvider } from "../types";
import type { TimeSinkType, TrackerType } from "@contracts/providers";
import { readPass } from "../core/paging";

const meta = (signal = new AbortController().signal): CallMeta => ({ signal, correlationId: "conformance" });

/** Every page of one pass, refusing a pass that repeats a token or never ends. */
export { readPass };

const dayKeyOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * A span of the shape a service keeps, a few days back: inside the window every
 * service reads (30 days for some), never in the future (GitLab refuses that).
 * A fixed date aged out of those windows and failed the suite.
 */
function timeFor(shape: "session" | "date", seconds: number): TimeInput {
  const day = new Date(Date.now() - 3 * DAY_MS);
  return shape === "session"
    ? { kind: "session", start: instant(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 8, 30)), seconds }
    : { kind: "date", date: localDate(dayKeyOf(day.getTime())), seconds };
}

/** The days around timeFor's span. */
const aroundSpan = () => ({ from: localDate(dayKeyOf(Date.now() - 20 * DAY_MS)), to: localDate(dayKeyOf(Date.now() + DAY_MS)) });

const refOf = (i: RemoteIssue): IssueRef => ({ remoteId: i.remoteId, key: i.key, container: { remoteId: i.container.remoteId, key: i.container.key } });

const kindOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ProviderError ? e.kind : `not a ProviderError: ${String(e)}`;
  }
};

type TrackerSetup<T extends TrackerType, O> = {
  provider: TrackerProvider<T, O>;
  conn: StoredConn<T>;
  /** An issue of the user's, present on the service */
  key: string;
  /** Whether the test may write (entries, comments, transitions) */
  writable: boolean;
  /** A URL of that issue, as someone would paste it */
  url?: string;
  /** Issues of that issue's container closed lately and long ago (the feed's first read takes only the first), where the service can show them */
  feed?: { closedLately?: string; closedLongAgo?: string };
  /**
   * Someone else on the service with issues of their own (oversight, where capabilities.people): their
   * id, a word of their name or login to search them by, and keys of theirs, one closed where it can be.
   */
  people?: { other: { remoteId: string; search: string; keys: string[] } };
};

export function trackerConformance<T extends TrackerType, O>(name: string, setup: () => Promise<TrackerSetup<T, O>>) {
  const bound = async () => {
    const s = await setup();
    return { ...s, b: bindTracker(s.provider, s.conn) };
  };
  const entriesOf = (b: BoundTracker): EntryCapabilities | null => (b.capabilities.time.mode === "entries" ? b.capabilities.time.entries : null);

  describe(`tracker conformance: ${name}`, () => {
    it("holds to the contract: capabilities valid, operations present exactly as declared, all callable", async () => {
      const { provider } = await setup();
      expect(providerProblems(provider)).toEqual([]);
    });

    it("refuses options it can't read", async () => {
      const { provider, conn } = await setup();
      expect(() => bindTracker(provider, { ...conn, options: 42 })).toThrow(ProviderError);
    });

    it("knows who the credentials belong to, and its probe narrows the provider", async () => {
      const { b } = await bound();
      expect((await b.verify(meta())).remoteId).toMatch(/\S/);
      const probe = await b.probe(meta());
      expect(probe.activeSources.length).toBeGreaterThan(0);
    });

    it("reads keys and pasted links, and refuses what isn't one", async () => {
      const { b, key, url } = await bound();
      expect(b.normalizeKey(key)).toBe(key);
      expect(b.normalizeKey("  not a key!! ")).toBeNull();
      expect(b.parseRef(key)).toEqual({ key });
      if (url) expect(b.parseRef(url)).toMatchObject({ key });
      expect(b.parseRef("https://elsewhere.example/whatever")).toBeNull();
    });

    it("lists the user's items a pass at a time, the same way twice, then only what changed since", async () => {
      const { b, key } = await bound();
      const all = await readPass((q) => b.listChanged(meta(), q), null);
      expect(all.items.map((i) => i.key)).toContain(key);
      for (const i of all.items) {
        expect(i.remoteId).toMatch(/\S/);
        expect(b.normalizeKey(i.key)).toBe(i.key);
        expect(STATUS_CATEGORIES).toContain(i.status.category);
        expect(i.url).toMatch(/^https?:\/\//);
        expect(i.container.remoteId).toMatch(/\S/);
      }
      expect(new Set(all.items.map((i) => i.remoteId)).size, "no item twice in a pass").toBe(all.items.length);
      const again = await readPass((q) => b.listChanged(meta(), q), null);
      expect(again.items.map((i) => i.remoteId)).toEqual(all.items.map((i) => i.remoteId));
      if (b.capabilities.sync.issueCheckpoints) {
        expect(all.checkpoint).not.toBeNull();
        const since = await readPass((q) => b.listChanged(meta(), q), all.checkpoint);
        expect(since.items.length).toBeLessThanOrEqual(all.items.length);
      } else expect(all.checkpoint).toBeNull();
    });

    it("refuses a checkpoint or page token of another connection, stream or pass", async () => {
      const { b, conn, provider } = await bound();
      if (!b.capabilities.sync.issueCheckpoints) return;
      const mine = (await readPass((q) => b.listChanged(meta(), q), null)).checkpoint;
      const other = bindTracker(provider, { ...conn, id: conn.id + 1 });
      expect(await kindOf(other.listChanged(meta(), { since: mine, page: null }))).toBe("invalidCheckpoint");
      expect(await kindOf(b.listChanged(meta(), { since: "garbage" as Checkpoint, page: null }))).toBe("invalidCheckpoint");
      if (b.worklogs?.changed) expect(await kindOf(b.worklogs.changed(meta(), { since: mine, page: null })), "an issues checkpoint on the worklogs stream").toBe("invalidCheckpoint");
      const first = await b.listChanged(meta(), { since: null, page: null });
      if (!first.last) expect(await kindOf(b.listChanged(meta(), { since: mine, page: first.next })), "a page of another pass").toBe("invalidCheckpoint");
    });

    it("follows a container read only: its open issues and those closed lately first, then only what changed; another container's checkpoint refused", async () => {
      const { b, key, conn, provider, feed } = await bound();
      if (!b.capabilities.containerFeed) {
        expect(b.containerFeed).toBeUndefined();
        return;
      }
      const found = await b.findIssue(meta(), { key });
      if (found.kind !== "found") throw new Error("no issue");
      const container = { remoteId: found.issue.container.remoteId, key: found.issue.container.key };
      // Bound without writes: a feed that tried one would fail.
      const ro = bindTracker(provider, { ...conn, writable: false });
      const first = await readPass((q) => ro.containerFeed!(meta(), container, q), null);
      const keys = first.items.map((i) => i.key);
      expect(keys).toContain(key);
      expect(new Set(first.items.map((i) => i.remoteId)).size, "no item twice in a pass").toBe(first.items.length);
      for (const i of first.items) {
        expect(i.container.remoteId).toBe(container.remoteId);
        expect(STATUS_CATEGORIES).toContain(i.status.category);
      }
      if (feed?.closedLately) expect(keys, "closed lately: on the first read").toContain(feed.closedLately);
      if (feed?.closedLongAgo) expect(keys, "closed long ago: never on the first read").not.toContain(feed.closedLongAgo);
      expect(first.checkpoint).not.toBeNull();
      const since = await readPass((q) => ro.containerFeed!(meta(), container, q), first.checkpoint);
      expect(since.items.length).toBeLessThanOrEqual(first.items.length);
      // Another container's checkpoint, the issues stream's, garbage: all refused.
      const elsewhere = { remoteId: `${container.remoteId}-other`, key: `${container.key}-other` };
      expect(await kindOf(ro.containerFeed!(meta(), elsewhere, { since: first.checkpoint, page: null }))).toBe("invalidCheckpoint");
      expect(await kindOf(ro.containerFeed!(meta(), container, { since: "garbage" as Checkpoint, page: null }))).toBe("invalidCheckpoint");
      if (b.capabilities.sync.issueCheckpoints) {
        const mine = (await readPass((q) => b.listChanged(meta(), q), null)).checkpoint;
        expect(await kindOf(ro.containerFeed!(meta(), container, { since: mine, page: null })), "an issues checkpoint on the follow stream").toBe("invalidCheckpoint");
      }
    });

    it("finds people, and every issue of someone else, read only: theirs only, open and closed, never mine", async () => {
      const { b, key, conn, provider, people } = await bound();
      if (!b.capabilities.people) {
        expect(b.people).toBeUndefined();
        return;
      }
      if (!people) throw new Error("a provider with people needs someone else to look for (setup.people)");
      // Bound without writes: a read that tried one would fail.
      const ro = bindTracker(provider, { ...conn, writable: false });
      const found = await ro.people!.search(meta(), people.other.search, 20);
      expect(found.items.map((p) => p.remoteId)).toContain(people.other.remoteId);
      const who = { kind: "person" as const, remoteId: people.other.remoteId };
      const all: RemoteIssue[] = [];
      const tokens = new Set<string>();
      for (let page: string | null = null; ; ) {
        const got = await ro.people!.issuesOf(meta(), who, page);
        all.push(...got.items);
        if (got.next === null) break;
        expect(tokens.has(got.next), "a page token twice").toBe(false);
        tokens.add(got.next);
        page = got.next;
      }
      const keys = all.map((i) => i.key);
      for (const k of people.other.keys) expect(keys).toContain(k);
      expect(keys, "mine not among theirs").not.toContain(key);
      expect(new Set(all.map((i) => i.remoteId)).size, "no issue twice").toBe(all.length);
      for (const i of all) {
        expect(i.assignees.map((a) => a.remoteId)).toContain(people.other.remoteId);
        expect(STATUS_CATEGORIES).toContain(i.status.category);
      }
      // Nobody's: answered too (maybe none), never an assigned one.
      const nobody = await ro.people!.issuesOf(meta(), { kind: "nobody" }, null);
      for (const i of nobody.items) expect(i.assignees).toEqual([]);
    });

    it("finds an issue by reference, by key and by link; none for an unknown key", async () => {
      const { b, key, url } = await bound();
      const found = await b.findIssue(meta(), { key });
      expect(found.kind).toBe("found");
      if (found.kind !== "found") return;
      expect((await b.getIssue(meta(), refOf(found.issue)))?.remoteId).toBe(found.issue.remoteId);
      if (url) {
        const handle = b.parseRef(url);
        expect(handle && (await b.findIssue(meta(), handle)).kind).toBe("found");
      }
      expect((await b.findIssue(meta(), { key: key.replace(/\d+$/, "999999") })).kind).toBe("none");
    });

    it("offers the service's own ways out of a status, and moves along one", async () => {
      const { b, key, writable } = await bound();
      if (!b.transitions?.list) return;
      const found = await b.findIssue(meta(), { key });
      if (found.kind !== "found") throw new Error("no issue");
      const ways = await b.transitions.list(meta(), refOf(found.issue));
      for (const t of ways) {
        expect(STATUS_CATEGORIES).toContain(t.to.category);
        expect(t.remoteUrl === null || /^https?:\/\//.test(t.remoteUrl)).toBe(true);
      }
      const [way] = ways;
      if (!writable || !way || !b.transitions.apply) return;
      const after = await b.transitions.apply(meta(), refOf(found.issue), way.id, {});
      const now = after ?? (await b.getIssue(meta(), refOf(found.issue)));
      expect(now?.status.name).toBe(way.to.name);
    });

    it("gives back logged time as logged, honours revisions and keys, deletes twice without fuss", async () => {
      const { b, key, writable } = await bound();
      const e = entriesOf(b);
      if (!b.worklogs || !e || e.model !== "entries" || e.write.mode !== "entry" || !writable) return;
      const found = await b.findIssue(meta(), { key });
      if (found.kind !== "found") throw new Error("no issue");
      const ref = refOf(found.issue);
      const before = b.worklogs.changed ? (await readPass((q) => b.worklogs!.changed!(meta(), q), null)).checkpoint : null;
      const made = await b.worklogs.create!(meta(), ref, { time: timeFor(e.shape, 5400), comment: "conformance" }, { idempotencyKey: "k-1" });
      expect(made.span).toMatchObject({ kind: e.shape, seconds: 5400 });
      expect((await b.worklogs.list(meta(), ref)).map((w) => w.remoteId)).toContain(made.remoteId);
      if (e.idempotency === "native") {
        const again = await b.worklogs.create!(meta(), ref, { time: timeFor(e.shape, 5400), comment: "conformance" }, { idempotencyKey: "k-1" });
        expect(again.remoteId, "a retried create with the same key").toBe(made.remoteId);
      }
      if (b.worklogs.update) {
        const version = made.version ?? undefined;
        if (e.concurrency === "revision") expect(await kindOf(b.worklogs.update(meta(), ref, made.remoteId, { time: timeFor(e.shape, 60), comment: "x" }, { expectedVersion: "stale" }))).toBe("conflict");
        const changed = await b.worklogs.update(meta(), ref, made.remoteId, { time: timeFor(e.shape, 1800), comment: "changed" }, { expectedVersion: version });
        expect(changed.span.seconds).toBe(1800);
      }
      if (b.worklogs.changed) {
        const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), before);
        expect(feed.items.map((w) => w.remoteId)).toContain(made.remoteId);
      }
      if (e.write.delete && b.worklogs.delete) {
        await b.worklogs.delete(meta(), ref, made.remoteId, {});
        await b.worklogs.delete(meta(), ref, made.remoteId, {});
        expect((await b.worklogs.list(meta(), ref)).map((w) => w.remoteId)).not.toContain(made.remoteId);
        if (b.worklogs.changed && e.feed.kind === "incremental" && e.feed.removals) {
          const feed = await readPass((q) => b.worklogs!.changed!(meta(), q), before);
          expect(feed.gone.map((g) => g.remoteId)).toContain(made.remoteId);
        }
      }
    });

    it("writes comments from markdown; conversion warnings never carry server details", async () => {
      const { b, key, writable } = await bound();
      if (!b.comments?.add || !writable) return;
      const found = await b.findIssue(meta(), { key });
      if (found.kind !== "found") throw new Error("no issue");
      const { comment, warnings } = await b.comments.add(meta(), refOf(found.issue), markdown("Checked **twice**\n\n| a | b |\n|---|---|"), { idempotencyKey: "c-1" });
      for (const w of warnings) expect(w).not.toHaveProperty("serverDetail");
      if (comment) expect((await b.comments.list(meta(), refOf(found.issue))).map((c) => c.id)).toContain(comment.id);
    });

    it("edits its own comment when it says it can: the list gives the new text", async () => {
      const { b, key, writable } = await bound();
      if (!b.comments?.add || !b.comments.edit || !writable) return;
      const found = await b.findIssue(meta(), { key });
      if (found.kind !== "found") throw new Error("no issue");
      const ref = refOf(found.issue);
      const { comment } = await b.comments.add(meta(), ref, markdown("First words"), { idempotencyKey: "c-edit" });
      if (!comment) return;
      const { warnings } = await b.comments.edit(meta(), ref, comment.id, markdown("Second thoughts"));
      for (const w of warnings) expect(w).not.toHaveProperty("serverDetail");
      const after = (await b.comments.list(meta(), ref)).find((c) => c.id === comment.id);
      const text = after && (after.body.kind === "text" ? after.body.text : after.body.preview);
      expect(text).toContain("Second thoughts");
    });

    it("stops when the caller cancels: a cancelled call fails as cancelled", async () => {
      const { b } = await bound();
      const ctl = new AbortController();
      ctl.abort();
      expect(await kindOf(b.verify(meta(ctl.signal)))).toBe("cancelled");
    });
  });
}

type SinkSetup<T extends TimeSinkType, O> = {
  provider: TimeSinkProvider<T, O>;
  conn: StoredSinkConn<T>;
  ref: ExternalRef;
  writable: boolean;
};

export function sinkConformance<T extends TimeSinkType, O>(name: string, setup: () => Promise<SinkSetup<T, O>>) {
  const bound = async () => {
    const s = await setup();
    return { ...s, b: bindSink(s.provider, s.conn) };
  };

  describe(`time sink conformance: ${name}`, () => {
    it("holds to the contract: capabilities valid, operations present exactly as declared, all callable", async () => {
      const { provider } = await setup();
      expect(providerProblems(provider)).toEqual([]);
    });

    it("knows who the credentials belong to, and its probe narrows the provider", async () => {
      const { b } = await bound();
      expect((await b.verify(meta())).remoteId).toMatch(/\S/);
      await b.probe(meta());
    });

    it("keeps an entry pointing back at its issue, as precisely as it says, and lets it go", async () => {
      const { b, ref, writable } = await bound();
      const e = b.capabilities.entries;
      if (!writable || e.model !== "entries" || e.write.mode !== "entry" || !b.entries.create) return;
      const target = b.capabilities.target.use === "none" ? null : b.targets ? (await b.targets(meta(), "", 10)).items[0] ?? null : null;
      if (b.capabilities.target.use === "required") expect(target, "a required target can be found").not.toBeNull();
      const activity = e.activities.write && b.entries.activities ? (await b.entries.activities(meta(), { target: target ?? undefined }, 50)).items[0]?.id : undefined;
      const made = await b.entries.create(meta(), ref, target, { time: timeFor(e.shape, 3600), comment: "conformance", activityId: activity }, { idempotencyKey: "s-1" });
      expect(made.span).toMatchObject({ kind: e.shape, seconds: 3600 });
      expect(made.issue?.remoteId ?? made.issue?.key).toBeTruthy();
      const list = await b.entries.list(meta(), aroundSpan());
      expect(list.map((x) => x.remoteId)).toContain(made.remoteId);
      if (b.entries.update) expect((await b.entries.update(meta(), made.remoteId, { time: timeFor(e.shape, 1800), comment: "c", activityId: activity }, {})).span.seconds).toBe(1800);
      if (b.entries.delete) {
        await b.entries.delete(meta(), made.remoteId, {});
        await b.entries.delete(meta(), made.remoteId, {});
        expect((await b.entries.list(meta(), aroundSpan())).map((x) => x.remoteId)).not.toContain(made.remoteId);
      }
    });
  });
}

type StatusHistorySetup = {
  b: BoundTracker;
  /** An issue of the user's on the service */
  ref: IssueRef;
  /** Someone moves the issue to another status, then to a third */
  moveTwice: () => Promise<void> | void;
  /** Statuses an issue can have that statuses() doesn't list (monday's blank) */
  alsoStatuses?: string[];
};

/** A tracker's status history speaks the ids of its statuses and ends where the issue is (estimates read work time from it). */
export function statusHistoryConformance(name: string, setup: () => Promise<StatusHistorySetup>) {
  describe(`status history: ${name}`, () => {
    it("every tracker's status history uses the ids of its statuses", async () => {
      const { b, ref, moveTwice, alsoStatuses = [] } = await setup();
      await moveTwice();
      const known = new Set<string>(alsoStatuses);
      if (b.capabilities.statuses) {
        const { activeSources } = await b.probe(meta());
        for (const source of activeSources) for (const s of await b.statuses!(meta(), source)) known.add(s.id);
      }
      const issue = await b.getIssue(meta(), ref);
      if (!issue) throw new Error("the issue is gone");
      known.add(issue.status.id);
      const steps = await b.statusHistory!(meta(), ref);
      expect(steps.length).toBeGreaterThanOrEqual(2);
      steps.forEach((s, i) => {
        expect(known.has(s.to.id), `step ${i}: ${s.to.id} is not a status`).toBe(true);
        if (s.from) expect(known.has(s.from.id), `step ${i}: ${s.from.id} is not a status`).toBe(true);
        expect(s.from?.id).not.toBe(s.to.id);
        if (i > 0) expect(s.from?.id, `step ${i} does not follow the one before`).toBe(steps[i - 1].to.id);
      });
      expect(steps.at(-1)?.to.id).toBe(issue.status.id);
    });
  });
}
