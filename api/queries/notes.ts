import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  NOTE_MAX_DEPTH,
  NOTE_TRASH_DAYS,
  NOTE_VERSION_DAYS,
  NOTE_VERSION_MAX,
  type NoteConflict,
  type NoteDocument,
  noteKind,
  type NoteKind,
  type NoteTreeItem,
  type NoteUpdated,
  type NoteVersionOrigin,
} from "@contracts/notes";
import {
  markdownNoteVersions,
  markdownNotes,
  type MarkdownNote,
} from "@db/schema";
import { getDb, type Db } from "./connection";
import { noteDerived } from "./noteSearch";
import { t } from "@contracts/i18n";
import { dayKey } from "@contracts/time";
import { xactLockIn } from "./locks";

export type NoteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Store = Db | NoteTx;

const notFound = () =>
  new TRPCError({ code: "NOT_FOUND", message: t("server.notes.notFound") });

const folderInNote = () =>
  new TRPCError({ code: "CONFLICT", message: t("server.notes.folderInNote") });

export function noteTreeItem(row: MarkdownNote): NoteTreeItem {
  return {
    id: row.id,
    parentId: row.parentId,
    kind: noteKind(row.kind),
    hasText: row.body.trim() !== "",
    position: row.position,
    title: row.title,
    contentRevision: row.contentRevision,
    connectionId: row.connectionId,
    issueKey: row.issueKey,
    notedOn: row.notedOn,
    hasAi: row.aiBody !== null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function noteDocument(row: MarkdownNote): NoteDocument {
  return {
    ...noteTreeItem(row),
    body: row.body,
    doc: noteDerived(row.title, row.body).doc,
    ai:
      row.aiBody === null
        ? null
        : {
            body: row.aiBody,
            doc: noteDerived(row.title, row.aiBody).doc,
            createdAt: row.aiCreatedAt,
            stale: row.aiSourceRevision !== row.contentRevision,
          },
  };
}

export async function ownNote(
  db: Store,
  userId: number,
  id: string,
  active = false
): Promise<MarkdownNote> {
  const [row] = await db
    .select()
    .from(markdownNotes)
    .where(
      and(
        eq(markdownNotes.id, id),
        eq(markdownNotes.userId, userId),
        active ? isNull(markdownNotes.deletedAt) : undefined
      )
    );
  if (!row) throw notFound();
  return row;
}

async function lockNoteTree(tx: NoteTx, userId: number): Promise<void> {
  await xactLockIn(tx, "markdown-notes-tree", userId);
}

async function activeParent(
  tx: NoteTx,
  userId: number,
  parentId: string | null
): Promise<MarkdownNote | null> {
  return parentId ? ownNote(tx, userId, parentId, true) : null;
}

type Ancestor = { id: string; parent_id: string | null; depth: number };

async function ancestors(
  tx: NoteTx,
  userId: number,
  id: string
): Promise<Ancestor[]> {
  const result = (await tx.execute(sql`
    WITH RECURSIVE ancestors(id, parent_id, depth, path) AS (
      SELECT n.id, n.parent_id, 0, ARRAY[n.id]::uuid[]
      FROM markdown_notes n
      WHERE n.id = ${id} AND n.user_id = ${userId}
      UNION ALL
      SELECT n.id, n.parent_id, a.depth + 1, a.path || n.id
      FROM markdown_notes n
      JOIN ancestors a ON n.id = a.parent_id
      WHERE n.user_id = ${userId} AND NOT n.id = ANY(a.path) AND a.depth < ${NOTE_MAX_DEPTH + 1}
    )
    SELECT id, parent_id, depth FROM ancestors
  `)) as { rows: Ancestor[] };
  return result.rows;
}

type SubtreeNode = { id: string; depth: number };

async function noteSubtree(
  tx: NoteTx,
  userId: number,
  rootId: string
): Promise<SubtreeNode[]> {
  const result = (await tx.execute(sql`
    WITH RECURSIVE subtree(id, depth, path) AS (
      SELECT n.id, 0, ARRAY[n.id]::uuid[]
      FROM markdown_notes n
      WHERE n.id = ${rootId} AND n.user_id = ${userId} AND n.deleted_at IS NULL
      UNION ALL
      SELECT n.id, s.depth + 1, s.path || n.id
      FROM markdown_notes n
      JOIN subtree s ON n.parent_id = s.id
      WHERE n.user_id = ${userId} AND n.deleted_at IS NULL AND NOT n.id = ANY(s.path) AND s.depth < ${NOTE_MAX_DEPTH + 1}
    )
    SELECT id, depth FROM subtree
  `)) as { rows: SubtreeNode[] };
  // Ids and depths only, never bound as parameters: a folder of any size can still be moved.
  return result.rows;
}

async function checkPlacement(
  tx: NoteTx,
  userId: number,
  parent: MarkdownNote | null,
  subtree: SubtreeNode[]
): Promise<void> {
  if (!parent) return;
  const parents = await ancestors(tx, userId, parent.id);
  const parentDepth = Math.max(...parents.map(row => Number(row.depth)));
  // A fold, not a spread: a subtree of any size (a spread of 125k arguments throws).
  const subtreeDepth = subtree.reduce((most, row) => Math.max(most, Number(row.depth)), 0);
  if (parentDepth + subtreeDepth + 1 > NOTE_MAX_DEPTH) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: t("server.notes.tooDeep", { count: NOTE_MAX_DEPTH }),
    });
  }
}

async function normalizeSiblings(
  tx: NoteTx,
  userId: number,
  parentId: string | null,
  orderedIds?: string[]
): Promise<void> {
  const rows = await tx
    .select({ id: markdownNotes.id, kind: markdownNotes.kind })
    .from(markdownNotes)
    .where(
      and(
        eq(markdownNotes.userId, userId),
        isNull(markdownNotes.deletedAt),
        parentId
          ? eq(markdownNotes.parentId, parentId)
          : isNull(markdownNotes.parentId)
      )
    )
    .orderBy(asc(markdownNotes.position), asc(markdownNotes.id));
  const current = rows.map(row => row.id);
  const asked = orderedIds
    ? [...orderedIds, ...current.filter(id => !orderedIds.includes(id))]
    : current;
  // Folders first, then notes, each in the order asked: a move never mixes them.
  const folders = new Set(rows.filter(row => row.kind === "folder").map(row => row.id));
  const wanted = [...asked.filter(id => folders.has(id)), ...asked.filter(id => !folders.has(id))];
  if (!wanted.length) return;
  // One statement for the whole level, whatever its size: the order travels as one JSON parameter.
  const order = JSON.stringify(wanted.map((id, position) => ({ id, position })));
  await tx.execute(sql`
    UPDATE markdown_notes n SET position = v.position
    FROM jsonb_to_recordset(${order}::jsonb) AS v(id uuid, position integer)
    WHERE n.id = v.id AND n.user_id = ${userId} AND n.position IS DISTINCT FROM v.position
  `);
}

export async function pruneNoteVersions(
  tx: NoteTx,
  userId: number,
  noteId: string,
  now = new Date()
): Promise<void> {
  await tx
    .delete(markdownNoteVersions)
    .where(
      and(
        eq(markdownNoteVersions.userId, userId),
        eq(markdownNoteVersions.noteId, noteId),
        lt(
          markdownNoteVersions.createdAt,
          new Date(now.getTime() - NOTE_VERSION_DAYS * 86_400_000)
        )
      )
    );
  const versions = await tx
    .select({ id: markdownNoteVersions.id })
    .from(markdownNoteVersions)
    .where(
      and(
        eq(markdownNoteVersions.userId, userId),
        eq(markdownNoteVersions.noteId, noteId)
      )
    )
    .orderBy(
      desc(sql`CASE WHEN origin = 'auto' THEN 1 ELSE 0 END`),
      asc(markdownNoteVersions.createdAt),
      asc(markdownNoteVersions.id)
    );
  const excess = versions.slice(
    0,
    Math.max(0, versions.length - NOTE_VERSION_MAX)
  );
  if (excess.length) {
    await tx.delete(markdownNoteVersions).where(
      and(
        eq(markdownNoteVersions.userId, userId),
        inArray(
          markdownNoteVersions.id,
          excess.map(row => row.id)
        )
      )
    );
  }
}

export async function snapshotNote(
  tx: NoteTx,
  row: MarkdownNote,
  origin: NoteVersionOrigin,
  now = new Date()
): Promise<string | null> {
  const [version] = await tx
    .insert(markdownNoteVersions)
    .values({
      noteId: row.id,
      userId: row.userId,
      title: row.title,
      body: row.body,
      contentRevision: row.contentRevision,
      origin,
      createdAt: now,
    })
    .returning({ id: markdownNoteVersions.id });
  await pruneNoteVersions(tx, row.userId, row.id, now);
  return version.id;
}

export async function createNote(
  userId: number,
  input: {
    title: string;
    body: string;
    parentId: string | null;
    issue: { connectionId: number; issueKey: string } | null;
    kind?: NoteKind;
    /** The note's day as the browser counts it; today on the server's clock otherwise */
    notedOn?: string;
  }
): Promise<MarkdownNote> {
  const derived = noteDerived(input.title, input.body);
  const kind = input.kind ?? "note";
  return getDb().transaction(async tx => {
    await lockNoteTree(tx, userId);
    const parent = await activeParent(tx, userId, input.parentId);
    if (kind === "folder" && parent?.kind === "note") throw folderInNote();
    await checkPlacement(tx, userId, parent, []);
    // After the last sibling: a trashed one may have left a hole, so the count can be taken.
    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${markdownNotes.position}) + 1, 0)::int` })
      .from(markdownNotes)
      .where(
        and(
          eq(markdownNotes.userId, userId),
          isNull(markdownNotes.deletedAt),
          input.parentId
            ? eq(markdownNotes.parentId, input.parentId)
            : isNull(markdownNotes.parentId)
        )
      );
    const [row] = await tx
      .insert(markdownNotes)
      .values({
        userId,
        parentId: input.parentId,
        kind,
        position: next,
        title: input.title,
        body: input.body,
        bodyText: derived.bodyText,
        searchTitle: derived.searchTitle,
        searchText: derived.searchText,
        connectionId: input.issue?.connectionId ?? null,
        issueKey: input.issue?.issueKey ?? null,
        itemId: null,
        notedOn: kind === "note" ? (input.notedOn ?? dayKey(new Date())) : null,
      })
      .returning();
    // A folder goes after the folders already there, before the notes.
    if (kind === "folder") {
      await normalizeSiblings(tx, userId, input.parentId);
      return ownNote(tx, userId, row.id, true);
    }
    return row;
  });
}

export async function moveNote(
  userId: number,
  id: string,
  parentId: string | null,
  index: number
): Promise<NoteTreeItem> {
  return getDb().transaction(async tx => {
    await lockNoteTree(tx, userId);
    const row = await ownNote(tx, userId, id, true);
    const parent = await activeParent(tx, userId, parentId);
    if (row.kind === "folder" && parent?.kind === "note") throw folderInNote();
    const subtree = await noteSubtree(tx, userId, id);
    if (parentId && subtree.some(node => node.id === parentId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: t("server.notes.cycle"),
      });
    }
    await checkPlacement(tx, userId, parent, subtree);
    const oldParentId = row.parentId;
    const level = (levelId: string | null) =>
      levelId ? eq(markdownNotes.parentId, levelId) : isNull(markdownNotes.parentId);
    const siblingRows = await tx
      .select({ id: markdownNotes.id, parentId: markdownNotes.parentId })
      .from(markdownNotes)
      .where(
        and(
          eq(markdownNotes.userId, userId),
          isNull(markdownNotes.deletedAt),
          or(level(oldParentId), level(parentId))
        )
      )
      .orderBy(asc(markdownNotes.position), asc(markdownNotes.id));
    const oldSiblings = siblingRows
      .filter(s => s.parentId === oldParentId && s.id !== id)
      .map(s => s.id);
    const newSiblings = siblingRows
      .filter(s => s.parentId === parentId && s.id !== id)
      .map(s => s.id);
    newSiblings.splice(Math.min(index, newSiblings.length), 0, id);
    await tx
      .update(markdownNotes)
      .set({ parentId, updatedAt: new Date() })
      .where(and(eq(markdownNotes.id, id), eq(markdownNotes.userId, userId)));
    await normalizeSiblings(tx, userId, oldParentId, oldSiblings);
    await normalizeSiblings(tx, userId, parentId, newSiblings);
    const next = await ownNote(tx, userId, id, true);
    return noteTreeItem(next);
  });
}

/**
 * `set` written over the revision the note was shown with (that revision + 1,
 * updated now): the row, or undefined when it moved meanwhile (or went to the
 * trash, unless `evenDeleted`).
 */
export async function writeAtRevision(
  tx: NoteTx,
  userId: number,
  id: string,
  expectedRevision: number,
  set: PgUpdateSetSource<typeof markdownNotes>,
  opts: { evenDeleted?: boolean } = {}
): Promise<MarkdownNote | undefined> {
  const [next] = await tx
    .update(markdownNotes)
    .set({ ...set, contentRevision: sql`${markdownNotes.contentRevision} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(markdownNotes.id, id),
        eq(markdownNotes.userId, userId),
        opts.evenDeleted ? undefined : isNull(markdownNotes.deletedAt),
        eq(markdownNotes.contentRevision, expectedRevision)
      )
    )
    .returning();
  return next;
}

/** A new title, over the revision it was shown with; the text stays as it is. */
export async function renameNote(
  userId: number,
  id: string,
  title: string,
  expectedRevision: number
): Promise<NoteUpdated | NoteConflict> {
  return getDb().transaction(async (tx): Promise<NoteUpdated | NoteConflict> => {
    const current = await ownNote(tx, userId, id);
    if (current.deletedAt)
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.notes.deleted") });
    if (current.contentRevision !== expectedRevision)
      return { status: "conflict", current: noteDocument(current) };
    const derived = noteDerived(title, current.body);
    const next = await writeAtRevision(tx, userId, id, expectedRevision, {
      title,
      searchTitle: derived.searchTitle,
      searchText: derived.searchText,
    });
    if (!next) return { status: "conflict", current: noteDocument(await ownNote(tx, userId, id)) };
    return { status: "updated", note: noteDocument(next) };
  });
}

/**
 * A note that only groups others becomes a folder: only while it has no text
 * (nothing is lost), links no issue, and does not sit in a note.
 */
export async function convertNoteToFolder(userId: number, id: string): Promise<NoteTreeItem> {
  return getDb().transaction(async tx => {
    await lockNoteTree(tx, userId);
    const row = await ownNote(tx, userId, id, true);
    if (row.kind === "folder") return noteTreeItem(row);
    if (row.body.trim())
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.notes.convertHasText") });
    if (row.issueKey)
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: t("server.notes.convertLinked") });
    const parent = await activeParent(tx, userId, row.parentId);
    if (parent?.kind === "note") throw folderInNote();
    const derived = noteDerived(row.title, "");
    await tx
      .update(markdownNotes)
      .set({
        kind: "folder",
        body: "",
        bodyText: derived.bodyText,
        searchTitle: derived.searchTitle,
        searchText: derived.searchText,
        contentRevision: sql`${markdownNotes.contentRevision} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(markdownNotes.id, id), eq(markdownNotes.userId, userId)));
    await normalizeSiblings(tx, userId, row.parentId);
    return noteTreeItem(await ownNote(tx, userId, id, true));
  });
}

export async function deleteNote(
  userId: number,
  id: string
): Promise<{ batch: string; count: number }> {
  return getDb().transaction(async tx => {
    await lockNoteTree(tx, userId);
    await ownNote(tx, userId, id, true);
    const now = new Date();
    const batch = randomUUID();
    // The whole subtree in one statement, whatever its size: no id list is ever bound as parameters.
    const changed = (await tx.execute(sql`
      WITH RECURSIVE subtree(id, depth, path) AS (
        SELECT n.id, 0, ARRAY[n.id]::uuid[]
        FROM markdown_notes n
        WHERE n.id = ${id} AND n.user_id = ${userId} AND n.deleted_at IS NULL
        UNION ALL
        SELECT n.id, s.depth + 1, s.path || n.id
        FROM markdown_notes n
        JOIN subtree s ON n.parent_id = s.id
        WHERE n.user_id = ${userId} AND n.deleted_at IS NULL AND NOT n.id = ANY(s.path) AND s.depth < ${NOTE_MAX_DEPTH + 1}
      )
      UPDATE markdown_notes n
      SET deleted_at = ${now.getTime()}, delete_batch = ${batch}, delete_root_id = ${id}, updated_at = ${now.getTime()}
      FROM subtree
      WHERE n.id = subtree.id AND n.user_id = ${userId} AND n.deleted_at IS NULL
      RETURNING n.id
    `)) as { rows: { id: string }[] };
    return { batch, count: changed.rows.length };
  });
}

export async function restoreNoteBatch(
  userId: number,
  batch: string,
  toRoot: boolean
): Promise<{ ids: string[] }> {
  return getDb().transaction(async tx => {
    await lockNoteTree(tx, userId);
    const rows = await tx
      .select()
      .from(markdownNotes)
      .where(
        and(
          eq(markdownNotes.userId, userId),
          eq(markdownNotes.deleteBatch, batch),
          sql`${markdownNotes.deletedAt} IS NOT NULL`
        )
      );
    if (!rows.length) throw notFound();
    const root = rows.find(row => row.id === rows[0].deleteRootId);
    if (!root) throw notFound();
    let parentId = root.parentId;
    let parent: MarkdownNote | undefined;
    if (parentId) {
      [parent] = await tx
        .select()
        .from(markdownNotes)
        .where(
          and(
            eq(markdownNotes.id, parentId),
            eq(markdownNotes.userId, userId),
            isNull(markdownNotes.deletedAt)
          )
        );
      if (!parent) {
        if (!toRoot)
          throw new TRPCError({
            code: "CONFLICT",
            message: t("server.notes.parentDeleted"),
          });
        parentId = null;
      }
    }
    // Back under its parent only within the depth limit: that parent may have moved deeper meanwhile.
    if (parent) {
      const depthOf = new Map<string, number>([[root.id, 0]]);
      const children = new Map<string | null, MarkdownNote[]>();
      for (const row of rows) {
        const list = children.get(row.parentId);
        if (list) list.push(row);
        else children.set(row.parentId, [row]);
      }
      for (const [nodeId, depth] of depthOf)
        for (const child of children.get(nodeId) ?? [])
          if (!depthOf.has(child.id)) depthOf.set(child.id, depth + 1);
      // Too deep there now: back at the top level, as when its parent is gone (never stuck in the trash).
      await checkPlacement(tx, userId, parent, [...depthOf].map(([nodeId, depth]) => ({ id: nodeId, depth }))).catch((e: unknown) => {
        if (!(e instanceof TRPCError && e.code === "PRECONDITION_FAILED")) throw e;
        parentId = null;
      });
    }
    const now = new Date();
    const restored = await tx
      .update(markdownNotes)
      .set({
        parentId: sql`CASE WHEN id = ${root.id} THEN ${parentId} ELSE parent_id END`,
        deletedAt: null,
        deleteBatch: null,
        deleteRootId: null,
        contentRevision: sql`${markdownNotes.contentRevision} + 1`,
        updatedAt: now,
      })
      // The batch by its id, never its rows' ids bound one by one: a batch of any size comes back.
      .where(
        and(
          eq(markdownNotes.userId, userId),
          eq(markdownNotes.deleteBatch, batch),
          sql`${markdownNotes.deletedAt} IS NOT NULL`
        )
      )
      .returning({ id: markdownNotes.id });
    const siblings = await tx
      .select({ id: markdownNotes.id })
      .from(markdownNotes)
      .where(
        and(
          eq(markdownNotes.userId, userId),
          isNull(markdownNotes.deletedAt),
          parentId
            ? eq(markdownNotes.parentId, parentId)
            : isNull(markdownNotes.parentId)
        )
      )
      .orderBy(asc(markdownNotes.position), asc(markdownNotes.id));
    const ordered = siblings.map(row => row.id).filter(id => id !== root.id);
    ordered.splice(Math.min(root.position, ordered.length), 0, root.id);
    await normalizeSiblings(tx, userId, parentId, ordered);
    return { ids: restored.map(row => row.id) };
  });
}

export async function purgeMarkdownNotes(now = Date.now()): Promise<number> {
  const db = getDb();
  const users = await db
    .selectDistinct({ userId: markdownNotes.userId })
    .from(markdownNotes)
    .where(
      lt(markdownNotes.deletedAt, new Date(now - NOTE_TRASH_DAYS * 86_400_000))
    );
  let count = 0;
  for (const { userId } of users) {
    count += await db.transaction(async tx => {
      await lockNoteTree(tx, userId);
      const cutoff = new Date(now - NOTE_TRASH_DAYS * 86_400_000);
      const expired = await tx
        .select({ id: markdownNotes.id })
        .from(markdownNotes)
        .where(
          and(
            eq(markdownNotes.userId, userId),
            lt(markdownNotes.deletedAt, cutoff)
          )
        )
        .limit(1);
      if (!expired.length) return 0;
      // Expired notes no live or younger note still sits in, in one statement: no id list is bound.
      const gone = (await tx.execute(sql`
        DELETE FROM markdown_notes n
        WHERE n.user_id = ${userId} AND n.deleted_at < ${cutoff.getTime()}
          AND NOT EXISTS (
            SELECT 1 FROM markdown_notes c
            WHERE c.user_id = ${userId} AND c.parent_id = n.id
              AND (c.deleted_at IS NULL OR c.deleted_at >= ${cutoff.getTime()})
          )
        RETURNING n.id
      `)) as { rows: { id: string }[] };
      return gone.rows.length;
    });
  }
  return count;
}
