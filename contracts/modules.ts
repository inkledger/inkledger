/**
 * Add-on modules: closed bundles signed by the publisher, unlocked by an
 * offline licence (seal, api/vendor/seal). The server checks signature, hashes
 * and licence on every request and serves only verified bytes; the page loads
 * a module's ESM and mounts it into slots, handing it the host API below.
 * A module runs with the page's privileges: trust rests on the signature.
 */

/** The host API versions this inkledger runs: 1 in the page (publisher code only), 2 in sandboxed frames. */
export const HOST_API = { min: 1, max: 2 } as const;
/**
 * The single host API version told to a Store from before ranges (it reads `api`
 * only): v1, which every v1 build answers to. A current Store reads HOST_API.
 */
export const STORE_HOST_API = 1;

/**
 * Where modules can draw. "panel-edge" is a zero-size anchor on the bottom-left
 * corner of the main panel: whatever a module draws there floats above the
 * page and never takes room in the layout.
 */
/**
 * Where modules draw. Adding a slot is compatible (host API stays v1); an
 * older inkledger refuses a manifest naming one it does not know.
 */
export const SLOT_IDS = ["sidebar-footer", "dashboard-overlay", "panel-edge", "dashboard-widget", "dashboard-backdrop", "dashboard-action", "settings", "sidebar-rail", "mobile-more", "mobile-dock", "dashboard-perch", "app-stage", "screensaver"] as const;
export type SlotId = (typeof SLOT_IDS)[number];

/**
 * Where a module's code runs: "frame" in its own sandboxed frame (opaque
 * origin, the host API over messages); "inpage" in the app's page, with its
 * privileges (publisher-signed host API v1 only). Old manifests are "inpage".
 */
export const MODULE_RUNTIMES = ["frame", "inpage"] as const;
export type ModuleRuntime = (typeof MODULE_RUNTIMES)[number];

/** What a framed module may ask the host for beyond the basics: declared in its signed manifest, closed. */
export const MODULE_CAPABILITIES = [
  "runtime",
  "surfaces.light",
  "page.importance",
  "page.ledges",
  "page.info",
  "pointer",
  "pointer.page",
  "page.overlay",
  "page.anchors",
  "page.events",
  "sheet",
  "share",
  "download",
  "download.large",
  "open-image",
  "geo",
  "cache",
  "dock",
  "backdrop.preblurred",
  "layout",
  "drag",
] as const;
export type ModuleCapability = (typeof MODULE_CAPABILITIES)[number];

export const LICENSE_CONTEXT = "inkledger-license-v1\n";
export const PACKAGE_CONTEXT = "inkledger-package-v1\n";
export const LICENSE_VERSION = 1;
export const MANIFEST_FILE = "manifest.json";
export const SIGNATURE_FILE = "manifest.sig";
export const BUNDLE_MAX_BYTES = 2 * 1024 * 1024;

export type { LicensePayload, ModuleCommand, ModuleManifest } from "./modulesSchema";
import type { ModuleCommand } from "./modulesSchema";

/** Whether a host API range meets the versions this inkledger runs. */
export const hostApiFits = (r: { min: number; max: number }): boolean => r.min <= HOST_API.max && HOST_API.min <= r.max;

/** Whether a manifest runs on this inkledger: its host API range and every slot it names. */
export const runsHere = (m: { hostApi: { min: number; max: number }; slots: readonly string[] }): boolean =>
  hostApiFits(m.hostApi) && m.slots.every((s) => (SLOT_IDS as readonly string[]).includes(s));

export type ModuleStatus =
  | { state: "active" }
  | { state: "needs-license" }
  /** Licensed, but not active on this server (WP-19): the store counts the servers of a licence */
  | { state: "needs-activation" }
  | { state: "unsupported-host-api" }
  | { state: "invalid"; reason: string };

/** What the page sees of an installed module. */
export type ModuleListEntry = {
  id: string;
  version: string;
  product: string;
  name: { en: string; it: string };
  slots: SlotId[];
  status: ModuleStatus;
  /** Content-addressed URL of the entry, only when active. */
  entryUrl: string | null;
  /** SRI of the entry ("sha256-…"), only when active. */
  integrity: string | null;
  /** Which build this is (a rebuild keeps its version): hex of the signature's hash, 32 chars. */
  build: string | null;
  runtime: ModuleRuntime;
  capabilities: ModuleCapability[];
  /** Its keyboard commands (a framed module's, told to its views as page event "command"). */
  commands: ModuleCommand[];
  /** A framed module's document (session cookie), only when active; entryUrl stays null for it. */
  frameUrl: string | null;
  /** A framed module's code token (MODULES_RUN_PATH, no cookie), when active and granted to this account. */
  token: string | null;
};

export const MODULES_PATH = "/api/modules";
/** Framed modules' code, by token (opaque frames send no cookie); outside /api, so tokens never reach the request log. */
export const MODULES_RUN_PATH = "/modules/run";
/** A framed module's sandboxed document. */
export const MODULES_FRAME_PATH = "/modules/frame";
/** How long a code token lasts (modules.list hands out a fresh one). */
export const RUN_TOKEN_MS = 3600_000;
/**
 * What the host holds a framed module to and its bootstrap keeps to by itself: rates (calls a second,
 * burst), the longest side of an overlay's mask, how often a frame beats, how long a cleanup may take.
 */
export const FRAME_LIMITS = {
  read: [10, 30],
  write: [4, 16],
  files: [4, 16],
  hit: [10, 10],
  light: [30, 30],
  maskSide: 512,
  beatMs: 500,
  cleanupMs: 1000,
} as const;
export const STORAGE_MAX_BYTES = 16 * 1024;
export const STORAGE_MAX_KEYS = 64;

/** Module files (host API files): a cache, per user and module. */
export const FILE_MAX_BYTES = 512 * 1024;
export const FILES_MAX_COUNT = 48;
export const FILES_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
/** Files nobody read for this long go. */
export const FILES_MAX_IDLE_MS = 30 * 86_400_000;
export const FILE_TYPES = ["image/webp", "image/png", "image/avif"] as const;
/** A picture a framed module hands the host (share, download, open, cache): crosses as a Blob, never base64. */
export const PICTURE_MAX_BYTES = 4 * 1024 * 1024;
/** A large file a framed module hands the host to save ("download.large", e.g. a film): a Blob handle, never copied. */
export const DOWNLOAD_LARGE_MAX_BYTES = 64 * 1024 * 1024;

/** How much of a dashboard backdrop shows through (veil and blur, set by the host). */
export const BACKDROP_VISIBILITY = ["subtle", "normal", "scenic"] as const;
export type BackdropVisibility = (typeof BACKDROP_VISIBILITY)[number];

/** A module's saved progress as a file (exported and imported from the Store badge). */
export const PROGRESS_FILE_FORMAT = "inkledger-progress-v1";
export const PROGRESS_FILE_EXTENSION = ".iklprogress";
