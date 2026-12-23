import { INSTALL_PATH } from "@contracts/downloads";

export type DevicePlatform = "android" | "ios" | "desktop";

/** Which install steps to show, from the browser's user agent. */
export function detectPlatform(ua: string, touchPoints = 0): DevicePlatform {
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  // iPadOS Safari presents itself as a Mac, but has a touch screen.
  if (/macintosh/i.test(ua) && touchPoints > 1) return "ios";
  return "desktop";
}

/**
 * Where a new device opens the install page: the server's Tailscale address
 * (with its port) when there is one (a phone can't reach "localhost"), else
 * this origin.
 */
export function installUrl(tailnetOrigins: string[], origin: string): string {
  const here = new URL(origin);
  if (here.hostname.endsWith(".ts.net") || tailnetOrigins.length === 0) return `${here.origin}${INSTALL_PATH}`;
  return `${tailnetOrigins[0]}${INSTALL_PATH}`;
}

/** One way to write a size everywhere: "512 B", "1.5 KB", "12.4 MB". */
export { formatBytes } from "./initials";
