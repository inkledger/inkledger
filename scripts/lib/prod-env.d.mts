/** The pure parts of scripts/prod-init.mjs: a new cluster's env files (scripts/lib/prod-env.mjs). */
export type InitOptions = {
  name: string;
  bindIp: string;
  httpPort: number;
  httpsPort: number;
  canaryPort: number;
  dbPort: number;
  replicas: number;
  certDir: string;
  backupDir: string;
  dry: boolean;
};
export type Secrets = { POSTGRES_PASSWORD: string; SESSION_SECRET: string; CREDENTIALS_KEY: string; BACKUP_KEY: string };
export const PROJECT: "inkledger";
export class UsageError extends Error {}
export function safePath(path: string): boolean;
export function parseInitArgs(argv: string[], at: { home: string; cwd: string }): InitOptions;
export function origin(name: string, port: number): string;
export function makeSecrets(random: (bytes: number) => { toString(encoding: "hex"): string }): Secrets;
export function envProdText(o: InitOptions, s: Secrets): string;
export function deployVars(o: InitOptions, envFile: string): Record<string, string>;
export function deployEnvText(o: InitOptions, envFile: string): string;
export function canaryEnvText(o: InitOptions): string;
export function envProdProblems(text: string, o: InitOptions): { problems: string[]; notes: string[] };
export function deployEnvProblems(text: string, o: InitOptions, envFile: string): string[];
export function canaryEnvProblems(text: string, o: InitOptions): string[];
export function shellProblems(shell: Record<string, string | undefined>, o: InitOptions, envFile: string): string[];
export function mayWrite(s: { uid: number; gid: number; mode: number }, uid: number, gid: number): boolean;
export function existingStack(volumes: string, containers: string): { volumes: string[]; containers: string[] };
export function startCommands(at: { root: string; release: string | null }): string[];
