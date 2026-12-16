/** The pure parts of scripts/docker-update.mjs's cluster modes (deploy/cluster.yml). */
export type Colour = "blue" | "green";
export const COLOURS: readonly ["blue", "green"];
export function otherColour(colour: Colour): Colour;
export function webService(colour: Colour): string;
export function upstreamConf(colour: Colour, httpsPort?: number): string;
export function colourOf(conf: string | null | undefined): Colour | null;
export function pendingMigrations(journal: unknown, appliedMax: number): string[] | null;
export function pendingMigrationsCompat(pending: string[] | null): { verdict: "compatible" | "breaking"; pending: string[]; reason: string };
export function parseArgs(argv: string[]): { dry: boolean; noBackup: boolean; rehearse: boolean; cluster: boolean; canary: string | null; restore: string | null };
