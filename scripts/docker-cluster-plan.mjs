// The pure parts of scripts/docker-update.mjs's cluster modes (deploy/cluster.yml): arguments,
// the colours and nginx's upstream, which migrations are pending and whether the running version
// can live with them; and the single stack's step order. No Docker here: api/dockerUpdate.test.ts
// checks them.
import { namesGiven } from "./lib/restore-accounts.mjs";

export const COLOURS = /** @type {const} */ (["blue", "green"]);

/** @param {"blue" | "green"} colour */
export const otherColour = (colour) => (colour === "blue" ? "green" : "blue");

/** The compose service of a colour's web replicas. */
export const webService = (colour) => `inkledger-web-${colour}`;

/**
 * nginx's upstream for a colour and the HTTPS port (deploy/nginx/upstream.conf is blue's on 443, for
 * the first start). The session cookie's name carries an explicit port (api/lib/session.ts): on
 * another HTTPS port the hash must read that name, or every session hashes alike onto one replica.
 * The plain-HTTP redirect is here too: it must name that port.
 * @param {"blue" | "green"} colour
 * @param {number} [httpsPort]
 */
export function upstreamConf(colour, httpsPort = 443) {
  const cookie = httpsPort === 443 ? "ikl_session" : `ikl_session_${httpsPort}`;
  const https = httpsPort === 443 ? "https://$host" : `https://$host:${httpsPort}`;
  return `# colour: ${colour}
# The web replicas in use, written by scripts/docker-update.mjs --cluster at each switch (this file
# is only the first start's). Docker's DNS gives every replica of the service: "resolve" follows
# replicas that come and go without a reload.
upstream web {
    zone web 64k;
    # Sticky by session: a user's live events and desk chat stay on one replica. The plain cookie
    # name holds while prod is on 443 (an explicit port goes into the name: ikl_session_<port>).
    # Not "consistent": with servers found by "resolve" it spread one session over every replica.
    hash $cookie_${cookie};
    server ${webService(colour)}:47823 resolve;
}

server {
    listen 80;
    include /etc/nginx/state/server_name.conf;
    return 301 ${https}$request_uri;
}
`;
}

/** The colour an upstream file serves, or null when it names none. */
export function colourOf(conf) {
  const m = /^# colour: (blue|green)$/m.exec(conf ?? "");
  return m ? /** @type {"blue" | "green"} */ (m[1]) : null;
}

/**
 * Whether the version running now can live with what the new image would do to the database
 * ("compatible": blue/green, the canary may apply it) or not ("breaking": everything stops, then
 * migrates). The report is the new image's own `node dist/cli.js migrations-compat --db` (its
 * classifier, api/queries/migrationCompat.ts, against the database's migration_compat registry).
 * Unreadable, a schema the image doesn't know (skipped, changed, unknown rows), a data step to run
 * or a pending migration not compatible: breaking.
 * @param {unknown} report
 * @returns {{ verdict: "compatible" | "breaking", pending: string[], reason: string }}
 */
export function migrationVerdict(report) {
  const db = report && typeof report === "object" && "db" in report ? /** @type {Record<string, unknown>} */ (report.db) : null;
  const list = (v) => (Array.isArray(v) ? v : null);
  const pendingRows = list(db?.pending);
  if (!db || !pendingRows || !pendingRows.every((m) => m && typeof m.tag === "string" && typeof m.compat === "string")) {
    return { verdict: "breaking", pending: [], reason: "the new image's migrations can't be read" };
  }
  const pending = pendingRows.map((m) => m.tag);
  const odd = ["skipped", "changed", "unknown"].flatMap((k) => (list(db[k]) ?? []).map((m) => `${k} ${typeof m === "string" ? m : (m?.tag ?? m?.createdAt ?? "?")}`));
  if (odd.length) return { verdict: "breaking", pending, reason: `the database has migrations this image doesn't know as applied: ${odd.join(", ")}` };
  const dataPending = list(db.dataPending);
  if (!dataPending) return { verdict: "breaking", pending, reason: "the new image doesn't say which data steps it would run" };
  if (dataPending.length) return { verdict: "breaking", pending, reason: `data steps to run: ${dataPending.join(", ")}` };
  if (pending.length === 0) return { verdict: "compatible", pending, reason: "no migration pending" };
  const breaking = pendingRows.filter((m) => m.compat !== "compatible").map((m) => m.tag);
  if (breaking.length) return { verdict: "breaking", pending, reason: `not compatible with the running version: ${breaking.join(", ")}` };
  return { verdict: "compatible", pending, reason: "every pending migration is compatible with the running version" };
}

/**
 * The single stack's update (deploy/staging.yml), in the order docker-update.mjs runs it. The images
 * are built (or pulled) while the app still serves; then the app stops and the database is dumped,
 * right before the swap: a rollback that restores the dump loses no write made during the build,
 * and sends no outbox entry twice (as the cluster's breaking path). Without a backup nothing needs
 * the app stopped ahead of the swap.
 * @param {{ backup: boolean }} o
 * @returns {("keep-previous" | "build" | "stop-app" | "dump" | "swap")[]}
 */
export function singleUpdateSteps({ backup }) {
  return ["keep-previous", "build", ...(backup ? /** @type {const} */ (["stop-app", "dump"]) : []), "swap"];
}

/** A short or full commit id. */
const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * The script's arguments. Flags as before (--dry-run, --no-backup, --rehearse-rollback), plus
 * --cluster, --canary <sha | off>, --restore <dump>, --yes (a restore on the default project),
 * --keep-off <usernames | none> (who a restore leaves turned off) and --stay-stopped (nothing started after it);
 * one mode at a time.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const o = { dry: false, noBackup: false, rehearse: false, cluster: false, yes: false, stayStopped: false, canary: /** @type {string | null} */ (null), restore: /** @type {string | null} */ (null), keepOff: /** @type {string[] | null} */ (null) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dry = true;
    else if (a === "--no-backup") o.noBackup = true;
    else if (a === "--rehearse-rollback") o.rehearse = true;
    else if (a === "--cluster") o.cluster = true;
    else if (a === "--yes") o.yes = true;
    else if (a === "--stay-stopped") o.stayStopped = true;
    else if (a === "--keep-off") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`docker-update: ${a} needs a value`);
      o.keepOff = namesGiven(v);
    } else if (a === "--canary" || a === "--restore") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`docker-update: ${a} needs a value`);
      if (a === "--canary") {
        if (v !== "off" && !SHA.test(v)) throw new Error(`docker-update: --canary takes a commit id or "off", not "${v}"`);
        o.canary = v;
      } else o.restore = v;
    } else throw new Error(`docker-update: unknown argument ${a}`);
  }
  if ([o.canary !== null, o.restore !== null].filter(Boolean).length > 1) throw new Error("docker-update: --canary and --restore go one at a time");
  if (o.stayStopped && o.restore === null) throw new Error("docker-update: --stay-stopped goes with --restore only");
  if (o.keepOff && o.restore === null) throw new Error("docker-update: --keep-off goes with --restore only");
  if (o.rehearse && (o.canary !== null || o.restore !== null)) throw new Error("docker-update: --rehearse-rollback goes with an update only");
  return o;
}

/**
 * INKLEDGER_CLUSTER read strictly: unset, "" or "0" is the single stack, "1" the cluster; anything
 * else stops the script rather than guessing which stack to change.
 * @param {string | undefined} raw
 */
export function clusterFlag(raw) {
  const v = raw ?? "";
  if (v === "" || v === "0") return false;
  if (v === "1") return true;
  throw new Error(`docker-update: INKLEDGER_CLUSTER must be "", "0" or "1", not "${v}"`);
}

/**
 * The variables of a .env file as compose reads it for interpolation (KEY=value, optional quotes,
 * # comments). The shell's environment wins over it, as in compose.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseDotEnv(text) {
  /** @type {Record<string, string>} */
  const vars = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    vars[m[1]] = v;
  }
  return vars;
}

/** Whether an env file sets an https PUBLIC_URL (the canary's own: sign-in redirects come from it). */
export function setsHttpsPublicUrl(text) {
  const url = parseDotEnv(text).PUBLIC_URL ?? "";
  return /^https:\/\/[^\s/]+/.test(url);
}

/**
 * What the deploy says about the canary's light switch (the Cluster page, server setting
 * "canary.enabled"), given its stored JSON as psql prints it: null when the canary serves the app
 * (on, or never set), a line saying how to turn it back on when it was switched off. The deploy never
 * moves the switch: who turned it off turns it on, from the page.
 */
export function canarySwitchNote(stored) {
  return String(stored ?? "").trim() === "false"
    ? "! The canary is switched OFF in the app: it answers every page with a link to production. Turn it on from the Cluster page (/cluster) when it should serve."
    : null;
}
