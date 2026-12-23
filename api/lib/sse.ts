import type { SSEStreamingApi } from "hono/streaming";

/** A comment line now and then keeps proxies (and the browser) from closing an idle stream. */
export const KEEPALIVE_MS = 25_000;
export const KEEPALIVE_LINE = ": keepalive\n\n";

/** Keeps a stream alive while its answer is silent; call what it returns once the answer has ended. */
export function keepAlive(stream: Pick<SSEStreamingApi, "write">): () => void {
  const timer = setInterval(() => void stream.write(KEEPALIVE_LINE).catch(() => undefined), KEEPALIVE_MS);
  timer.unref();
  return () => clearInterval(timer);
}
