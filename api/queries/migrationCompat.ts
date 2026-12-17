// Which migrations the version before can live with (docs/self-hosting.md "Behind nginx"): a canary
// on production's database applies only those, and an older owner starts on a schema ahead of it
// only by those. Plain TypeScript with no app imports: scripts/check-migrations.mjs and
// scripts/lib/migration-compat.mjs load it with Node's type stripping.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type Compat = "compatible" | "breaking";

/** One migration this build ships: its journal entry, its SQL and drizzle's hash of it. */
export type MigrationFile = { tag: string; when: number; sql: string; hash: string };

/** A hand-written verdict for one migration (drizzle/compat.json). */
export type CompatOverride = { compat: "breaking"; reason: string } | { allow: "index-on-existing-table"; reason: string };
export type CompatManifest = { version: 1; overrides: Record<string, CompatOverride> };

/** A migration's verdict and, when breaking, the statements that make it so. */
export type Verdict = { compat: Compat; reasons: string[] };

/** The migration that creates the registry: it and every one before it count as breaking (0.3.0 tolerates nothing). */
const BASELINE_TAG = /^\d+_migration_compat$/;

/**
 * drizzle's hash of a migration file: sha256 of the whole file read as text
 * (drizzle-orm/migrator.js readMigrationFiles), the value it stores in __drizzle_migrations.
 */
export const migrationHash = (sql: string): string => createHash("sha256").update(sql).digest("hex");

/** The migrations in a drizzle folder, oldest first, with their SQL and hash. */
export function readMigrations(folder: string): MigrationFile[] {
  const raw = JSON.parse(readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
  return [...raw.entries]
    .sort((a, b) => a.when - b.when)
    .map((e) => {
      const sql = readFileSync(path.join(folder, e.tag + ".sql")).toString();
      return { tag: e.tag, when: e.when, sql, hash: migrationHash(sql) };
    });
}

/** The manifest's shape checked: its problems, none when it is usable. */
export function manifestProblems(value: unknown, tags: readonly string[]): string[] {
  if (typeof value !== "object" || value === null) return ["compat.json must be an object"];
  const m = value as { version?: unknown; overrides?: unknown };
  const problems: string[] = [];
  if (m.version !== 1) problems.push("compat.json: version must be 1");
  if (typeof m.overrides !== "object" || m.overrides === null || Array.isArray(m.overrides)) return [...problems, "compat.json: overrides must be an object"];
  for (const [tag, o] of Object.entries(m.overrides as Record<string, unknown>)) {
    if (!tags.includes(tag)) problems.push("compat.json: " + tag + " is not a migration in the journal");
    const entry = (typeof o === "object" && o !== null ? o : {}) as { compat?: unknown; allow?: unknown; reason?: unknown };
    const kinds = [entry.compat === "breaking", entry.allow === "index-on-existing-table"].filter(Boolean).length;
    if (kinds !== 1 || Object.keys(entry).length !== 2) problems.push("compat.json: " + tag + ' must be {"compat": "breaking"} or {"allow": "index-on-existing-table"}, with a reason');
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") problems.push("compat.json: " + tag + " needs a reason");
  }
  return problems;
}

/** drizzle/compat.json, or no overrides when the folder has none; a malformed one throws. */
export function readManifest(folder: string, tags: readonly string[]): CompatManifest {
  // Beside the journal, not in meta/: drizzle-kit reads every JSON file there as a snapshot.
  const file = path.join(folder, "compat.json");
  if (!existsSync(file)) return { version: 1, overrides: {} };
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  const problems = manifestProblems(value, tags);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return value as CompatManifest;
}

const identChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/**
 * The SQL with comments gone and every string literal and dollar-quoted body emptied ('' and
 * $$), so a keyword inside one never counts and a ";" inside one never splits. Quoted
 * identifiers stay names, their punctuation spelled out. Null when a quote or a comment never ends.
 */
export function stripSql(sql: string): string | null {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      out += " ";
    } else if (c === "/" && next === "*") {
      // Postgres block comments nest.
      let depth = 0;
      while (i < sql.length) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
          if (depth === 0) break;
        } else i++;
      }
      if (depth !== 0) return null;
      out += " ";
    } else if (c === "'") {
      // E'...' strings take backslash escapes; '' is a quote in any string.
      const escapes = /[eE]/.test(sql[i - 1] ?? "") && !identChar(sql[i - 2]);
      i++;
      for (;;) {
        if (i >= sql.length) return null;
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      out += "''";
    } else if (c === '"') {
      const start = i;
      i++;
      for (;;) {
        if (i >= sql.length) return null;
        if (sql[i] === '"' && sql[i + 1] === '"') i += 2;
        else if (sql[i] === '"') break;
        else i++;
      }
      i++;
      // Kept as a name, with nothing in it that splits a statement or a list (";", ",", parentheses).
      out += '"' + sql.slice(start + 1, i - 1).replace(/[^\w$]/g, (ch) => "_x" + (ch.codePointAt(0) ?? 0).toString(16) + "_") + '"';
    } else if (c === "$" && !identChar(sql[i - 1])) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (!tag) {
        out += c;
        i++;
        continue;
      }
      const end = sql.indexOf(tag[0], i + tag[0].length);
      if (end < 0) return null;
      i = end + tag[0].length;
      out += "$$";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const IDENT = '(?:"(?:[^"]|"")+"|[A-Za-z_][\\w$]*)';
const NAME = "(?:" + IDENT + "\\s*\\.\\s*)?" + IDENT;
const CREATE_TABLE = new RegExp("^CREATE TABLE (?:IF NOT EXISTS )?(" + NAME + ") ?\\(", "i");
const CREATE_INDEX = new RegExp("^CREATE (UNIQUE )?INDEX (CONCURRENTLY )?(?:IF NOT EXISTS )?(?:" + IDENT + " )?ON (?:ONLY )?(" + NAME + ")(?: |\\(|$)", "i");
const ALTER_TABLE = new RegExp("^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(" + NAME + ") (.+)$", "i");
const ADD_COLUMN = new RegExp("^ADD (?:COLUMN )?(?:IF NOT EXISTS )?" + IDENT + " (.+)$", "i");
const REFERENCES = new RegExp("\\bREFERENCES\\s+(" + NAME + ")", "gi");

const unquote = (part: string) => (part.startsWith('"') ? part.slice(1, -1).replace(/""/g, '"') : part.toLowerCase());

/** A table name as Postgres resolves it, schema included (public when none is named): quotes removed, an unquoted part folded to lower case. */
function tableName(raw: string): string {
  const parts = [...raw.trim().matchAll(/"(?:[^"]|"")+"|[A-Za-z_][\w$]*/g)].map((m) => unquote(m[0]));
  const name = parts.at(-1) ?? "";
  return (parts.length > 1 ? parts.at(-2) : "public") + "." + name;
}

/** The index of the parenthesis closing the one at open, or -1. */
function closing(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Splits on the commas outside parentheses (a table's columns, an ALTER TABLE's actions). */
function topLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (s[i] === "," && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * A foreign key the version before can live with: to a table of this migration, or one that
 * goes with the row it points at (ON DELETE CASCADE or SET NULL). With NO ACTION or RESTRICT
 * the older version's deletes there (an account erased) would fail on rows it never wrote.
 */
function referenceProblem(clause: string, fresh: ReadonlySet<string>, notNull: ReadonlySet<string>): string | null {
  for (const ref of clause.matchAll(REFERENCES)) {
    const target = tableName(ref[1] ?? "");
    if (fresh.has(target)) continue;
    const onDelete = /\bON DELETE (CASCADE|SET NULL)\b/i.exec(clause)?.[1];
    if (!onDelete) return "a foreign key to the existing table " + target + " without ON DELETE CASCADE or SET NULL";
    // SET NULL on a NOT NULL column fails the delete just the same.
    if (/^SET NULL$/i.test(onDelete) && fkColumns(clause).some((c) => notNull.has(c))) return "a foreign key ON DELETE SET NULL on a NOT NULL column (the delete would fail)";
  }
  return null;
}

/** The columns a foreign key holds: FOREIGN KEY (a, b), or the column an inline REFERENCES is declared on. */
function fkColumns(clause: string): string[] {
  const list = /\bFOREIGN KEY ?\(([^)]*)\)/i.exec(clause)?.[1];
  const names = list ?? new RegExp("^(" + IDENT + ")").exec(clause)?.[1] ?? "";
  return names.split(",").map((n) => unquote(n.trim())).filter(Boolean);
}

/** The NOT NULL columns of a table made here (PRIMARY KEY columns too), from its column list. */
function notNullColumns(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const pk = /^(?:CONSTRAINT \S+ )?PRIMARY KEY ?\(([^)]*)\)/i.exec(item)?.[1];
    if (pk) out.push(...pk.split(",").map((n) => unquote(n.trim())));
    const column = new RegExp("^(" + IDENT + ") ").exec(item)?.[1];
    if (column && !/^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)$/i.test(column) && /\b(?:NOT NULL|PRIMARY KEY)\b/i.test(item)) out.push(unquote(column));
  }
  return out;
}

/** A DEFAULT filled in once, the same for every row: a literal, optionally cast. now(), gen_random_uuid() or nextval() are not. */
const CONSTANT_DEFAULT = /^(?:[eE]?''|-?\d+(?:\.\d+)?|true|false|null)(?: ?:: ?[\w"$. [\]]+)?$/i;

/**
 * Built-in types an added column may have (an array of one too). A serial makes a sequence and a
 * volatile default; a domain or an enum may carry constraints of its own: not compatible.
 */
const PLAIN_TYPE = /^(?:smallint|integer|int|int2|int4|int8|bigint|real|float4|float8|double precision|numeric|decimal|boolean|bool|text|varchar|character varying|char|character|uuid|jsonb|json|date|time|timetz|timestamp|timestamptz|interval|bytea)(?: ?\([\d, ]+\))?(?: with(?:out)? time zone)?(?: ?\[\])*(?: |$)/i;

/** Why a column added to an existing table would break the version before, or null. */
function addColumnProblem(def: string): string | null {
  if (!PLAIN_TYPE.test(def)) return "a column added with a type that isn't a plain built-in one (a serial, a domain, an enum)";
  if (/\b(?:PRIMARY KEY|UNIQUE|CHECK|REFERENCES|GENERATED|CONSTRAINT)\b/i.test(def)) return "a constraint on a column added to an existing table";
  const dflt = /\bDEFAULT (.+?) ?(?:\bNOT NULL\b|\bNULL\b|\bCOLLATE\b|$)/i.exec(def);
  if (dflt && !CONSTANT_DEFAULT.test((dflt[1] ?? "").trim())) return "a column added with a default that isn't a constant";
  if (/\bNOT NULL\b/i.test(def) && !dflt) return "a NOT NULL column added without a DEFAULT (the version before inserts without it)";
  return null;
}

function statementProblem(text: string, fresh: ReadonlySet<string>, notNull: ReadonlyMap<string, ReadonlySet<string>>, indexOnExisting: boolean): string | null {
  if (text.includes("$$")) return "a dollar-quoted body (a DO block or a function)";
  const table = CREATE_TABLE.exec(text);
  if (table) {
    if (/^CREATE TABLE IF NOT EXISTS /i.test(text)) return "CREATE TABLE IF NOT EXISTS (the table may be there already, with what it holds)";
    const open = table[0].length - 1;
    if (closing(text, open) !== text.length - 1) return "a CREATE TABLE with more than its column list";
    const required = notNull.get(tableName(table[1] ?? "")) ?? new Set<string>();
    for (const item of topLevel(text.slice(open + 1, -1))) {
      const problem = referenceProblem(item, fresh, required);
      if (problem) return problem;
    }
    return null;
  }
  const index = CREATE_INDEX.exec(text);
  if (index) {
    if (index[2]) return "CREATE INDEX CONCURRENTLY (it can't run in the migration's transaction)";
    if (fresh.has(tableName(index[3] ?? ""))) return null;
    if (index[1]) return "a unique index on an existing table";
    return indexOnExisting ? null : "an index on an existing table (compat.json index-on-existing-table accepts its write lock)";
  }
  const alter = ALTER_TABLE.exec(text);
  if (alter) {
    const isFresh = fresh.has(tableName(alter[1] ?? ""));
    for (const action of topLevel(alter[2] ?? "")) {
      if (/^ADD (?:CONSTRAINT |PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY|EXCLUDE)/i.test(action)) {
        if (!isFresh) return "a constraint added to an existing table";
        const problem = referenceProblem(action, fresh, notNull.get(tableName(alter[1] ?? "")) ?? new Set<string>());
        if (problem) return problem;
        continue;
      }
      const column = ADD_COLUMN.exec(action);
      if (column) {
        const problem = isFresh ? null : addColumnProblem(column[1] ?? "");
        if (problem) return problem;
        continue;
      }
      return "an ALTER TABLE that changes or removes what exists";
    }
    return null;
  }
  return "a statement that isn't a CREATE TABLE, a CREATE INDEX or an ADD COLUMN";
}

/**
 * The verdict on one migration's SQL. Compatible only when every statement is one the version
 * before can run beside: CREATE TABLE, never IF NOT EXISTS (its foreign keys to existing tables ON
 * DELETE CASCADE, or SET NULL on a nullable column); CREATE [UNIQUE] INDEX on a table made in this migration (a plain one on an existing
 * table only with compat.json's index-on-existing-table: a short write lock accepted); ALTER
 * TABLE ... ADD COLUMN of a plain built-in type, nullable or with a constant DEFAULT; ADD CONSTRAINT on a table made in
 * this migration. Anything else (DROP, RENAME, SET NOT NULL, a type change, DML, DO blocks,
 * functions, triggers, what isn't recognised) is breaking.
 */
export function explainSql(sql: string, opts: { indexOnExistingTable?: boolean } = {}): Verdict {
  // As drizzle runs it: split on its breakpoints first (a breakpoint is a comment), then on ";".
  const statements: string[] = [];
  for (const chunk of sql.split("--> statement-breakpoint")) {
    const stripped = stripSql(chunk);
    if (stripped === null) return { compat: "breaking", reasons: ["a quote or a comment that never ends"] };
    for (const s of stripped.split(";")) {
      const text = s.replace(/\s+/g, " ").trim();
      if (text) statements.push(text);
    }
  }
  // Tables this migration makes (a plain CREATE TABLE fails if one is there), with their NOT NULL columns.
  const made = statements.flatMap((s) => {
    const m = CREATE_TABLE.exec(s);
    if (!m || /^CREATE TABLE IF NOT EXISTS /i.test(s)) return [];
    const open = m[0].length - 1;
    const close = closing(s, open);
    return [[tableName(m[1] ?? ""), new Set(close > open ? notNullColumns(topLevel(s.slice(open + 1, close))) : [])] as const];
  });
  const fresh = new Set(made.map(([name]) => name));
  const notNull = new Map<string, ReadonlySet<string>>(made);
  const reasons = statements.flatMap((text) => {
    const problem = statementProblem(text, fresh, notNull, opts.indexOnExistingTable === true);
    return problem === null ? [] : [problem + ": " + text.slice(0, 120)];
  });
  return { compat: reasons.length === 0 ? "compatible" : "breaking", reasons };
}

/** explainSql's verdict alone. */
export const classifySql = (sql: string, opts: { indexOnExistingTable?: boolean } = {}): Compat => explainSql(sql, opts).compat;

/** The when up to which every migration counts as breaking: the registry's own migration (renumbered or not). */
export function baselineWhen(migrations: readonly { tag: string; when: number }[]): number {
  const base = migrations.find((m) => BASELINE_TAG.test(m.tag));
  return base ? base.when : Number.POSITIVE_INFINITY;
}

/** One migration's verdict: breaking up to the baseline, else its SQL's, as the manifest adjusts it. */
export function classifyMigration(m: MigrationFile, baseline: number, manifest: CompatManifest): Verdict {
  if (m.when <= baseline) return { compat: "breaking", reasons: ["made before 0.3.1, whose versions tolerate no schema ahead"] };
  const override = manifest.overrides[m.tag];
  if (override && "compat" in override) return { compat: "breaking", reasons: ["marked breaking in compat.json: " + override.reason] };
  return explainSql(m.sql, { indexOnExistingTable: override !== undefined && "allow" in override });
}

export type Classified = MigrationFile & Verdict;

/** Every migration with its verdict. */
export function classifyAll(migrations: readonly MigrationFile[], manifest: CompatManifest): Classified[] {
  const baseline = baselineWhen(migrations);
  return migrations.map((m) => ({ ...m, ...classifyMigration(m, baseline, manifest) }));
}

/** The migrations later than the database's newest applied one, each with its verdict. */
export const classifyPending = (migrations: readonly MigrationFile[], appliedMax: number, manifest: CompatManifest): Classified[] =>
  classifyAll(migrations, manifest).filter((m) => m.when > appliedMax);
