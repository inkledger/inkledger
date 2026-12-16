// The pure parts of scripts/docker-update.mjs's cluster modes (deploy/cluster.yml): arguments,
// the colours and nginx's upstream, which migrations are pending and whether the running version
// can live with them. No Docker here: api/dockerUpdate.test.ts checks them.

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
    hash $cookie_${cookie} consistent;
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
 * The migrations of a journal (drizzle/meta/_journal.json) a database hasn't applied: drizzle
 * applies those whose \`when\` is past the newest \`created_at\` it recorded. Null for a journal that
 * can't be read (nothing is known: the caller takes the careful way).
 * @param {unknown} journal
 * @param {number} appliedMax
 * @returns {string[] | null}
 */
export function pendingMigrations(journal, appliedMax) {
  const entries = journal && typeof journal === "object" && "entries" in journal ? journal.entries : null;
  if (!Array.isArray(entries)) return null;
  const pending = [];
  for (const e of entries) {
    if (!e || typeof e.tag !== "string" || typeof e.when !== "number") return null;
    if (e.when > appliedMax) pending.push(e.tag);
  }
  return pending;
}

/**
 * Whether the version running now can live with the pending migrations ("compatible": blue/green,
 * the canary may apply them) or not ("breaking": everything stops, then migrates).
 * Nothing pending is compatible. Anything else is breaking until the classification is wired.
 * TODO(S2 feat/migration-compat): classify with api/queries/migrationCompat.ts classifyPending
 * (the new image's journal and SQL files against the database's migration_compat registry).
 * @param {string[] | null} pending
 * @returns {{ verdict: "compatible" | "breaking", pending: string[], reason: string }}
 */
export function pendingMigrationsCompat(pending) {
  if (pending === null) return { verdict: "breaking", pending: [], reason: "the new image's migrations can't be read" };
  if (pending.length === 0) return { verdict: "compatible", pending, reason: "no migration pending" };
  return { verdict: "breaking", pending, reason: "pending migrations are not classified yet (taken as breaking)" };
}

/** A short or full commit id. */
const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * The script's arguments. Flags as before (--dry-run, --no-backup, --rehearse-rollback), plus
 * --cluster, --canary <sha | off>, --restore <dump> and --yes (a restore on the default project);
 * one mode at a time.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const o = { dry: false, noBackup: false, rehearse: false, cluster: false, yes: false, canary: /** @type {string | null} */ (null), restore: /** @type {string | null} */ (null) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dry = true;
    else if (a === "--no-backup") o.noBackup = true;
    else if (a === "--rehearse-rollback") o.rehearse = true;
    else if (a === "--cluster") o.cluster = true;
    else if (a === "--yes") o.yes = true;
    else if (a === "--canary" || a === "--restore") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`docker-update: ${a} needs a value`);
      if (a === "--canary") {
        if (v !== "off" && !SHA.test(v)) throw new Error(`docker-update: --canary takes a commit id or "off", not "${v}"`);
        o.canary = v;
      } else o.restore = v;
    } else throw new Error(`docker-update: unknown argument ${a}`);
  }
  if ([o.canary !== null, o.restore !== null].filter(Boolean).length > 1) throw new Error("docker-update: --canary and --restore go one at a time");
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
