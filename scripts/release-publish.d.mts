// Types of scripts/release-publish.mjs for its tests (api/releasePublish.test.ts).
export type Release = {
  publishedAt(): Promise<string>;
  assets(): Promise<{ name: string; sha256: string }[]>;
  read(name: string): Promise<string>;
  upload(file: string): Promise<void>;
};
export function publish(o: { builtDir: string; version: string; gh: Release; dir: string }): Promise<string[]>;
