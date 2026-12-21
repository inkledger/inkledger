import { sha256Hex } from "../lib/hash";
import { TRPCError } from "@trpc/server";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { plainText, type RichDoc } from "@contracts/richtext";
import {
  NOTE_SEARCH_SNAPSHOT_MAX,
  noteKind,
  type NoteFilter,
  type NoteSearchResult,
} from "@contracts/notes";
import type { NoteDateFilter } from "@contracts/noteQuery";
import { markdownNotes } from "@db/schema";
import { fromMarkdown } from "../providers/core/richtext";
import { getDb } from "./connection";
import { t } from "@contracts/i18n";

export function normalizeNoteSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .normalize("NFC");
}

export function noteDerived(
  title: string,
  body: string
): { bodyText: string; searchTitle: string; searchText: string; doc: RichDoc } {
  const doc = fromMarkdown(body, "gfm");
  const bodyText = plainText(doc);
  return {
    bodyText,
    searchTitle: normalizeNoteSearch(title).replace(/\s+/g, " ").trim(),
    searchText: normalizeNoteSearch(bodyText).replace(/\s+/g, " ").trim(),
    doc,
  };
}

export function noteSnippet(
  bodyText: string,
  query: string,
  max = 240
): string {
  const text = bodyText.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const terms = normalizeNoteSearch(query).split(/\s+/).filter(Boolean);
  const lower = text.toLocaleLowerCase();
  let at = terms.map(term => lower.indexOf(term)).find(i => i >= 0) ?? 0;
  if (at === 0 && normalizeNoteSearch(text).length !== text.length) {
    const folded = normalizeNoteSearch(text);
    at = terms.map(term => folded.indexOf(term)).find(i => i >= 0) ?? 0;
  }
  const start = Math.max(0, Math.min(at - 60, text.length - max));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max).trim()}${start + max < text.length ? "…" : ""}`;
}

type SearchOptions = {
  query: string;
  /** Bounds read from the query in the browser (contracts/noteQuery.ts), all of them apply */
  dates?: NoteDateFilter[];
  filter: NoteFilter;
  issue?: { connectionId: number; issueKey: string };
  cursor?: string;
  limit: number;
};

const cursorSchema = z.object({
  v: z.literal(1),
  fingerprint: z.string().length(64),
  ids: z.array(z.uuid()).max(NOTE_SEARCH_SNAPSHOT_MAX),
  offset: z.number().int().nonnegative().max(NOTE_SEARCH_SNAPSHOT_MAX),
});
type Cursor = z.infer<typeof cursorSchema>;

function fingerprint(input: Omit<SearchOptions, "cursor" | "limit">): string {
  const value = JSON.stringify({
    q: normalizeNoteSearch(input.query),
    filter: input.filter,
    issue: input.issue ?? null,
    dates: input.dates ?? [],
  });
  return sha256Hex(value);
}

/**
 * Packed as bytes (fingerprint, offset, then each id's 16 bytes): a full snapshot's cursor
 * stays well inside the request line a proxy accepts (a "load more" is a GET).
 */
export function encodeNoteCursor(cursor: Cursor): string {
  const out = Buffer.alloc(32 + 2 + cursor.ids.length * 16);
  out.write(cursor.fingerprint, 0, "hex");
  out.writeUInt16BE(cursor.offset, 32);
  cursor.ids.forEach((id, i) => out.write(id.replaceAll("-", ""), 34 + i * 16, "hex"));
  return out.toString("base64url");
}

const uuidOf = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

function unpackCursor(raw: string): unknown {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length < 34 || (bytes.length - 34) % 16 !== 0) throw new Error("bad cursor");
  const ids: string[] = [];
  for (let at = 34; at < bytes.length; at += 16) ids.push(uuidOf(bytes.toString("hex", at, at + 16)));
  return { v: 1, fingerprint: bytes.toString("hex", 0, 32), offset: bytes.readUInt16BE(32), ids };
}

export function decodeNoteCursor(
  raw: string,
  input: Omit<SearchOptions, "cursor" | "limit">
): Cursor {
  try {
    const cursor = cursorSchema.parse(unpackCursor(raw));
    if (
      cursor.fingerprint !== fingerprint(input) ||
      cursor.offset > cursor.ids.length
    )
      throw new Error("stale cursor");
    return cursor;
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: t("server.notes.badCursor"),
    });
  }
}

const vector = sql`setweight(to_tsvector('simple', ${markdownNotes.searchTitle}), 'A') || setweight(to_tsvector('simple', ${markdownNotes.searchText}), 'B')`;

/** One date bound: a note's own day as day keys, created / updated as instants. */
function dateWhere(d: NoteDateFilter): SQL | undefined {
  if (d.field === "noted")
    return and(
      d.from ? gte(markdownNotes.notedOn, d.from) : undefined,
      d.to ? lt(markdownNotes.notedOn, d.to) : undefined,
      sql`${markdownNotes.notedOn} IS NOT NULL`
    );
  const column =
    d.field === "created" ? markdownNotes.createdAt : markdownNotes.updatedAt;
  return and(
    d.from ? gte(column, new Date(d.from)) : undefined,
    d.to ? lt(column, new Date(d.to)) : undefined
  );
}

function searchWhere(
  userId: number,
  input: Omit<SearchOptions, "cursor" | "limit">,
  tsQuery: string | null
): SQL | undefined {
  return and(
    eq(markdownNotes.userId, userId),
    isNull(markdownNotes.deletedAt),
    tsQuery === null
      ? undefined
      : sql`${vector} @@ to_tsquery('simple', ${tsQuery})`,
    ...(input.dates ?? []).map(dateWhere),
    input.filter === "free"
      ? isNull(markdownNotes.issueKey)
      : input.filter === "linked"
        ? sql`${markdownNotes.issueKey} IS NOT NULL`
        : undefined,
    input.issue
      ? and(
          eq(markdownNotes.connectionId, input.issue.connectionId),
          eq(markdownNotes.issueKey, input.issue.issueKey)
        )
      : undefined
  );
}

export async function searchNotes(
  userId: number,
  input: SearchOptions
): Promise<{ results: NoteSearchResult[]; nextCursor: string | null }> {
  const db = getDb();
  const base = {
    query: input.query,
    filter: input.filter,
    issue: input.issue,
    dates: input.dates,
  };
  let ids: string[];
  let offset: number;
  if (input.cursor) {
    const cursor = decodeNoteCursor(input.cursor, base);
    ids = cursor.ids;
    offset = cursor.offset;
  } else {
    const lexemes = await db
      .select({ lexeme: sql<string>`lexeme` })
      .from(
        sql`unnest(to_tsvector('simple', ${normalizeNoteSearch(input.query)}))`
      );
    const dated = (input.dates ?? []).length > 0;
    if (lexemes.length === 0 && !dated)
      return { results: [], nextCursor: null };
    // Only dates: the notes of those days, latest first (the diary's order).
    if (lexemes.length === 0) {
      const first = await db
        .select({ id: markdownNotes.id })
        .from(markdownNotes)
        .where(searchWhere(userId, base, null))
        .orderBy(
          sql`${markdownNotes.notedOn} DESC NULLS LAST`,
          desc(markdownNotes.updatedAt),
          desc(markdownNotes.id)
        )
        .limit(NOTE_SEARCH_SNAPSHOT_MAX);
      ids = first.map(row => row.id);
    } else {
      const tsQuery = lexemes
        .map(
          row => `'${row.lexeme.replace(/\\/g, "\\\\").replace(/'/g, "''")}':*`
        )
        .join(" & ");
      const rank = sql<number>`ts_rank(${vector}, to_tsquery('simple', ${tsQuery}))`;
      const first = await db
        .select({ id: markdownNotes.id })
        .from(markdownNotes)
        .where(searchWhere(userId, base, tsQuery))
        .orderBy(
          desc(rank),
          desc(markdownNotes.updatedAt),
          desc(markdownNotes.id)
        )
        .limit(NOTE_SEARCH_SNAPSHOT_MAX);
      ids = first.map(row => row.id);
    }
    offset = 0;
  }
  const pageIds = ids.slice(offset, offset + input.limit);
  if (pageIds.length === 0) return { results: [], nextCursor: null };
  const rows = await db
    .select({
      id: markdownNotes.id,
      parentId: markdownNotes.parentId,
      kind: markdownNotes.kind,
      title: markdownNotes.title,
      bodyText: markdownNotes.bodyText,
      connectionId: markdownNotes.connectionId,
      issueKey: markdownNotes.issueKey,
      notedOn: markdownNotes.notedOn,
      updatedAt: markdownNotes.updatedAt,
    })
    .from(markdownNotes)
    .where(
      and(
        eq(markdownNotes.userId, userId),
        isNull(markdownNotes.deletedAt),
        inArray(markdownNotes.id, pageIds)
      )
    );
  const byId = new Map(rows.map(row => [row.id, row]));
  const visibleIds = pageIds.filter(id => byId.has(id));
  // Only the page's ancestors, never the whole tree: up from each result's parent, as deep as a path is drawn.
  const startIds = [...new Set(rows.map(row => row.parentId).filter((value): value is string => value !== null))];
  const active = startIds.length
    ? ((await db.execute(sql`
        WITH RECURSIVE up(id, parent_id, title, depth) AS (
          SELECT n.id, n.parent_id, n.title, 1
          FROM markdown_notes n
          WHERE n.user_id = ${userId} AND n.deleted_at IS NULL
            AND n.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(startIds)}::jsonb))
          UNION
          SELECT n.id, n.parent_id, n.title, u.depth + 1
          FROM markdown_notes n
          JOIN up u ON n.id = u.parent_id
          WHERE n.user_id = ${userId} AND n.deleted_at IS NULL AND u.depth < 32
        )
        SELECT DISTINCT id, parent_id AS "parentId", title FROM up
      `)) as { rows: { id: string; parentId: string | null; title: string }[] }).rows
    : [];
  const tree = new Map(active.map(row => [row.id, row]));
  const results = visibleIds.map(id => {
    const row = byId.get(id)!;
    const path: { id: string; title: string }[] = [];
    const seen = new Set([row.id]);
    let parentId = row.parentId;
    while (parentId && path.length < 32 && !seen.has(parentId)) {
      const parent = tree.get(parentId);
      if (!parent) break;
      path.unshift({ id: parent.id, title: parent.title });
      seen.add(parent.id);
      parentId = parent.parentId;
    }
    return {
      id: row.id,
      kind: noteKind(row.kind),
      title: row.title,
      snippet: noteSnippet(row.bodyText, input.query),
      path,
      connectionId: row.connectionId,
      issueKey: row.issueKey,
      notedOn: row.notedOn,
      updatedAt: row.updatedAt,
    };
  });
  const nextOffset = offset + input.limit;
  return {
    results,
    nextCursor:
      nextOffset < ids.length
        ? encodeNoteCursor({
            v: 1,
            fingerprint: fingerprint(base),
            ids,
            offset: nextOffset,
          })
        : null,
  };
}
