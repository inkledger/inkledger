// The static demo (docs/work/public-site.md): the app's pages answered in the browser from a
// recording (src/demo), published under /inkledger/demo/ on GitHub Pages. Its own output folder:
// the app's build (dist/) is never touched. The recording comes from scripts/demo-record.mjs.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { defineConfig, type Plugin } from "vite"
import base from "./vite.config.ts"

const __dirname = import.meta.dirname
const BASE = process.env.DEMO_BASE ?? "/inkledger/demo/"
const RECORDING = path.resolve(__dirname, "dist-pages/recording.json")
const OUT = path.resolve(__dirname, "dist-pages/demo")

/** The demo's page: its own entry, English, and the recording beside it. */
function demoPage(): Plugin {
  return {
    name: "demo-page",
    apply: "build",
    // Before Vite reads the page's scripts: the demo's entry in place of the app's.
    transformIndexHtml: { order: "pre", handler: html => html.replace('<html lang="it">', '<html lang="en">').replace("/src/main.tsx", "/src/demo/main.ts") },
    generateBundle() {
      if (!existsSync(RECORDING)) this.error(`no recording at ${RECORDING}: run node scripts/demo-record.mjs first`)
      this.emitFile({ type: "asset", fileName: "demo-fixtures.json", source: readFileSync(RECORDING, "utf8") })
    },
    // GitHub Pages answers an unknown path with the site's one 404.html, at its root (the folder
    // above the demo's): the demo's page there, so a link into the demo opens it and the router takes
    // over. Any other unknown path goes to the site's home.
    writeBundle(options) {
      const dir = options.dir ?? OUT
      const site = BASE.replace(/[^/]+\/$/, "")
      const guard = `<script>if (!location.pathname.startsWith(${JSON.stringify(BASE)})) location.replace(${JSON.stringify(site)})</script>`
      const page = readFileSync(path.join(dir, "index.html"), "utf8").replace("<head>", `<head>${guard}`)
      writeFileSync(path.join(dir, "..", "404.html"), page)
    },
  }
}

// The app's plugins without its server parts (dev API, build id, migrations).
const keep = new Set(["vite:react-babel", "vite:react-refresh", "vite:react-virtual-preamble", "client-i18n"])
const plugins = (base.plugins ?? []).flat().filter((p): p is Plugin => !!p && typeof p === "object" && "name" in p && (keep.has(p.name) || p.name.startsWith("vite:react")))

export default defineConfig({
  ...base,
  base: BASE,
  plugins: [...plugins, demoPage()],
  define: { "import.meta.env.VITE_DEMO": JSON.stringify("1") },
  build: {
    ...base.build,
    outDir: OUT,
    emptyOutDir: true,
    // Published: no source maps (they carry every library's sources, their authors' addresses included).
    sourcemap: false,
    rolldownOptions: { input: { index: path.resolve(__dirname, "index.html") } },
  },
})
