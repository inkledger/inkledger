#!/usr/bin/env node
// The proxy image (Dockerfile, target proxy) as it runs behind another nginx that ends TLS: the
// person's address, the name, the size limit, a session on one replica, streams passed on unbuffered.
//   docker build --target proxy -t inkledger-proxy:check . && node scripts/behind-proxy-check.mjs inkledger-proxy:check
import { spawnSync } from "node:child_process";
import { request } from "node:http";

const image = process.argv[2] ?? "inkledger-proxy:check";
const NODE = "node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5";
const NGINX = "nginx:alpine@sha256:713fc2ebfd92e8217db451477182ee91944b123d2b1ee9fd5a8c6e91ca6c3a11";
const NAME = "inkledger.example.com";
const CANARY = "canary.example.com";
const project = `ikl-behind-proxy-${process.pid}`;

// A stand-in for a web replica: says what reached it; its stream stays open, and
// a second event goes out only once asked (/more): the first travels with the headers, so it alone
// would pass a proxy that buffers.
const replica = `
const { hostname } = require("node:os");
let open;
require("node:http").createServer((req, res) => {
  if (req.url === "/stream") {
    res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
    open = res;
    return void res.write("data: first\\n\\n");
  }
  if (req.url === "/more") open.write("data: second\\n\\n");
  req.resume().on("end", () => res.end(JSON.stringify({ replica: hostname(), headers: req.headers })));
}).listen(47823);`;
// The front proxy as docs/self-hosting.md gives it (TLS left out: nothing here depends on it).
const front = `server {
  listen 80;
  client_max_body_size 25m;
  location / {
    proxy_pass http://proxy:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_read_timeout 300s;
  }
}`;
const health = (cmd) => ({ test: ["CMD-SHELL", cmd], interval: "1s", timeout: "3s", retries: 30 });
const proxy = { image, volumes: ["/etc/nginx/state"], ports: ["127.0.0.1::8080"], depends_on: ["inkledger-web-blue"] };
const stack = {
  networks: { default: { ipam: { config: [{ subnet: "10.213.77.0/24" }] } } },
  services: {
    "inkledger-web-blue": { image: NODE, command: ["node", "-e", replica.replaceAll("$", "$$$$")], deploy: { replicas: 2 }, healthcheck: health("wget -qO- http://127.0.0.1:47823/") },
    // Trusts the front by its address.
    proxy: { ...proxy, environment: { INKLEDGER_SERVER_NAME: NAME, INKLEDGER_TRUSTED_PROXY: "10.213.77.10" } },
    // Trusts the default: the gateway, a front running on the host.
    "proxy-host": { ...proxy, environment: { INKLEDGER_SERVER_NAME: NAME, INKLEDGER_CANARY_NAME: CANARY } },
    "inkledger-canary": { image: NODE, command: ["node", "-e", replica.replaceAll("$", "$$$$")], hostname: "canary", healthcheck: health("wget -qO- http://127.0.0.1:47823/") },
    front: {
      image: NGINX,
      ports: ["127.0.0.1::80"],
      networks: { default: { ipv4_address: "10.213.77.10" } },
      depends_on: { proxy: { condition: "service_healthy" } },
      configs: [{ source: "front", target: "/etc/nginx/conf.d/default.conf" }],
      healthcheck: health("nc -z 127.0.0.1 80"),
    },
  },
  // Compose reads $ as a variable: doubled.
  configs: { front: { content: front.replaceAll("$", "$$$$") } },
};

const compose = (args, o = {}) => {
  const r = spawnSync("docker", ["compose", "-p", project, "-f", "-", ...args], { input: JSON.stringify(stack), encoding: "utf8", ...o });
  if (r.status !== 0) throw new Error(`docker compose ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
};
const port = (service, inner) => Number(compose(["port", service, String(inner)]).split(":").pop());

/** One request; `onText` sees the body so far at each piece, and ends it by returning true. */
const ask = (p, { path = "/", headers = {}, body, onText } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: p, path, method: body ? "POST" : "GET", headers: { host: NAME, ...headers }, timeout: 15_000 }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => {
        text += d;
        if (!onText?.(text)) return;
        resolve({ status: res.statusCode, headers: res.headers, text });
        req.destroy();
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("timeout", () => req.destroy(new Error("no answer in 15 s")));
    req.on("error", reject);
    req.end(body);
  });

let failed = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? "✓" : "✗"} ${what}${ok ? "" : `: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};

try {
  compose(["up", "-d", "--wait", "--wait-timeout", "90"]);
  const viaFront = port("front", 80);
  const direct = port("proxy-host", 8080);
  const seen = async (p, o) => JSON.parse((await ask(p, o)).text);

  const plain = await seen(viaFront, { headers: { "x-forwarded-for": "203.0.113.9" } });
  check(plain.headers.host === NAME, "the name arrives as the browser sent it", plain.headers.host);
  check(plain.headers["x-forwarded-proto"] === "https", "the app is told https", plain.headers["x-forwarded-proto"]);
  const address = plain.headers["x-forwarded-for"];
  check(!address.includes("203.0.113.9") && address !== "10.213.77.10" && !address.includes(","), "the address is the one the front saw, never one a client writes", address);

  const fromHost = await seen(direct, { headers: { "x-forwarded-for": "198.51.100.7" } });
  check(fromHost.headers["x-forwarded-for"] === "198.51.100.7", "a front on the host is trusted by default", fromHost.headers["x-forwarded-for"]);

  const stranger = await seen(port("proxy", 8080), { headers: { "x-forwarded-for": "198.51.100.7" } });
  check(stranger.headers["x-forwarded-for"] !== "198.51.100.7", "anyone else is not", stranger.headers["x-forwarded-for"]);

  const other = await ask(direct, { headers: { host: "other.example.com" } }).then((r) => r.status, (e) => e.code);
  check(other === "ECONNRESET", "another name gets no answer", other);

  const nameOff = await ask(direct, { headers: { host: CANARY } }).then((r) => r.status, (e) => e.code);
  check(nameOff === "ECONNRESET", "the canary's name gets no answer while it is off", nameOff);
  // As docker-cluster.mjs puts it in place.
  compose(["exec", "-T", "proxy-host", "sh", "-c", "cp /etc/nginx/inkledger/canary.conf /etc/nginx/state/canary.conf && nginx -t -q -c /etc/nginx/inkledger/inkledger.conf && nginx -s reload -c /etc/nginx/inkledger/inkledger.conf"]);
  // A reload is not at once: a new container start is, and reads the same state.
  compose(["restart", "proxy-host"]);
  compose(["up", "-d", "--wait", "--wait-timeout", "60", "--no-recreate"]);
  const again = port("proxy-host", 8080);
  check((await seen(again, { headers: { host: CANARY } })).replica === "canary", "the canary answers to its own name", "other");
  check((await seen(again)).replica !== "canary", "production's name never reaches the canary", "canary");

  const on = async (cookie) => (await seen(viaFront, { headers: { cookie: `ikl_session=${cookie}` } })).replica;
  const one = new Set(await Promise.all(Array.from({ length: 12 }, () => on("same"))));
  check(one.size === 1, "a session stays on one replica", [...one]);
  const many = new Set(await Promise.all(Array.from({ length: 40 }, (_, i) => on(`s${i}`))));
  check(many.size === 2, "sessions use both replicas", [...many]);

  const start = await ask(again, { path: "/stream", onText: () => true });
  check(start.headers["x-accel-buffering"] === "no", "a stream's wish not to be buffered reaches the proxy in front", start.headers);
  const cookie = { cookie: "ikl_session=stream" };
  let asked = false;
  const stream = await ask(viaFront, {
    path: "/stream",
    headers: cookie,
    onText: (text) => {
      if (!asked && text.includes("data: first")) {
        asked = true;
        ask(viaFront, { path: "/more", headers: cookie }).catch(() => undefined);
      }
      return text.includes("data: second");
    },
  }).catch((e) => ({ text: String(e) }));
  check(stream.text.includes("data: second"), "a stream's later events pass both proxies while it stays open", stream.text);

  const fits = await ask(viaFront, { body: Buffer.alloc(24 * 1024 * 1024) });
  check(fits.status === 200, "24 MiB pass", fits.status);
  const large = await ask(again, { headers: { "content-length": String(26 * 1024 * 1024) }, body: Buffer.alloc(1) }).catch((e) => ({ status: e.code }));
  check(large.status === 413, "26 MiB are refused (413)", large.status);
} catch (e) {
  failed++;
  console.error(e instanceof Error ? e.message : e);
  console.error(spawnSync("docker", ["compose", "-p", project, "-f", "-", "logs", "--tail", "30"], { input: JSON.stringify(stack), encoding: "utf8" }).stdout);
} finally {
  compose(["down", "-v", "--remove-orphans", "--timeout", "1"]);
}
if (failed) process.exit(1);
