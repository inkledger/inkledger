/** A person in the settings lists: their display name, else their username. */
export const personName = (p: { displayName: string | null; username?: string | null }): string => p.displayName || (p.username ?? "");
