import type { LanStatus } from "@/lib/native";

/** What switching LAN sharing on or off needs: the desktop's listener and the server's accepted names. */
export type LanDeps = {
  start: (names: string[]) => Promise<LanStatus | undefined>;
  stop: () => Promise<LanStatus | undefined>;
  addHosts: (hosts: string[]) => Promise<unknown>;
  /** The DNS names the server accepts already (Settings › How they reach you). */
  custom: readonly string[];
};

/**
 * LAN sharing switched: the status the switch then shows, and the error to tell when it failed.
 * Started, the server must answer to the names phones will use; when it refuses them the listener
 * is stopped again, so the switch never shows Off while it runs (nor On while nothing answers).
 */
export async function toggleLan(on: boolean, deps: LanDeps): Promise<{ status: LanStatus | null; error?: unknown; started?: boolean }> {
  if (!on) return { status: (await deps.stop()) ?? null };
  const s = await deps.start([...deps.custom]);
  if (!s) return { status: null };
  const hosts = s.addresses.map(a => new URL(a).hostname).filter(h => !deps.custom.includes(h));
  try {
    if (hosts.length) await deps.addHosts(hosts);
  } catch (error) {
    const stopped = await deps.stop().catch(() => s);
    return { status: stopped ?? null, error };
  }
  return { status: s, started: true };
}
