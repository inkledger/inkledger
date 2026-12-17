// The published site's privacy check (docs/work/public-site.md): every host named anywhere in
// dist-pages (pages, demo, recording, scripts and their source maps) must be in the allowlist below,
// every e-mail address on an example domain, and no local path may appear. A list of real names
// or hosts to refuse would itself publish them, so it is an allowlist only.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../dist-pages", import.meta.url).pathname;

/** Hosts the site may name: the project's own, standards and libraries, fictional ones, and the comparison's sources. */
const HOSTS = [
  /(^|\.)example(\.(com|org|net))?$/,
  /^([a-z0-9-]+\.)*localhost$/,
  /^inkledger\.github\.io$/,
  /^(www\.)?github\.com$/,
  /^(raw|gist|objects|avatars)\.githubusercontent\.com$/,
  /^ghcr\.io$/,
  /^codespaces\.new$/,
  /^(www\.)?w3\.org$/,
  /^(www\.)?sitemaps\.org$/,
  /^(www\.)?schema\.org$/,
  /^reactjs\.org$/,
  /^react\.dev$/,
  /^tailwindcss\.com$/,
  /^(www\.)?radix-ui\.com$/,
  /^lucide\.dev$/,
  /^(www\.)?npmjs\.com$/,
  /^json-schema\.org$/,
  /^tc39\.es$/,
  /^developer\.mozilla\.org$/,
  /^support\.atlassian\.com$/,
  /^marketplace\.atlassian\.com$/,
  /^(www|help)\.tempo\.io$/,
  /^(www\.)?kimai\.(org|cloud)$/,
  /^127\.0\.0\.1$/,
  // Public services the app itself names (links, help texts, endpoints a user may configure).
  /^id\.atlassian\.com$/,
  /^outlook\.office\.com$/,
  /^drive\.google\.com$/,
  /^tailscale\.com$/,
  /^s3\.[a-z0-9-]+\.amazonaws\.com$/,
  /^(api\.)?open-meteo\.com$/,
  /^reactrouter\.com$/,
  /^trpc\.io$/,
];

/** Placeholder addresses the app's own texts show (sign-in hints, a git remote's user). */
const MAILS = new Set(["name@company.com", "nome@azienda.com", "nome@azienda.it", "git@github.com"]);

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(html|js|mjs|css|json|map|xml|txt|svg)$/.test(name)) files.push(p);
  }
})(ROOT);

const problems = new Map();
const flag = (what, file) => problems.set(what, (problems.get(what) ?? new Set()).add(relative(ROOT, file)));
for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const [, host] of text.matchAll(/\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+)(?=[:/"'\s)\]>?#]|$)/gi)) {
    if (!HOSTS.some((re) => re.test(host.toLowerCase()))) flag("host " + host, file);
  }
  // A domain ends in letters (a package's "name@1.2.3" is no address).
  for (const [mail, domain] of text.matchAll(/\b[\w.+-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi)) {
    if (/\.(js|mjs|css|png|svg|webp|woff2?)$/i.test(domain) || MAILS.has(mail.toLowerCase())) continue;
    if (!/(^|\.)example(\.(com|org|net))?$/i.test(domain)) flag("e-mail " + mail, file);
  }
  for (const [p] of text.matchAll(/\/(Users|home|private\/tmp|var\/folders)\/[\w.-]+/g)) flag("local path " + p, file);
}

if (problems.size) {
  for (const [what, where] of problems) console.log(`✗ ${what}  (${[...where].slice(0, 3).join(", ")}${where.size > 3 ? ", …" : ""})`);
  console.log(`${problems.size} finding(s) in ${files.length} files: add a host to the allowlist only if it is public and meant to be there.`);
  process.exit(1);
}
console.log(`✓ privacy: ${files.length} files, every host allowed, no e-mail or local path`);
