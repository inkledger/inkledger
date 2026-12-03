import type { SlotId } from "./modules";

/** The slot only one module may hold at a time: two scenes behind the Dashboard would stack. */
export const EXCLUSIVE_SLOT: SlotId = "dashboard-backdrop";

/**
 * The other modules holding the backdrop slot, switched off for this user when `id` is switched on
 * (the one switched on last wins). [] when `id` does not hold the slot.
 */
export function backdropRivals(modules: readonly { id: string; slots: readonly SlotId[] }[], id: string): string[] {
  const holds = (m: { slots: readonly SlotId[] }) => m.slots.includes(EXCLUSIVE_SLOT);
  const me = modules.find((m) => m.id === id);
  if (!me || !holds(me)) return [];
  return modules.filter((m) => m.id !== id && holds(m)).map((m) => m.id);
}

/**
 * The one module that draws the backdrop when several still could (switched on before this rule,
 * or granted together): the first by id, the same on every device and every render.
 */
export function backdropHolder<T extends { id: string }>(holders: readonly T[]): T | undefined {
  return [...holders].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}
