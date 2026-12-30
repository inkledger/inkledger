export const PACKAGE_FILES: string[];
export function imagesOf(short: string): { app: string; proxy: string; runner: string };
export function refusedIn(files: string[]): string[];
export function releaseOf(o: {
  version: string;
  commit: string;
  fetch: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;
}): Promise<{ released: boolean; why: string }>;
