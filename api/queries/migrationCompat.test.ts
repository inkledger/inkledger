import { describe, expect, it } from "vitest";
import path from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { baselineWhen, classifyMigration, classifyPending, classifySql, explainSql, manifestProblems, readManifest, readMigrations, type CompatManifest } from "./migrationCompat";

const folder = path.resolve(process.cwd(), "drizzle");
const migrations = readMigrations(folder);
const sqlOf = (prefix: string) => migrations.find((m) => m.tag.startsWith(prefix + "_"))!.sql;
const none: CompatManifest = { version: 1, overrides: {} };

describe("classifySql: real migrations", () => {
  it("0001 drops a column: breaking", () => {
    expect(explainSql(sqlOf("0001"))).toMatchObject({ compat: "breaking", reasons: [expect.stringMatching(/DROP COLUMN/)] });
  });

  it("0028 sets NOT NULL and swaps primary keys in a DO block: breaking", () => {
    const { compat, reasons } = explainSql(sqlOf("0028"));
    expect(compat).toBe("breaking");
    expect(reasons.some((r) => /DO \$\$/.test(r))).toBe(true);
    expect(reasons.some((r) => /SET NOT NULL/.test(r))).toBe(true);
  });

  it("0033 creates tables but adds their keys in a DO block: breaking", () => {
    const { reasons } = explainSql(sqlOf("0033"));
    expect(reasons.some((r) => /dollar-quoted/.test(r))).toBe(true);
    expect(reasons.some((r) => /IF NOT EXISTS/.test(r))).toBe(true);
  });

  it("0047 backfills rows: breaking", () => {
    expect(explainSql(sqlOf("0047")).reasons.length).toBe(3);
  });

  it("0072 new tables, a foreign key with ON DELETE cascade to users, a unique index on its own table: compatible", () => {
    expect(explainSql(sqlOf("0072"))).toEqual({ compat: "compatible", reasons: [] });
  });

  it("0003 adds columns nullable or with constant defaults: compatible", () => {
    expect(classifySql(sqlOf("0003"))).toBe("compatible");
  });
});

describe("classifySql: disguised and borderline statements", () => {
  const add = 'ALTER TABLE "settings" ADD COLUMN "x" ';

  it("a DROP in a comment, a string or a quoted name is no DROP", () => {
    expect(classifySql('-- DROP TABLE users;\nCREATE TABLE "a" ("id" integer); /* DROP TABLE b; /* nested */ still; */')).toBe("compatible");
    expect(classifySql(add + "text DEFAULT 'x; DROP TABLE users; --'")).toBe("compatible");
    expect(classifySql('ALTER TABLE "we--ird" ADD COLUMN "it\'s; DROP" text')).toBe("compatible");
  });

  it("a DROP after what only looks like a string or a comment is seen", () => {
    // standard_conforming_strings: a backslash ends nothing, the quote closes the string.
    expect(classifySql(add + "text DEFAULT 'a\\'; DROP TABLE users; --'")).toBe("breaking");
    // An E string's backslash escapes the quote: all of it one string.
    expect(classifySql(add + "text DEFAULT E'a\\'; DROP TABLE users; --'")).toBe("compatible");
    expect(classifySql('CREATE TABLE "a" ("id" integer);\nDROP TABLE "users"')).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer); -- fine\n--> statement-breakpoint\nDELETE FROM users')).toBe("breaking");
  });

  it("dollar quotes, functions and triggers are breaking, whatever their tag", () => {
    expect(classifySql("DO $x$ BEGIN PERFORM 1; END $x$")).toBe("breaking");
    expect(classifySql("CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql")).toBe("breaking");
    expect(classifySql('CREATE TRIGGER t BEFORE INSERT ON "users" FOR EACH ROW EXECUTE FUNCTION f()')).toBe("breaking");
  });

  it("an unterminated string or comment is breaking", () => {
    expect(classifySql("CREATE TABLE \"a\" (\"b\" text DEFAULT 'x)")).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer) /* never ends')).toBe("breaking");
  });

  it("added columns: nullable or a constant default only", () => {
    expect(classifySql(add + "integer")).toBe("compatible");
    expect(classifySql(add + "integer DEFAULT 0 NOT NULL")).toBe("compatible");
    expect(classifySql(add + "jsonb DEFAULT '{}'::jsonb NOT NULL")).toBe("compatible");
    expect(classifySql(add + "boolean DEFAULT false")).toBe("compatible");
    expect(classifySql(add + "integer NOT NULL")).toBe("breaking");
    expect(classifySql(add + "uuid DEFAULT gen_random_uuid() NOT NULL")).toBe("breaking");
    expect(classifySql(add + "bigint DEFAULT now()")).toBe("breaking");
    expect(classifySql(add + "bigint DEFAULT nextval('s')")).toBe("breaking");
    expect(classifySql(add + 'integer REFERENCES "users"("id") ON DELETE cascade')).toBe("breaking");
    expect(classifySql(add + "text UNIQUE")).toBe("breaking");
  });

  it("an ALTER TABLE with an add and a drop is breaking", () => {
    expect(classifySql(add + 'text, DROP COLUMN "goal_basis"')).toBe("breaking");
    expect(classifySql('ALTER TABLE "settings" ALTER COLUMN "x" SET NOT NULL')).toBe("breaking");
    expect(classifySql('ALTER TABLE "settings" ALTER COLUMN "x" SET DATA TYPE bigint')).toBe("breaking");
    expect(classifySql('ALTER TABLE "settings" RENAME COLUMN "x" TO "y"')).toBe("breaking");
    expect(classifySql('ALTER TABLE "settings" RENAME TO "prefs"')).toBe("breaking");
  });

  it("constraints and unique indexes only on a table of the same migration", () => {
    const fresh = 'CREATE TABLE "a" ("id" integer, "u" integer);\n';
    expect(classifySql(fresh + 'ALTER TABLE "a" ADD CONSTRAINT "a_u" UNIQUE("u");')).toBe("compatible");
    expect(classifySql(fresh + 'CREATE UNIQUE INDEX "ux_a" ON "a" USING btree ("u");')).toBe("compatible");
    expect(classifySql('ALTER TABLE "users" ADD CONSTRAINT "u_x" UNIQUE("username")')).toBe("breaking");
    expect(classifySql('CREATE UNIQUE INDEX "ux_users" ON "users" USING btree ("username")')).toBe("breaking");
    expect(classifySql('CREATE UNIQUE INDEX "ux_users" ON "users" USING btree ("username")', { indexOnExistingTable: true })).toBe("breaking");
    expect(classifySql('CREATE INDEX "ix_users" ON "users" USING btree ("username")')).toBe("breaking");
    expect(classifySql('CREATE INDEX "ix_users" ON "users" USING btree ("username")', { indexOnExistingTable: true })).toBe("compatible");
    expect(classifySql(fresh + 'CREATE INDEX CONCURRENTLY "ix_a" ON "a" ("u")')).toBe("breaking");
  });

  it("a new table's foreign key to an existing one must go with its row (CASCADE or SET NULL)", () => {
    const fk = (onDelete: string) =>
      'CREATE TABLE "a" ("id" integer, "user_id" integer);\nALTER TABLE "a" ADD CONSTRAINT "a_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ' + onDelete + ";";
    expect(classifySql(fk("ON DELETE cascade ON UPDATE no action"))).toBe("compatible");
    expect(classifySql(fk("ON DELETE set null ON UPDATE no action"))).toBe("compatible");
    expect(classifySql(fk("ON DELETE no action ON UPDATE no action"))).toBe("breaking");
    expect(classifySql(fk("ON DELETE restrict"))).toBe("breaking");
    expect(classifySql(fk(""))).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer, "user_id" integer REFERENCES "users"("id"))')).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer, "user_id" integer REFERENCES "users"("id") ON DELETE CASCADE)')).toBe("compatible");
    // Between two tables of the same migration any action will do.
    expect(classifySql('CREATE TABLE "a" ("id" integer PRIMARY KEY);\nCREATE TABLE "b" ("a_id" integer REFERENCES "a"("id"))')).toBe("compatible");
  });

  it("CREATE TABLE IF NOT EXISTS may find the table there: never a table of this migration", () => {
    expect(classifySql('CREATE TABLE IF NOT EXISTS "users" ("id" integer);\nCREATE UNIQUE INDEX "ux_users" ON "users" USING btree ("id")')).toBe("breaking");
    expect(classifySql('CREATE TABLE IF NOT EXISTS "brand_new" ("id" integer)')).toBe("breaking");
  });

  it("table names are matched with their schema, public when none is named", () => {
    expect(classifySql('CREATE TABLE "other"."users" ("x" integer);\nCREATE UNIQUE INDEX "ux" ON "users" ("x")')).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("x" integer);\nCREATE UNIQUE INDEX "ux" ON "public"."a" ("x")')).toBe("compatible");
    expect(classifySql('CREATE TABLE "public"."a" ("x" integer);\nALTER TABLE a ADD CONSTRAINT "a_x" UNIQUE("x")')).toBe("compatible");
  });

  it("an added column has a plain built-in type: no serial, domain or enum", () => {
    const add = 'ALTER TABLE "settings" ADD COLUMN "x" ';
    for (const type of ["varchar(255)", "timestamp with time zone", "text[]", "numeric(10, 2)", "double precision", "jsonb"]) expect(classifySql(add + type), type).toBe("compatible");
    for (const type of ["serial", "bigserial NOT NULL", "smallserial", '"money_amount"', "mood", '"public"."mood"']) expect(classifySql(add + type), type).toBe("breaking");
  });

  it("ON DELETE SET NULL on a NOT NULL column is breaking (the older version's delete would fail)", () => {
    const fk = 'ALTER TABLE "a" ADD CONSTRAINT "a_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;';
    expect(classifySql('CREATE TABLE "a" ("id" integer, "user_id" integer NOT NULL);\n' + fk)).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer, "user_id" integer);\n' + fk)).toBe("compatible");
    expect(classifySql('CREATE TABLE "a" ("user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE SET NULL)')).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE)')).toBe("compatible");
  });

  it("a table made from a query, inheriting, or anything unrecognised is breaking", () => {
    expect(classifySql('CREATE TABLE "a" AS SELECT * FROM "users"')).toBe("breaking");
    expect(classifySql('CREATE TABLE "a" ("id" integer) INHERITS ("users")')).toBe("breaking");
    expect(classifySql("CREATE EXTENSION IF NOT EXISTS pg_trgm")).toBe("breaking");
    expect(classifySql('UPDATE "users" SET "x" = 1')).toBe("breaking");
    expect(classifySql("")).toBe("compatible");
  });
});

describe("verdicts per migration", () => {
  it("hashes the files as drizzle does", () => {
    const theirs = readMigrationFiles({ migrationsFolder: folder });
    expect(migrations.map((m) => m.hash)).toEqual(theirs.map((m) => m.hash));
  });

  it("everything up to the registry's own migration is breaking, renumbered or not", () => {
    const baseline = baselineWhen(migrations);
    expect(migrations.find((m) => m.when === baseline)?.tag).toMatch(/_migration_compat$/);
    expect(classifyMigration(migrations.find((m) => m.tag.startsWith("0072_"))!, baseline, none).compat).toBe("breaking");
    expect(classifyMigration(migrations.find((m) => m.when === baseline)!, baseline, none).compat).toBe("breaking");
    const later = { tag: "9999_later", when: baseline + 1, sql: 'CREATE TABLE "z" ("id" integer)', hash: "h" };
    expect(classifyMigration(later, baseline, none).compat).toBe("compatible");
    expect(classifyMigration(later, baseline, { version: 1, overrides: { "9999_later": { compat: "breaking", reason: "reads a table renamed by hand" } } }).compat).toBe("breaking");
    // Pending after the baseline: this build's own later migrations (by their SQL), then the new one.
    const ownLater = migrations.filter((m) => m.when > baseline).map((m) => [m.tag, classifyMigration(m, baseline, none).compat]);
    expect(classifyPending([...migrations, later], baseline, none).map((m) => [m.tag, m.compat])).toEqual([...ownLater, ["9999_later", "compatible"]]);
  });

  it("the manifest may only make a migration breaking, or accept an index on an existing table, each with a reason", () => {
    const tags = ["0090_x"];
    expect(manifestProblems({ version: 1, overrides: {} }, tags)).toEqual([]);
    expect(manifestProblems({ version: 1, overrides: { "0090_x": { compat: "breaking", reason: "r" } } }, tags)).toEqual([]);
    expect(manifestProblems({ version: 1, overrides: { "0090_x": { allow: "index-on-existing-table", reason: "r" } } }, tags)).toEqual([]);
    expect(manifestProblems({ version: 1, overrides: { "0090_x": { compat: "compatible", reason: "r" } } }, tags)).not.toEqual([]);
    expect(manifestProblems({ version: 1, overrides: { "0090_x": { compat: "breaking" } } }, tags)).not.toEqual([]);
    expect(manifestProblems({ version: 1, overrides: { "0091_y": { compat: "breaking", reason: "r" } } }, tags)).not.toEqual([]);
    expect(manifestProblems({ version: 2, overrides: {} }, tags)).not.toEqual([]);
    // The shipped manifest: well formed, every entry for a migration of this build.
    const shipped = readManifest(folder, migrations.map((m) => m.tag));
    expect(manifestProblems(shipped, migrations.map((m) => m.tag))).toEqual([]);
  });
});
