// The tests' own git: a repository on its host, made with nothing of this computer's settings.
import { execFileSync } from "node:child_process";

/** A host key as one is pinned: nobody's. */
export const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL";

export const NOBODYS = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } as const;

/** git in a folder, in someone's name and at a date when it matters: what it said, trimmed. */
export function gitIn(cwd: string, args: readonly string[], who: { name: string; email: string; date?: string } = { name: "Ada", email: "ada@example.com" }): string {
  const people = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email };
  const dates = who.date ? { GIT_AUTHOR_DATE: who.date, GIT_COMMITTER_DATE: who.date } : {};
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...NOBODYS, ...people, ...dates } }).trim();
}
