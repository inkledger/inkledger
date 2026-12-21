import { z } from "zod";

/**
 * The Desk: up to six issues side by side, laid out like windows snapped on a desktop. A layout is
 * one of a few fixed arrangements (halves, thirds, rows, one big and the others beside it, quarters,
 * two rows of different counts, grids of six) with the size of each of its columns and rows; slot i
 * of the arrangement holds pane i, an issue or an empty slot (a place kept free to open an issue in).
 * Pure: shared by the page and the server, which stores the desk.
 */

export const DESK_MAX_PANES = 6;
export const DESK_MAX_PARKED = 8;
/** The smallest share of the desk a pane may take across (or down). */
export const MIN_TRACK = 0.15;

/** By pane count, in the order they are offered; a stored id stays valid forever (old desks keep theirs). */
export const PRESET_IDS = [
  "single",
  "cols-2",
  "rows-2",
  "cols-3",
  "rows-3",
  "main-left",
  "main-right",
  "main-top",
  "main-bottom",
  "cols-4",
  "rows-4",
  "quad",
  "main-left-3",
  "main-right-3",
  "main-top-3",
  "main-bottom-3",
  "main-left-4",
  "main-right-4",
  "top-3-bottom-2",
  "top-2-bottom-3",
  "grid-3x2",
  "grid-2x3",
] as const;
export type PresetId = (typeof PRESET_IDS)[number];

/**
 * Each cell of the grid names the slot (0-based) that covers it. A slot may span cells: two rows
 * of different counts ("three above two") lie on six columns, each pane over two or three of them.
 */
export type Preset = { id: PresetId; slots: number; areas: readonly (readonly number[])[] };

const preset = (id: PresetId, areas: readonly (readonly number[])[]): Preset => ({ id, slots: new Set(areas.flat()).size, areas });

export const PRESETS: Record<PresetId, Preset> = {
  single: preset("single", [[0]]),
  "cols-2": preset("cols-2", [[0, 1]]),
  "rows-2": preset("rows-2", [[0], [1]]),
  "cols-3": preset("cols-3", [[0, 1, 2]]),
  "rows-3": preset("rows-3", [[0], [1], [2]]),
  "main-left": preset("main-left", [[0, 1], [0, 2]]),
  "main-right": preset("main-right", [[1, 0], [2, 0]]),
  "main-top": preset("main-top", [[0, 0], [1, 2]]),
  "main-bottom": preset("main-bottom", [[1, 2], [0, 0]]),
  "cols-4": preset("cols-4", [[0, 1, 2, 3]]),
  "rows-4": preset("rows-4", [[0], [1], [2], [3]]),
  quad: preset("quad", [[0, 1], [2, 3]]),
  "main-left-3": preset("main-left-3", [[0, 1], [0, 2], [0, 3]]),
  "main-right-3": preset("main-right-3", [[1, 0], [2, 0], [3, 0]]),
  "main-top-3": preset("main-top-3", [[0, 0, 0], [1, 2, 3]]),
  "main-bottom-3": preset("main-bottom-3", [[1, 2, 3], [0, 0, 0]]),
  "main-left-4": preset("main-left-4", [[0, 1, 2], [0, 3, 4]]),
  "main-right-4": preset("main-right-4", [[1, 2, 0], [3, 4, 0]]),
  "top-3-bottom-2": preset("top-3-bottom-2", [[0, 0, 1, 1, 2, 2], [3, 3, 3, 4, 4, 4]]),
  "top-2-bottom-3": preset("top-2-bottom-3", [[0, 0, 0, 1, 1, 1], [2, 2, 3, 3, 4, 4]]),
  "grid-3x2": preset("grid-3x2", [[0, 1, 2], [3, 4, 5]]),
  "grid-2x3": preset("grid-2x3", [[0, 1], [2, 3], [4, 5]]),
};

/** The arrangements for a number of panes, in the order they are offered. */
export function presetsFor(n: number): PresetId[] {
  return PRESET_IDS.filter(id => PRESETS[id].slots === n);
}

const isPresetId = (id: string): id is PresetId => (PRESET_IDS as readonly string[]).includes(id);

const DEFAULT_FOR: Record<number, PresetId> = { 0: "single", 1: "single", 2: "cols-2", 3: "main-left", 4: "quad", 5: "main-left-4", 6: "grid-3x2" };
export const defaultPreset = (n: number): PresetId => DEFAULT_FOR[Math.min(Math.max(n, 0), DESK_MAX_PANES)];

export type Tracks = { cols: number[]; rows: number[] };

const even = (count: number) => Array.from({ length: count }, () => 1 / count);
export const defaultTracks = (id: PresetId): Tracks => ({ cols: even(PRESETS[id].areas[0].length), rows: even(PRESETS[id].areas.length) });

/** The longest issue key the API accepts: owner/repo#12 is at most 211 characters (100 + 100 + number), with headroom. */
export const DESK_KEY_MAX = 220;

export const deskPaneSchema = z.object({
  connectionId: z.number().int().positive(),
  key: z.string().min(1).max(DESK_KEY_MAX),
  remoteId: z.string().max(200).nullable(),
});
export type DeskPane = z.infer<typeof deskPaneSchema>;

/** A slot kept free: "Open an issue here". Its id tells it apart from the desk's other empty slots. */
export const emptySlotSchema = z.object({ empty: z.literal(true), id: z.string().regex(/^\d{1,2}$/) }).strict();
export type EmptySlot = z.infer<typeof emptySlotSchema>;
/**
 * A stored pane this version can't read as an issue or an empty slot: kept as it was (`raw`, written
 * back unchanged, so nothing is lost) and shown marked as not valid, with the `reason`, until the user
 * removes it. Never used as an issue.
 */
export const invalidSlotSchema = z.object({ invalid: z.literal(true), id: z.string().regex(/^\d{1,2}$/), reason: z.string().max(40), raw: z.unknown() }).strict();
export type InvalidSlot = z.infer<typeof invalidSlotSchema>;
/** What a slot of the arrangement holds, besides a pane stored in a form this version can't read. */
export type ReadableSlot = DeskPane | EmptySlot;
/** What a slot of the arrangement holds. */
export type DeskSlot = ReadableSlot | InvalidSlot;

export const isEmptySlot = (slot: DeskSlot): slot is EmptySlot => "empty" in slot;
export const isInvalidSlot = (slot: DeskSlot): slot is InvalidSlot => "invalid" in slot;
export const isIssue = (slot: DeskSlot): slot is DeskPane => !isEmptySlot(slot) && !isInvalidSlot(slot);
/** The slots a person put there: an issue or a pane kept as not valid (an empty slot never stands alone). */
const isOccupied = (slot: DeskSlot) => !isEmptySlot(slot);

/** Why a stored pane isn't valid, as a code (the page words it). */
export type InvalidReason = "shape" | "connection" | "key" | "keyTooLong";
export const INVALID_REASONS: readonly InvalidReason[] = ["shape", "connection", "key", "keyTooLong"];

/** What is wrong with a stored pane (checked in the order a person would look: the connection, the key, its length). */
export function invalidReason(raw: unknown): InvalidReason {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "shape";
  const { connectionId, key } = raw as Record<string, unknown>;
  // Neither an issue's fields: some other shape altogether.
  if (connectionId === undefined && key === undefined) return "shape";
  if (!Number.isInteger(connectionId) || (connectionId as number) <= 0) return "connection";
  if (typeof key !== "string" || key.length === 0) return "key";
  if (key.length > DESK_KEY_MAX) return "keyTooLong";
  return "shape";
}
/** The reason of an invalid slot; one a later version wrote that this one doesn't know reads as "shape". */
export const reasonOf = (slot: InvalidSlot): InvalidReason => INVALID_REASONS.find(code => code === slot.reason) ?? "shape";
/** The issues on the desk, in slot order (empty slots left out). */
export const deskIssues = (desk: { panes: readonly DeskSlot[] }): DeskPane[] => desk.panes.filter(isIssue);

/** A new empty slot: the first id the desk's slots don't use yet. */
export function emptySlot(slots: readonly DeskSlot[]): EmptySlot {
  const used = new Set(slots.filter(isEmptySlot).map(slot => slot.id));
  let n = 1;
  while (used.has(String(n))) n++;
  return { empty: true, id: String(n) };
}

const readableSlotSchema = z.union([deskPaneSchema, emptySlotSchema]);

/** The stored desk with each pane that isn't readable wrapped as an invalid slot (one that reads now again is unwrapped). */
function markInvalid(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || !("panes" in raw) || !Array.isArray(raw.panes)) return raw;
  const used = new Set<string>();
  for (const pane of raw.panes) {
    const kept = invalidSlotSchema.safeParse(pane);
    if (kept.success) used.add(kept.data.id);
  }
  const fresh = () => {
    let n = 1;
    while (used.has(String(n))) n++;
    used.add(String(n));
    return String(n);
  };
  const panes = (raw.panes as unknown[]).map(pane => {
    if (readableSlotSchema.safeParse(pane).success) return pane;
    const kept = invalidSlotSchema.safeParse(pane);
    if (kept.success) return readableSlotSchema.safeParse(kept.data.raw).success ? kept.data.raw : pane;
    return { invalid: true, id: fresh(), reason: invalidReason(pane), raw: pane };
  });
  return { ...raw, panes };
}

const tracksSchema = z.object({ cols: z.array(z.number()).max(6), rows: z.array(z.number()).max(6) });

export const deskLayoutSchema = z.object({
  v: z.literal(1),
  // Any name: one this version doesn't know (a later one's) is read as the default for the count.
  preset: z.string().max(40),
  tracks: z.record(z.string(), tracksSchema),
  panes: z.array(z.union([deskPaneSchema, emptySlotSchema, invalidSlotSchema])).max(20),
  parked: z.array(deskPaneSchema).max(40),
  maximized: z.string().nullable(),
  compare: z.boolean(),
  onlyDifferences: z.boolean(),
  noteId: z.uuid().nullable(),
});
export type DeskLayout = Omit<z.infer<typeof deskLayoutSchema>, "preset" | "tracks"> & { preset: PresetId; tracks: Partial<Record<PresetId, Tracks>> };

/** A slot's id on the desk: the issue's connection and key, "empty-N" or "invalid-N". */
export const paneId = (slot: Pick<DeskPane, "connectionId" | "key"> | EmptySlot | InvalidSlot) =>
  "empty" in slot ? `empty-${slot.id}` : "invalid" in slot ? `invalid-${slot.id}` : `${slot.connectionId}:${slot.key}`;

export const emptyDesk = (): DeskLayout => ({ v: 1, preset: "single", tracks: {}, panes: [], parked: [], maximized: null, compare: false, onlyDifferences: false, noteId: null });

/**
 * The smallest share a column (or row) of an arrangement may take: MIN_TRACK, or less where every
 * pane spans several of them (three above two: each pane covers two or three of six columns), so
 * that no pane is ever thinner than MIN_TRACK.
 */
export function minTrackOf(id: PresetId, axis: keyof Tracks): number {
  const { areas, slots } = PRESETS[id];
  const lines = axis === "cols" ? areas : areas[0].map((_, c) => areas.map(row => row[c]));
  // The fewest tracks any pane covers along this axis, in any line across it.
  let span = Infinity;
  for (let slot = 0; slot < slots; slot++) for (const line of lines) {
    const count = line.filter(cell => cell === slot).length;
    if (count) span = Math.min(span, count);
  }
  return MIN_TRACK / (Number.isFinite(span) ? span : 1);
}

/** Shares that add up to 1, none under `min`; null when they can't be read as such. */
function cleanTracks(values: readonly number[], count: number, min: number): number[] | null {
  if (values.length !== count || values.some(value => !Number.isFinite(value) || value <= 0)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  let shares = values.map(value => value / total);
  // Raising the small ones takes from the others in proportion: at most a few rounds for six tracks.
  for (let round = 0; round < count && shares.some(share => share < min - 1e-9); round++) {
    const low = shares.map(share => share < min);
    const needed = shares.reduce((sum, share, i) => sum + (low[i] ? min - share : 0), 0);
    const spare = shares.reduce((sum, share, i) => sum + (low[i] ? 0 : share - min), 0);
    if (spare <= 0) return even(count);
    shares = shares.map((share, i) => (low[i] ? min : share - (needed * (share - min)) / spare));
  }
  return shares;
}

/**
 * Any stored or sent desk made safe to draw: unknown fields and arrangements dropped, the same issue
 * (or empty slot) never twice, at most six slots (the issues beyond parked) and eight parked, an
 * arrangement known to this version that has as many slots as panes, sizes that add up and none too
 * thin. Empty slots stay only beside an issue: a desk of empty slots alone is an empty desk. A pane
 * that can't be read is kept as it was, marked not valid (see InvalidSlot), not dropped and not
 * the reason to reset the desk.
 */
export function normalizeDesk(raw: unknown): DeskLayout {
  const parsed = deskLayoutSchema.safeParse(markInvalid(raw));
  if (!parsed.success) return emptyDesk();
  const value = parsed.data;
  const seen = new Set<string>();
  const unique = <T extends DeskSlot>(panes: readonly T[]) => panes.filter(pane => !seen.has(paneId(pane)) && seen.add(paneId(pane)));
  const shown = unique(value.panes);
  const panes = shown.slice(0, DESK_MAX_PANES).some(isOccupied) ? shown.slice(0, DESK_MAX_PANES) : [];
  const parked = [...shown.slice(DESK_MAX_PANES).filter(isIssue), ...unique(value.parked)].slice(0, DESK_MAX_PARKED);
  const preset = isPresetId(value.preset) && PRESETS[value.preset].slots === Math.max(panes.length, 1) ? value.preset : defaultPreset(panes.length);
  const tracks: Partial<Record<PresetId, Tracks>> = {};
  for (const id of PRESET_IDS) {
    const stored = value.tracks[id];
    if (!stored) continue;
    const cols = cleanTracks(stored.cols, PRESETS[id].areas[0].length, minTrackOf(id, "cols"));
    const rows = cleanTracks(stored.rows, PRESETS[id].areas.length, minTrackOf(id, "rows"));
    if (cols && rows) tracks[id] = { cols, rows };
  }
  const maximized = value.maximized && panes.some(pane => isIssue(pane) && paneId(pane) === value.maximized) ? value.maximized : null;
  return { v: 1, preset, tracks, panes, parked, maximized, compare: value.compare, onlyDifferences: value.onlyDifferences, noteId: value.noteId };
}

export const tracksOf = (desk: DeskLayout, id: PresetId = desk.preset): Tracks => desk.tracks[id] ?? defaultTracks(id);

export type Rect = { x: number; y: number; w: number; h: number };

const starts = (shares: readonly number[]) => shares.map((_, i) => shares.slice(0, i).reduce((sum, share) => sum + share, 0));

/** Where each slot sits on a desk of size 1×1. */
export function slotRects(id: PresetId, tracks: Tracks = defaultTracks(id)): Rect[] {
  const { areas, slots } = PRESETS[id];
  const x = starts(tracks.cols);
  const y = starts(tracks.rows);
  return Array.from({ length: slots }, (_, slot) => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    areas.forEach((row, r) => row.forEach((cell, c) => {
      if (cell !== slot) return;
      left = Math.min(left, x[c]);
      top = Math.min(top, y[r]);
      right = Math.max(right, x[c] + tracks.cols[c]);
      bottom = Math.max(bottom, y[r] + tracks.rows[r]);
    }));
    return { x: left, y: top, w: right - left, h: bottom - top };
  });
}

/** A line between two columns (axis "cols") or rows, over the tracks of the other axis it separates. */
export type Divider = { axis: "cols" | "rows"; index: number; from: number; to: number };

/** The draggable lines of an arrangement: one per stretch where the cells on its two sides differ. */
export function dividersOf(id: PresetId): Divider[] {
  const { areas } = PRESETS[id];
  const found: Divider[] = [];
  const add = (axis: Divider["axis"], index: number, separates: (along: number) => boolean, length: number) => {
    let start = -1;
    for (let along = 0; along <= length; along++) {
      const differs = along < length && separates(along);
      if (differs && start < 0) start = along;
      if (!differs && start >= 0) {
        found.push({ axis, index, from: start, to: along });
        start = -1;
      }
    }
  };
  const cols = areas[0].length;
  for (let index = 0; index < cols - 1; index++) add("cols", index, row => areas[row][index] !== areas[row][index + 1], areas.length);
  for (let index = 0; index < areas.length - 1; index++) add("rows", index, col => areas[index][col] !== areas[index + 1][col], cols);
  return found;
}

/** Moves the line after track `index` by `delta` (a share of the desk), never making a track thinner than `min`. */
export function resizeTracks(shares: readonly number[], index: number, delta: number, min = MIN_TRACK): number[] {
  if (index < 0 || index >= shares.length - 1) return [...shares];
  const pair = shares[index] + shares[index + 1];
  const first = Math.min(Math.max(shares[index] + delta, min), pair - min);
  return shares.map((share, i) => (i === index ? first : i === index + 1 ? pair - first : share));
}

/** Sets the size of one line of the current arrangement. */
export function resizeDivider(desk: DeskLayout, axis: Divider["axis"], index: number, delta: number): DeskLayout {
  const current = tracksOf(desk);
  return { ...desk, tracks: { ...desk.tracks, [desk.preset]: { ...current, [axis]: resizeTracks(current[axis], index, delta, minTrackOf(desk.preset, axis)) } } };
}

/**
 * Another arrangement: one with more slots than the desk has keeps the extra ones empty, one with
 * fewer drops empty slots from the end; never fewer slots than issues.
 */
export function setPreset(desk: DeskLayout, id: PresetId): DeskLayout {
  const slots = PRESETS[id].slots;
  if (slots < Math.max(desk.panes.filter(isOccupied).length, 1)) return desk;
  if (!desk.panes.length) return slots === 1 ? { ...desk, preset: id } : desk;
  // The empty slots past what fits go, the last ones first.
  let extra = desk.panes.length - slots;
  let panes = [...desk.panes].reverse().filter(pane => !(extra > 0 && isEmptySlot(pane) && extra--)).reverse();
  while (panes.length < slots) panes = [...panes, emptySlot(panes)];
  return { ...desk, preset: id, panes };
}

/** The arrangement after the pane count changed: the same one when it still fits, else the default. */
const presetAfter = (desk: DeskLayout, n: number): PresetId => (PRESETS[desk.preset].slots === Math.max(n, 1) ? desk.preset : defaultPreset(n));

/** The desk with these slots: none when no issue is left among them (empty slots never stand alone). */
const withSlots = (desk: DeskLayout, slots: DeskSlot[]): DeskLayout => {
  const panes = slots.some(isOccupied) ? slots : [];
  return { ...desk, panes, preset: presetAfter(desk, panes.length) };
};

/**
 * Opens an issue on the desk: already there, nothing changes; parked, it comes back; the first
 * empty slot takes it; a full desk parks its last pane.
 */
export function addPane(desk: DeskLayout, pane: DeskPane): DeskLayout {
  const id = paneId(pane);
  if (desk.panes.some(item => paneId(item) === id)) return desk;
  const parked = desk.parked.filter(item => paneId(item) !== id);
  const free = desk.panes.findIndex(isEmptySlot);
  if (free >= 0) return { ...desk, panes: desk.panes.map((item, i) => (i === free ? pane : item)), parked };
  if (desk.panes.length < DESK_MAX_PANES) {
    const panes = [...desk.panes, pane];
    return { ...desk, panes, parked, preset: presetAfter(desk, panes.length) };
  }
  // The last issue goes to the tray (a pane kept as not valid has no place there).
  const last = desk.panes.map(isIssue).lastIndexOf(true);
  const out = desk.panes[last >= 0 ? last : desk.panes.length - 1];
  return park({ ...desk, parked }, paneId(out), pane);
}

/** Takes an issue (or an empty slot) off the desk. */
export function removePane(desk: DeskLayout, id: string): DeskLayout {
  return {
    ...withSlots(desk, desk.panes.filter(pane => paneId(pane) !== id)),
    parked: desk.parked.filter(pane => paneId(pane) !== id),
    maximized: desk.maximized === id ? null : desk.maximized,
  };
}

/** Moves a pane to the tray (an empty slot is only closed); `replacement` (or nothing) takes its slot. */
export function park(desk: DeskLayout, id: string, replacement?: DeskPane): DeskLayout {
  const at = desk.panes.findIndex(pane => paneId(pane) === id);
  if (at < 0) return desk;
  const out = desk.panes[at];
  // A pane kept as not valid is only removed, by the user (removePane): the tray can't hold it.
  if (isInvalidSlot(out)) return desk;
  const slots = replacement ? desk.panes.map((pane, i) => (i === at ? replacement : pane)) : desk.panes.filter((_, i) => i !== at);
  const kept = desk.parked.filter(pane => paneId(pane) !== id && (!replacement || paneId(pane) !== paneId(replacement)));
  const parked = (isIssue(out) ? [out, ...kept] : kept).slice(0, DESK_MAX_PARKED);
  return { ...withSlots(desk, slots), parked, maximized: desk.maximized === id ? null : desk.maximized };
}

/** Brings a parked issue back: in place of `replacing` when given, else as an issue added (an empty slot, or the last pane of a full desk). */
export function unpark(desk: DeskLayout, id: string, replacing?: string): DeskLayout {
  const pane = desk.parked.find(item => paneId(item) === id);
  if (!pane) return desk;
  const rest = { ...desk, parked: desk.parked.filter(item => paneId(item) !== id) };
  return replacing ? park(rest, replacing, pane) : addPane(rest, pane);
}

export function maximize(desk: DeskLayout, id: string | null): DeskLayout {
  return { ...desk, maximized: id && desk.panes.some(pane => isIssue(pane) && paneId(pane) === id) ? id : null };
}

/**
 * The desk as `slots` in arrangement `preset` (as many as it has): the issues that were on it and
 * aren't among them go first in the tray, nothing is maximized.
 */
function arrange(desk: DeskLayout, slots: DeskSlot[], preset: PresetId): DeskLayout {
  const ids = new Set(slots.map(paneId));
  const out = deskIssues(desk).filter(pane => !ids.has(paneId(pane)));
  const outIds = new Set(out.map(paneId));
  const parked = [...out, ...desk.parked.filter(pane => !ids.has(paneId(pane)) && !outIds.has(paneId(pane)))].slice(0, DESK_MAX_PARKED);
  return { ...desk, preset, panes: slots, parked, maximized: null };
}

/**
 * An issue sent to the desk from its own page: in slot `slot` of `preset`, the desk's other issues
 * in the other slots in their order while they fit (the rest parked), empty slots for what is left.
 * Already on the desk or parked, it moves there.
 */
export function placeIssue(desk: DeskLayout, pane: DeskPane, preset: PresetId, slot: number): DeskLayout {
  const count = PRESETS[preset].slots;
  if (slot < 0 || slot >= count) return desk;
  const others: DeskSlot[] = desk.panes.filter(isOccupied).filter(item => paneId(item) !== paneId(pane)).slice(0, count - 1);
  while (others.length < count - 1) others.push(emptySlot(others));
  return arrange(desk, [...others.slice(0, slot), pane, ...others.slice(slot)], preset);
}

/** Two issues side by side (an issue's page and the one Shift-clicked on it); the desk's others parked. */
export function sideBySide(desk: DeskLayout, first: DeskPane, second: DeskPane): DeskLayout {
  return paneId(first) === paneId(second) ? placeIssue(desk, first, "single", 0) : arrange(desk, [first, second], "cols-2");
}

/** Issues picked together (the Issues list's selection), side by side in the default arrangement for their count; the desk's others parked. */
export function openTogether(desk: DeskLayout, panes: readonly DeskPane[]): DeskLayout {
  const seen = new Set<string>();
  const shown = panes.filter(pane => !seen.has(paneId(pane)) && seen.add(paneId(pane))).slice(0, DESK_MAX_PANES);
  return shown.length ? arrange(desk, shown, defaultPreset(shown.length)) : desk;
}

const PAGE_ORDER: PresetId[] = [
  "cols-2",
  "rows-2",
  "main-left",
  "main-right",
  "cols-3",
  "quad",
  "main-left-3",
  "main-right-3",
  "cols-4",
  "main-left-4",
  "main-right-4",
  "grid-3x2",
  "top-3-bottom-2",
  "top-2-bottom-3",
  "grid-2x3",
  "main-top",
  "main-bottom",
  "rows-3",
  "main-top-3",
  "main-bottom-3",
  "rows-4",
];
/** The arrangements an issue's page offers to send it to, `n` the issues the desk would hold with it: those with room for them all, at most six. */
export const pagePresets = (n: number): PresetId[] => PAGE_ORDER.filter(id => PRESETS[id].slots >= Math.min(Math.max(n, 2), DESK_MAX_PANES)).slice(0, 6);

/**
 * An issue dropped on the desk from outside it (a list, the board): a slot of an arrangement with
 * one more place than the desk has, or a pane's place (it fills an empty slot, parks an issue).
 * Already on the desk, nothing changes.
 */
export function dropIssue(desk: DeskLayout, pane: DeskPane, target: SnapTarget): DeskLayout {
  if (desk.panes.some(item => paneId(item) === paneId(pane))) return desk;
  if (target.kind === "swap") return desk.panes[target.index] ? park(desk, paneId(desk.panes[target.index]), pane) : desk;
  if (PRESETS[target.preset].slots !== desk.panes.length + 1 || target.slot < 0 || target.slot > desk.panes.length) return desk;
  const panes = [...desk.panes.slice(0, target.slot), pane, ...desk.panes.slice(target.slot)];
  return { ...desk, panes, preset: target.preset, parked: desk.parked.filter(item => paneId(item) !== paneId(pane)), maximized: null };
}

export function swapPanes(desk: DeskLayout, a: number, b: number): DeskLayout {
  if (a === b || !desk.panes[a] || !desk.panes[b]) return desk;
  const panes = [...desk.panes];
  [panes[a], panes[b]] = [panes[b], panes[a]];
  return { ...desk, panes };
}

/** Where a dragged pane can go: a slot of an arrangement (the others keep their order), or another pane's place. */
export type SnapTarget = { kind: "slot"; preset: PresetId; slot: number } | { kind: "swap"; index: number };

/** Puts pane `index` where the target says. */
export function applySnap(desk: DeskLayout, index: number, target: SnapTarget): DeskLayout {
  const moving = desk.panes[index];
  if (!moving) return desk;
  if (target.kind === "swap") return swapPanes(desk, index, target.index);
  if (PRESETS[target.preset].slots !== desk.panes.length || target.slot < 0 || target.slot >= desk.panes.length) return desk;
  const others = desk.panes.filter((_, i) => i !== index);
  const panes = [...others.slice(0, target.slot), moving, ...others.slice(target.slot)];
  return { ...desk, panes, preset: target.preset };
}

export type Edge = "left" | "right" | "top" | "bottom" | "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * What each edge and corner of the desk means for n panes (null: nothing there). From three panes an
 * edge makes the pane the big one on that side and a corner one of the small ones opposite it (four:
 * a quarter); six have no big one: corners are the grid's corners, edges the middle of a side.
 */
export function edgeTarget(edge: Edge, n: number): SnapTarget | null {
  const slot = (preset: PresetId, at: number): SnapTarget => ({ kind: "slot", preset, slot: at });
  if (n === 2) {
    const map: Partial<Record<Edge, SnapTarget>> = { left: slot("cols-2", 0), right: slot("cols-2", 1), top: slot("rows-2", 0), bottom: slot("rows-2", 1) };
    return map[edge] ?? null;
  }
  if (n === 3) {
    const map: Record<Edge, SnapTarget> = {
      left: slot("main-left", 0), right: slot("main-right", 0), top: slot("main-top", 0), bottom: slot("main-bottom", 0),
      "top-left": slot("main-right", 1), "bottom-left": slot("main-right", 2), "top-right": slot("main-left", 1), "bottom-right": slot("main-left", 2),
    };
    return map[edge];
  }
  if (n === 4) {
    const map: Record<Edge, SnapTarget> = {
      "top-left": slot("quad", 0), "top-right": slot("quad", 1), "bottom-left": slot("quad", 2), "bottom-right": slot("quad", 3),
      left: slot("main-left-3", 0), right: slot("main-right-3", 0), top: slot("main-top-3", 0), bottom: slot("main-bottom-3", 0),
    };
    return map[edge];
  }
  if (n === 5) {
    const map: Record<Edge, SnapTarget> = {
      left: slot("main-left-4", 0), right: slot("main-right-4", 0), top: slot("top-2-bottom-3", 0), bottom: slot("top-3-bottom-2", 3),
      "top-left": slot("main-right-4", 1), "bottom-left": slot("main-right-4", 3), "top-right": slot("main-left-4", 2), "bottom-right": slot("main-left-4", 4),
    };
    return map[edge];
  }
  if (n === 6) {
    const map: Record<Edge, SnapTarget> = {
      "top-left": slot("grid-3x2", 0), "top-right": slot("grid-3x2", 2), "bottom-left": slot("grid-3x2", 3), "bottom-right": slot("grid-3x2", 5),
      left: slot("grid-2x3", 2), right: slot("grid-2x3", 3), top: slot("grid-3x2", 1), bottom: slot("grid-3x2", 4),
    };
    return map[edge];
  }
  return null;
}

/** Every place a pane can be sent with n panes, in reading order: for the keyboard and the "Move to" menu. */
export function snapTargets(n: number): SnapTarget[] {
  return presetsFor(n).flatMap(preset => Array.from({ length: n }, (_, slot): SnapTarget => ({ kind: "slot", preset, slot })));
}

/** Two targets that name the same place. */
export const sameTarget = (a: SnapTarget | null, b: SnapTarget | null): boolean =>
  a === b || (!!a && !!b && (a.kind === "swap" ? b.kind === "swap" && a.index === b.index : b.kind === "slot" && a.preset === b.preset && a.slot === b.slot));

/**
 * Every place pane `index` can be moved to, for the keyboard: the slots of every arrangement in
 * reading order (where it is now among them), then the other panes' places; a place that would
 * give the same desk as an earlier one is left out.
 */
export function moveTargets(desk: DeskLayout, index: number): SnapTarget[] {
  if (!desk.panes[index]) return [];
  const swaps = desk.panes.flatMap((_, other): SnapTarget[] => (other === index ? [] : [{ kind: "swap", index: other }]));
  const seen = new Set<string>();
  return [...snapTargets(desk.panes.length), ...swaps].filter(target => {
    const after = applySnap(desk, index, target);
    const result = `${after.preset} ${after.panes.map(paneId).join(" ")}`;
    if (seen.has(result)) return false;
    seen.add(result);
    return true;
  });
}

/**
 * What lies under the pointer while a pane is dragged (point and rects on a 1×1 desk): an edge band
 * (`band` of the desk; a corner where two meet) snaps there; the middle of another pane swaps with it.
 */
export function zoneAt(point: { x: number; y: number }, n: number, paneRects: readonly Rect[], dragged: number | null, band = 0.18): SnapTarget | null {
  const nearLeft = point.x < band, nearRight = point.x > 1 - band, nearTop = point.y < band, nearBottom = point.y > 1 - band;
  const vertical = nearTop ? "top" : nearBottom ? "bottom" : null;
  const horizontal = nearLeft ? "left" : nearRight ? "right" : null;
  const edge: Edge | null = vertical && horizontal ? `${vertical}-${horizontal}` : vertical ?? horizontal;
  if (edge) {
    const target = edgeTarget(edge, n);
    // A corner with no meaning of its own for this count falls back to its side.
    return target ?? (vertical && horizontal ? edgeTarget(horizontal, n) : null);
  }
  const inner = paneRects.findIndex((rect, i) => i !== dragged && point.x > rect.x + rect.w * 0.2 && point.x < rect.x + rect.w * 0.8 && point.y > rect.y + rect.h * 0.2 && point.y < rect.y + rect.h * 0.8);
  return inner >= 0 ? { kind: "swap", index: inner } : null;
}

/** The arrangements to draw instead of each one when it doesn't fit, closest first (as many slots). */
const FALLBACKS: Record<PresetId, PresetId[]> = {
  single: [],
  "cols-2": ["rows-2"],
  "rows-2": ["cols-2"],
  "cols-3": ["main-left", "main-top", "rows-3"],
  "rows-3": ["main-top", "main-left", "cols-3"],
  "main-left": ["main-top", "cols-3"],
  "main-right": ["main-top", "cols-3"],
  "main-top": ["main-left", "cols-3"],
  "main-bottom": ["main-left", "cols-3"],
  "cols-4": ["quad", "main-top-3"],
  "rows-4": ["quad", "main-left-3"],
  quad: ["cols-4", "rows-4"],
  "main-left-3": ["main-top-3", "quad"],
  "main-right-3": ["main-top-3", "quad"],
  "main-top-3": ["main-left-3", "quad"],
  "main-bottom-3": ["main-left-3", "quad"],
  "main-left-4": ["top-2-bottom-3", "top-3-bottom-2"],
  "main-right-4": ["top-2-bottom-3", "top-3-bottom-2"],
  "top-3-bottom-2": ["top-2-bottom-3", "main-left-4"],
  "top-2-bottom-3": ["top-3-bottom-2", "main-left-4"],
  "grid-3x2": ["grid-2x3"],
  "grid-2x3": ["grid-3x2"],
};

/**
 * The arrangement drawn on a desk too small for the chosen one (a pane, at even sizes, under
 * `minWidth`×`minHeight`): the closest one with as many slots that fits; when none does, the one
 * that comes nearest (its tightest pane the least short), the chosen one on a tie. The chosen one
 * stays saved.
 */
export function fitPreset(id: PresetId, width: number, height: number, minWidth: number, minHeight: number): PresetId {
  /** How far the tightest pane is from the minimum: 1 or more fits. */
  const room = (candidate: PresetId) => Math.min(...slotRects(candidate).map(rect => Math.min((rect.w * width) / minWidth, (rect.h * height) / minHeight)));
  if (room(id) >= 1) return id;
  const fitting = FALLBACKS[id].find(candidate => room(candidate) >= 1);
  if (fitting) return fitting;
  return FALLBACKS[id].reduce((best, candidate) => (room(candidate) > room(best) ? candidate : best), id);
}
