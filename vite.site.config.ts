// The public site (docs/work/public-site.md): static pages written by site/build.tsx into
// site/.gen, built into dist-pages beside the demo (dist-pages/demo, vite.demo.config.ts).
import { readdirSync, statSync } from "node:fs"
import path from "node:path"
import { defineConfig } from "vite"

const __dirname = import.meta.dirname
const GEN = path.resolve(__dirname, "site/.gen")

/** Every page site/build.tsx wrote. */
function pages(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name)
    if (name === "public") return []
    if (statSync(p).isDirectory()) return pages(p)
    return name === "index.html" ? [p] : []
  })
}

export default defineConfig({
  root: GEN,
  base: process.env.SITE_BASE ?? "/inkledger/",
  publicDir: path.join(GEN, "public"),
  // The app's PostCSS (Tailwind and its hsl fades), found from the repository's root, not site/.gen.
  css: { postcss: __dirname },
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  build: {
    outDir: path.resolve(__dirname, "dist-pages"),
    // The recording and the demo live there too (the demo empties only its own folder).
    emptyOutDir: false,
    rolldownOptions: { input: Object.fromEntries(pages(GEN).map((p) => [path.relative(GEN, p) || "index", p])) },
  },
})
