import devServer from "@hono/vite-dev-server"
import path from "path"
const __dirname = import.meta.dirname
import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv, type Plugin } from "vite"

/** The build's id in the page (contracts/appBuild.ts): only on a real build, so dev never asks to reload. */
function appBuild(): Plugin {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return {
    name: "app-build",
    apply: "build",
    transformIndexHtml: () => [{ tag: "meta", attrs: { name: "app-build", content: id }, injectTo: "head" }],
  }
}

/**
 * Dev only: a new migration (drizzle/meta/_journal.json changed) is applied at
 * once to the dev database. The API module stays loaded across edits, and its
 * database migrates only when first opened, so without this a new table only
 * came with a restart (and the pages failed on it meanwhile).
 */
function migrateOnNewMigration(): Plugin {
  return {
    name: "migrate-on-new-migration",
    apply: "serve",
    configureServer(server) {
      const journal = path.resolve(__dirname, "drizzle/meta/_journal.json")
      server.watcher.add(journal)
      server.watcher.on("change", file => {
        if (path.resolve(file) !== journal) return
        void server
          .ssrLoadModule("/api/queries/connection.ts")
          .then(m => (m as { migrateDb: () => Promise<void> }).migrateDb())
          .then(
            () => server.config.logger.info("[db] new migrations applied"),
            (e: unknown) => server.config.logger.error(`[db] migrating failed: ${String(e)}`)
          )
      })
    },
  }
}

/**
 * The page's build takes contracts/i18n/client.ts for contracts/i18n/index.ts (however it
 * is imported): English in the first load, other languages on demand. The server (SSR, the
 * dev server's API) keeps every language.
 */
function clientI18n(): Plugin {
  const index = path.resolve(__dirname, "contracts/i18n/index.ts")
  const client = path.resolve(__dirname, "contracts/i18n/client.ts")
  return {
    name: "client-i18n",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (options?.ssr || !/i18n(\/index(\.ts)?)?$/.test(source)) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      return resolved?.id === index ? client : null
    },
  }
}

/** The dev server on the local network, from .env (.env.example): DEV_HOST, DEV_ALLOWED_HOSTS. */
const devEnv = loadEnv("development", __dirname, "DEV_")
const csv = (raw: string | undefined) => (raw ?? "").split(",").map(s => s.trim()).filter(Boolean)

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    // Framed modules' code and documents (/modules/run, /modules/frame) are the server's too.
    devServer({ entry: "api/boot.ts", exclude: [/^\/(?!api\/|modules\/(?:run|frame)\/).*$/] }),
    react(),
    clientI18n(),
    appBuild(),
    migrateOnNewMigration()],
  server: {
    port: 3000,
    // IPv4 loopback: what `tailscale serve` and the native app point at
    // (DEV_HOST=0.0.0.0 keeps it and adds the local network).
    host: devEnv.DEV_HOST || "127.0.0.1",
    // Reached over the tailnet or the LAN too (the server checks hosts itself).
    allowedHosts: [".ts.net", ".local", ...csv(devEnv.DEV_ALLOWED_HOSTS)],
    // The pages' modules transformed when the server starts, not on a page's first visit
    // (dev serves modules one by one: Issues and Settings waited on ~70 of them).
    warmup: { clientFiles: ["./src/main.tsx", "./src/pages/*.tsx"] },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@contracts": path.resolve(__dirname, "./contracts"),
      "@db": path.resolve(__dirname, "./db"),
      "db": path.resolve(__dirname, "./db"),
    },
  },
  envDir: path.resolve(__dirname),
  // Only the static demo's build sets it (vite.demo.config.ts): here its branches fold away.
  define: { "import.meta.env.VITE_DEMO": "undefined" },
  build: {
    outDir: path.resolve(__dirname, "dist/public"),
    emptyOutDir: true,
    // Public source (the repo is open): stack traces and devtools read the real code.
    sourcemap: true,
    rolldownOptions: {
      // The app (its entry keeps the name index-*.js), and the Outlook add-in's pane (docs/outlook.md).
      input: { index: path.resolve(__dirname, "index.html"), outlook: path.resolve(__dirname, "outlook.html") },
    },
  },
});
