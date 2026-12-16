// Types of scripts/updater-manifest.mjs for its tests (api/updaterManifest.test.ts).
type Found = { macDmg: string | null; macUpdate: string | null; windowsSetup: string | null; android: string | null };
type Platform = { signature: string; url: string };
export function collect(files: string[], opts?: { partial?: boolean }): Found;
export function manifest(o: { version: string; base: string; notes: string; pubDate: string; macSig: string | null; windowsSig: string | null }): {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, Platform>;
};
export function sums(files: string[]): string;
export function release(o: { builtDir: string; outDir: string; version: string; base?: string; partial?: boolean; notes?: string; pubDate?: string }): string[];
