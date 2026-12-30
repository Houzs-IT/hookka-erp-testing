import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'

// ───────────────────────────────────────────────────────────────────────────
// stripCrossorigin — remove the `crossorigin` attribute Vite stamps onto every
// emitted <script type=module> + <link rel=stylesheet/modulepreload> in
// index.html.
//
// Why: our assets are SAME-ORIGIN (erp.hookka.com page loads
// erp.hookka.com/assets/*), so crossorigin is unnecessary. But it forces the
// browser into CORS mode for those requests, and during the 2026-05-27
// custom-domain cutover there was a window where /assets/* lacked an
// Access-Control-Allow-Origin header. Browsers that loaded the page in that
// window cached an OPAQUE (CORS-failed) copy of the CSS/JS. Even after the
// ACAO:* header was restored, those browsers keep serving the stale opaque
// cache for the crossorigin request → the stylesheet loads (200) but the
// browser refuses to apply it → fully-unstyled page (BUG-2026-05-28-004).
//
// Removing crossorigin makes the browser fetch same-origin assets in plain
// no-cors mode, which can never enter the opaque-cache failure state. Costs
// nothing (subresource integrity isn't used here).
// ───────────────────────────────────────────────────────────────────────────
function stripCrossorigin(): Plugin {
  return {
    name: 'strip-crossorigin',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(/\s+crossorigin(?:=["'][^"']*["'])?/g, '')
    },
  }
}

// ───────────────────────────────────────────────────────────────────────────
// vendorChunkOf — manual vendor chunk splitting so the main bundle doesn't
// ship heavy libs (recharts, jspdf, xlsx, pdfjs-dist) that are only needed on
// specific pages. Everything else stays in the main chunk.
//
// This is the SAME function that used to sit inline as
// `rollupOptions.output.manualChunks`, moved out verbatim so it can be passed
// as a `codeSplitting` group's `name()`. See the codeSplitting block below for
// why the API had to change.
// ───────────────────────────────────────────────────────────────────────────
// Lists what some screens load, for the service worker (public/sw.js) to cache
// after a deploy. `lazy` also lists what those screens import on demand.
function assetList({ fileName, screens, lazy, assets }: { fileName: string; screens: RegExp; lazy: boolean; assets?: RegExp }): Plugin {
  return {
    name: fileName,
    enforce: 'post',
    generateBundle(_options, bundle) {
      const files = new Set<string>()
      const add = (file: string) => {
        const chunk = bundle[file]
        if (!chunk || chunk.type !== 'chunk' || files.has(file)) return
        files.add(file)
        chunk.imports.forEach(add)
      }
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !screens.test(chunk.facadeModuleId ?? '')) continue
        add(chunk.fileName)
        if (lazy) chunk.dynamicImports.forEach(add)
      }
      // Files fetched by URL (the worker's language words) are assets, not chunks.
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && assets?.test(item.fileName)) files.add(item.fileName)
      }
      this.emitFile({ type: 'asset', fileName, source: JSON.stringify([...files].map((f) => `/${f}`)) })
    },
  }
}

// The worker phone's Home and Scan screens; `lazy` brings jsQR and ZXing,
// which the Scan screen loads when the camera opens.
const workerAssets = () => assetList({
  fileName: 'worker-assets.json',
  screens: /[\\/]src[\\/](layouts[\\/]WorkerLayout|pages[\\/]worker[\\/](index|scan))\.tsx$/,
  lazy: true,
  assets: /^assets\/worker-lang-.*\.json$/,
})
// The office phone's shell and Home. Not its on-demand screens: that is the whole app.
const mobileAssets = () => assetList({
  fileName: 'm-assets.json',
  screens: /[\\/]src[\\/]pages[\\/]m[\\/](MobileLayout|screens[\\/]dashboard[\\/]HomeDashboard)\.tsx$/,
  lazy: false,
})

function vendorChunkOf(id: string): string | undefined {
  if (!id.includes('node_modules')) return
  // Split react-vendor into 3 parallel chunks (owner 2026-06-29: the
  // single 87 KB react-vendor took 38 s on a flaky factory wifi
  // because all of React had to arrive before paint).
  //   • react-core   = react + scheduler (small, ~10 KB)
  //   • react-dom    = the bulk of the runtime (~75 KB)
  //   • react-router = routing only (~10 KB)
  // On HTTP/2 all 3 stream in parallel; if one stalls the other 2
  // can still finish, and React can boot the moment react-core +
  // react-dom both arrive — router can land slightly after.
  if (
    id.includes('node_modules/react/') ||
    id.includes('node_modules/scheduler/')
  ) {
    return 'react-core'
  }
  if (id.includes('node_modules/react-dom/')) {
    return 'react-dom'
  }
  if (
    id.includes('node_modules/react-router-dom/') ||
    id.includes('node_modules/react-router/')
  ) {
    return 'react-router'
  }
  // Its own chunk: the worker Scan screen loads it only without a native detector.
  if (id.includes('node_modules/jsqr/')) {
    return 'jsqr'
  }
  if (id.includes('node_modules/recharts/') || id.includes('node_modules/d3-')) {
    return 'charts'
  }
  if (
    id.includes('node_modules/jspdf/') ||
    id.includes('node_modules/jspdf-autotable/') ||
    id.includes('node_modules/html2canvas/') ||
    id.includes('node_modules/pdfjs-dist/')
  ) {
    return 'pdf'
  }
  if (id.includes('node_modules/xlsx/')) {
    return 'xlsx'
  }
  if (id.includes('node_modules/@tanstack/react-table/') || id.includes('node_modules/@tanstack/table-core/')) {
    return 'tanstack'
  }
  if (id.includes('node_modules/date-fns/')) {
    return 'date-fns'
  }
  // Lucide ships each icon as its own ESM module.  Vite's default
  // chunker makes ONE chunk PER icon — 45+ tiny HTTP requests on
  // every page load.  Merge them all into a single `icons` chunk.
  if (id.includes('node_modules/lucide-react/')) {
    return 'icons'
  }
}

// ───────────────────────────────────────────────────────────────────────────
// startupGroup — what the start-up file shares with the pages, in files of
// their own.
//
// Rolldown leaves those modules INSIDE the entry. The entry names every page
// file, so one changed page renamed the entry and, with it, the ~230 files
// that import the entry: every release made every phone download 2 MB again
// (BUG-2026-12-26-202245). With nothing importing the entry, a release renames
// what changed. `check-bundle-size.mjs --edges-only` keeps it that way.
//
// In this order, because a group takes its modules' dependencies with it:
//   app-data      the saved copies; nearly every page imports it
//   app-core      any other start-up code that a page imports
//   worker-shell  the worker app's frame and words, the part edited most
//   app-shell     the office frame, which no page needs (except the menu list)
// What loads other files on demand stays in the entry: it holds their names.
// ───────────────────────────────────────────────────────────────────────────
const STARTUP_GROUPS = ['app-data', 'app-core', 'worker-shell', 'app-shell']
type ModuleGraph = {
  getModuleInfo(id: string): { importers: string[]; importedIds: string[]; dynamicallyImportedIds: string[] } | null
}
function startupGroups(graph: ModuleGraph, main: string): Map<string, string> {
  const start = new Set<string>()
  const visit = (id: string) => {
    if (start.has(id)) return
    start.add(id)
    graph.getModuleInfo(id)?.importedIds.forEach(visit)
  }
  visit(main)
  // The modules that load files on demand, and whatever imports those.
  const entry = new Set<string>()
  const keep = (id: string) => {
    if (entry.has(id) || !start.has(id)) return
    entry.add(id)
    graph.getModuleInfo(id)?.importers.forEach(keep)
  }
  for (const id of start) if (graph.getModuleInfo(id)?.dynamicallyImportedIds.length) keep(id)
  keep(main)

  const groups = new Map<string, string>()
  for (const id of start) {
    const file = id.replace(/\\/g, '/')
    if (entry.has(id) || id.startsWith('\0') || !/\.[cm]?[jt]sx?$/.test(file)) continue
    const usedByPage = graph.getModuleInfo(id)?.importers.some((i) => !start.has(i))
    if (/\/src\/lib\/(cached-fetch|old-phones)\.ts$/.test(file)) groups.set(id, 'app-data')
    else if (/\/(layouts\/WorkerLayout|components\/pwa-install-prompt|lib\/worker-i18n)\.tsx?$/.test(file)) groups.set(id, 'worker-shell')
    else if (usedByPage && !file.endsWith('/components/layout/sidebar.tsx')) groups.set(id, 'app-core')
    else groups.set(id, 'app-shell')
  }
  return groups
}
const startupOf = new WeakMap<object, Map<string, string>>()
function startupGroup(name: string, id: string, graph: ModuleGraph): string | null {
  let groups = startupOf.get(graph)
  if (!groups) startupOf.set(graph, (groups = startupGroups(graph, path.resolve(__dirname, 'src/main.tsx').replace(/\\/g, '/'))))
  return groups.get(id) === name ? name : null
}

// Plain HTTP dev server. Live-camera scanning (getUserMedia) is gated by
// the browser to HTTPS or localhost — on LAN phones it fails silently.
// Workers use the Upload photos path instead (multiple select + batch
// queue), which works fine over HTTP.
export default defineConfig({
  // No build id or date in the code: it would give nearly every file a new
  // name at every release (startupGroup above).
  plugins: [react(), tailwindcss(), stripCrossorigin(), workerAssets(), mobileAssets()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Pinned, not left to the default: public/_headers hard-codes the
    // `/assets/*` rule (immutable, 1y) and functions/assets/[[path]].ts only
    // intercepts that prefix. If Vite's default ever moved, both would silently
    // stop applying to the real build output — cache policy and the missing-
    // asset 404 would just quietly not happen. Houzs-ERP #1449, same reasoning.
    assetsDir: "assets",
    // ─────────────────────────────────────────────────────────────────
    // Module-preload filter (perf, 2026-05-12 — Wei Siang report).
    //
    // Rolldown's default `modulePreload` emits a
    // `<link rel="modulepreload" href="…">` tag in index.html for every
    // chunk reachable from the entry, including heavy chunks that we
    // ONLY load behind `await import()` at click time (pdf-lib /
    // pdfjs-dist / jspdf for invoice/DO/quotation generation, xlsx for
    // Excel import-export). Without filtering, the browser eagerly
    // downloads ~1.5 MB of JS on every cold visit — even on Dashboard,
    // where neither library is touched — pushing first-byte-to-interactive
    // up by ~700ms on a typical broadband connection.
    //
    // The `resolveDependencies` hook below removes any chunk filename
    // matching /pdf-|xlsx-/ from the preload list. The chunks still
    // exist on disk and are loaded by the dynamic-import call sites the
    // moment a user clicks Export-Excel / Generate-PDF / Scan-PO; we
    // just don't pay for them on every page transition any more.
    //
    // Caveat: dynamic chunks are no longer warm in the HTTP cache until
    // their first use, so the first Generate-Invoice-PDF click after a
    // deploy pays a ~300ms download. That's an acceptable trade — the
    // savings on every other page transition far outweigh it.
    // ─────────────────────────────────────────────────────────────────
    modulePreload: {
      resolveDependencies(_filename, deps) {
        return deps.filter((d) => !/(^|\/)(pdf|xlsx)-[A-Za-z0-9_-]+\.js$/.test(d));
      },
    },
    rollupOptions: {
      output: {
        // ─────────────────────────────────────────────────────────────
        // Chunk grouping — `codeSplitting.groups`, NOT `manualChunks`.
        //
        // Group 1 gives Vite's dynamic-import helper `__vitePreload` its own
        // ~1 KB chunk. It is a VIRTUAL module (a NUL-prefixed `vite/preload-helper.js`,
        // vite/src/node/plugins/importAnalysisBuild.ts) with no node_modules
        // path, so `vendorChunkOf` never named it and rolldown's automatic
        // chunker decided where it lived. Where it decided: INSIDE the `pdf`
        // chunk. Every chunk containing an `await import(...)` needs the
        // helper, so each one took a HARD STATIC edge on 1,036 KB of jspdf +
        // pdfjs-dist + html2canvas to reach a ~1 KB function:
        //
        //   employees-D5mT946N build:  import{c as r}from"./pdf-D5mT946N.js"
        //
        // Measured on the 2026-08-13 build: 53 chunks carried that edge —
        // employees, accounting, customers, delivery, inventory, products,
        // dashboard-b, react-router, … none of which touch a PDF library.
        // /employees alone pulled a 1,997 KB static graph on mount, more than
        // half of it PDF vendor code it never calls. Afterwards: 18 importers,
        // all of them real PDF consumers.
        //
        // `modulePreload.resolveDependencies` above does NOT fix this. It
        // strips <link rel=modulepreload> HINTS; this is an `import` EDGE, and
        // the browser must still fetch + evaluate the chunk before the page
        // module can run. The edge itself is correct — the helper genuinely is
        // shared code — so the fix is to make it point at 1 KB, not 1 MB.
        //
        // Why the API changed with it: rolldown maps `manualChunks` onto a
        // single `codeSplitting` group whose `name()` is the old callback, and
        // in that shim a name returned for the preload helper is SILENTLY
        // IGNORED — verified on this tree, `return 'vite-preload'` from
        // manualChunks left the helper in the pdf chunk and emitted no
        // vite-preload chunk at all. A group with an explicit `test` captures
        // it. `manualChunks` and `codeSplitting` are mutually exclusive (set
        // both and manualChunks is dropped with a warning), so group 2 carries
        // the previous chunker verbatim as its `name()` — every other chunk
        // stem is unchanged, which `scripts/check-bundle-size.mjs` verifies.
        // ─────────────────────────────────────────────────────────────
        codeSplitting: {
          groups: [
            {
              name: 'vite-preload',
              test: /preload-helper/,
              priority: 100,
              minSize: 0,
            },
            {
              // service-case-sla imports case-pipeline. Group dependencies are pulled in recursively, so without this
              // group (higher priority, so it claims the module first) case-pipeline was swallowed by the group below
              // and its existing `case-pipeline` chunk stem disappeared. This keeps that chunk exactly as it was.
              name: 'case-pipeline',
              test: /[\\/]lib[\\/]case-pipeline\.ts$/,
              priority: 101,
              minSize: 0,
            },
            {
              // Service-case SLA rule (isStageOverdue / overdueLabel / TARGET_STAGES). Desktop Service Cases and the
              // mobile case screens both import it. With no group of its own rolldown folds it into whichever shared
              // chunk has the same two importers, which is the ~0.5 KB `export-csv` chunk, and the bundle gate flags
              // that tiny stem for +67%. A named chunk keeps it a separate, new stem and leaves `export-csv` as it
              // was. The rule itself still lives in ONE file (src/lib/service-case-sla.ts); nothing is duplicated.
              name: 'service-case-sla',
              test: /[\\/]lib[\\/]service-case-sla\.ts$/,
              priority: 100,
              minSize: 0,
            },
            // A group takes its modules' dependencies with it, so `charts` swallowed React and clsx, and every screen
            // (worker phone too) then loaded all of recharts to reach them. These two claim them first.
            { name: 'react-core', test: /node_modules[\\/](react|scheduler|clsx)[\\/]/, priority: 13, minSize: 0 },
            { name: 'react-dom', test: /node_modules[\\/]react-dom[\\/]/, priority: 12, minSize: 0 },
            {
              // The former `manualChunks` callback, unchanged. rolldown wants
              // `string | null`; the callback returns `undefined` for "no
              // opinion, use automatic chunking".
              name: (id: string) => vendorChunkOf(id) ?? null,
              debugName: 'vendor',
              priority: 11,
              minSize: 0,
            },
            // Below the libraries, or they would be pulled in as dependencies.
            ...STARTUP_GROUPS.map((group, i) => ({
              name: (id: string, graph: ModuleGraph) => startupGroup(group, id, graph),
              debugName: group,
              priority: STARTUP_GROUPS.length - i,
              minSize: 0,
            })),
          ],
        },
      },
    },
  },
  server: {
    port: 3000,
    // Bind to 0.0.0.0 so other devices on the same Wi-Fi (phones,
    // tablets) can reach the dev server at http://<PC-IP>:3000 —
    // needed for the /worker shop-floor portal on personal phones.
    host: true,
    // `/api` proxies to PRODUCTION (owner 2026-08-27: 「我要当场改，当场看到
    // result，确定没问题才 push」) — layout iteration happens on localhost with
    // HMR against the REAL figures, and only the approved result is pushed.
    // History: an earlier proxy pointed at http://localhost:3001, a standalone
    // Node API removed when the API moved to Cloudflare Pages Functions; it sat
    // dead for months because a proxy to a dead port fails exactly like no
    // proxy. `npm run dev:worker` (wrangler in front of Vite) still exists but
    // has no DB credentials locally (.dev.vars is empty), so its data is blank
    // — useless for reviewing a report layout.
    //
    // Cookie munging: prod sets its session cookie Secure + for its own
    // domain; over http://localhost that cookie would be dropped, so the
    // proxy rewrites Domain and strips Secure/SameSite on the way through.
    // ⚠ This is the LIVE database — the local preview reads real books, and a
    // write pressed here is a real write, exactly as on erp.hookka.com.
    proxy: {
      '/api': {
        target: 'https://erp.hookka.com',
        changeOrigin: true,
        cookieDomainRewrite: 'localhost',
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            const sc = proxyRes.headers['set-cookie']
            if (sc) {
              proxyRes.headers['set-cookie'] = sc.map((c) =>
                c
                  .replace(/;\s*Secure/gi, '')
                  .replace(/;\s*SameSite=\w+/gi, '; SameSite=Lax'),
              )
            }
          })
        },
      },
    },
  },
})
