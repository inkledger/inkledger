/** The pure parts of scripts/docker-update.mjs's cluster modes (deploy/cluster.yml). */
export type Colour = "blue" | "green";
export const COLOURS: readonly ["blue", "green"];
export function otherColour(colour: Colour): Colour;
export function webService(colour: Colour): string;
export function upstreamConf(colour: Colour, httpsPort?: number): string;
export function colourOf(conf: string | null | undefined): Colour | null;
export function migrationVerdict(report: unknown): { verdict: "compatible" | "breaking"; pending: string[]; reason: string };
export function parseArgs(argv: string[]): { dry: boolean; noBackup: boolean; rehearse: boolean; cluster: boolean; yes: boolean; stayStopped: boolean; canary: string | null; restore: string | null; keepOff: string[] | null; };
export function clusterFlag(raw: string | undefined): boolean;
export function parseDotEnv(text: string): Record<string, string>;
export function setsHttpsPublicUrl(text: string): boolean;
export type SingleUpdateStep = "keep-previous" | "build" | "stop-app" | "dump" | "swap";
export function singleUpdateSteps(o: { backup: boolean }): SingleUpdateStep[];
export function canarySwitchNote(stored: string | undefined): string | null;
