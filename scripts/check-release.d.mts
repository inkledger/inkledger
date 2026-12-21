// Types of scripts/check-release.mjs for its tests (api/updaterManifest.test.ts).
export const PUBKEY_PLACEHOLDER: string;
export function isMinisignPubkey(pubkey: unknown): boolean;
export function orderProblems(needs: Record<string, string[]>): string[];
export function desktopProblems(workflow: string): string[];
export function jobNeeds(workflow: string): Record<string, string[]>;
export function releaseProblems(root: string, tag: string): string[];
