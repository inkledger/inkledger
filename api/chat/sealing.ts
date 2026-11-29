import { openBytesFor } from "../lib/crypto";

/** Sealed for its row: bytes moved to another file (or thread) don't open. */
export const chatFileScope = (threadId: number, id: number) => `chat-file:${threadId}:${id}`;

/** A chat file row's bytes, opened. */
export const openChatFile = (row: { data: Buffer; threadId: number; id: number }): Buffer => openBytesFor(row.data, chatFileScope(row.threadId, row.id));
