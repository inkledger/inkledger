import { people, personKey, type PersonPick } from "@/lib/urlCodecs";

/** How a person picked is shown (learnt from the catalogue, a search, or their issues). */
export type PersonInfo = { name: string; handle: string | null };

/**
 * The people picked in the People filter (oversight), shared by the Board and the Issues list for the
 * tab's session (sessionStorage): a page whose URL names no one starts from them, so the selection
 * follows the user from one page to the other. The URL stays the source of truth once it names some
 * (a link, Back), and what a page sets or clears is written here in the same step as its URL.
 * Their names go along, or someone found by a search would arrive on the other page as a bare id.
 */
const KEY = "ikl-people";

/** The people a "who" value names (none for "" or what is malformed). */
export const parsePeople = (who: string): readonly PersonPick[] => (who === "" ? [] : (people.parse(who) ?? []));
const MAX_NAMES = 200;

type Kept = { who: string; names: Record<string, PersonInfo> };

const isInfo = (v: unknown): v is PersonInfo =>
  typeof v === "object" && v !== null && typeof (v as PersonInfo).name === "string" && ((v as PersonInfo).handle === null || typeof (v as PersonInfo).handle === "string");

function load(): Kept {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return { who: "", names: {} };
    const { who, names } = raw as { who?: unknown; names?: unknown };
    const kept: Record<string, PersonInfo> = {};
    if (typeof names === "object" && names !== null) for (const [k, v] of Object.entries(names)) if (isInfo(v)) kept[k] = { name: v.name, handle: v.handle };
    // Read through the codec: anything malformed is left out.
    return { who: typeof who === "string" ? people.format(parsePeople(who)) : "", names: kept };
  } catch {
    return { who: "", names: {} };
  }
}

let kept: Kept | null = null;
let namesMap: ReadonlyMap<string, PersonInfo> = new Map();
const listeners = new Set<() => void>();
const now = (): Kept => {
  if (kept === null) {
    kept = load();
    namesMap = new Map(Object.entries(kept.names));
  }
  return kept;
};

function save(next: Kept) {
  kept = next;
  namesMap = new Map(Object.entries(next.names));
  try {
    if (next.who === "" && Object.keys(next.names).length === 0) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // No storage: kept for this page load only.
  }
  listeners.forEach(l => l());
}

export const peopleSelection = {
  /** The people picked, as the URL writes them ("": none, my own issues). */
  get: (): string => now().who,
  /** Their names as learnt so far (by personKey). */
  names: (): ReadonlyMap<string, PersonInfo> => {
    now();
    return namesMap;
  },
  /** The page's new selection, written with its URL (none: back to my own on every page). */
  set(who: readonly PersonPick[]) {
    const value = people.format(who);
    if (value !== now().who) save({ ...now(), who: value });
  },
  /** A person's name, from the picker or their issues. */
  learn(p: PersonPick, info: PersonInfo) {
    const k = personKey(p);
    const had = now().names[k];
    if (had && had.name === info.name && had.handle === info.handle) return;
    // The newest last, at most MAX_NAMES.
    const entries = Object.entries(now().names).filter(([key]) => key !== k);
    save({ ...now(), names: Object.fromEntries([...entries, [k, info] as const].slice(-MAX_NAMES)) });
  },
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  /** Tests: forget what was read (the next read loads sessionStorage again). */
  reset() {
    kept = null;
    namesMap = new Map();
  },
};

/**
 * A page's people on arrival or after a move in its history: those its URL names (and, when they differ
 * from what is remembered, they are remembered: the URL wins); none named, the remembered ones (seeded
 * into its URL). Nobody may be picked without the permission: nothing then.
 */
export function arrival(urlWho: string, remembered: string, mayOversee: boolean): { show: string; act: "remember" | "seed" | null } {
  if (!mayOversee) return { show: "", act: null };
  if (urlWho !== "") return { show: urlWho, act: urlWho === remembered ? null : "remember" };
  return remembered === "" ? { show: "", act: null } : { show: remembered, act: "seed" };
}
