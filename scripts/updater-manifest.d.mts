// Types of scripts/updater-manifest.mjs for its tests (api/updaterManifest.test.ts).
type Role = "macArmDmg" | "macArmUpdate" | "macIntelDmg" | "macIntelUpdate" | "windowsSetup" | "android";
type Found = Record<Role, string | null>;
type MacArch = "aarch64" | "x86_64";
export const MAC_BUILDS: Record<MacArch, { artifact: string; target: string }>;
export function macArchOf(file: string): MacArch | null;
type Platform = { signature: string; url: string };
export function collect(files: string[], opts?: { partial?: boolean }): Found;
export function manifest(o: { version: string; base: string; notes: string; pubDate: string; macArmSig: string | null; macIntelSig: string | null; windowsSig: string | null; files: string[] }): {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, Platform>;
  files: string[];
};
export function place(o: { builtDir: string; outDir: string; version: string; partial?: boolean }): string[];
export function sums(files: string[]): string;
export function release(o: { builtDir: string; outDir: string; version: string; base?: string; partial?: boolean; notes?: string; pubDate?: string }): string[];
