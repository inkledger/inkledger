import fs from "node:fs";
import { Readable } from "node:stream";

/**
 * A file on disk as a route's answer, streamed (a request never holds it whole in memory).
 * A HEAD gets the headers only: its body is dropped unread, and a stream opened for it
 * would hold the file open.
 */
export function fileResponse(method: string, full: string, headers: Record<string, string>): Response {
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(Readable.toWeb(fs.createReadStream(full)) as ReadableStream<Uint8Array>, { status: 200, headers });
}
