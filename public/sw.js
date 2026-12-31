/* ============================================================
 * Hookka Worker Portal — minimal PWA service worker (Phase 1)
 *
 * Goal: installability + a tiny offline app-shell fallback. It is
 * deliberately CONSERVATIVE — a service worker that serves stale JS
 * can hard-brick the app, so the rules are:
 *
 *   1. NEVER cache /api/* — always go to the network (live data + auth).
 *   2. Navigations (HTML) = NETWORK-FIRST. We only fall back to a cached
 *      shell when the network is unreachable, so a fresh deploy is picked
 *      up immediately and users never get stranded on an old index.html.
 *   3. Hashed build assets (/assets/*) = cache-first, in a cache of their
 *      own that OUTLIVES a deploy: a name is a fingerprint of the content,
 *      so a file can never be stale under its name, and a release costs a
 *      phone only the files it changed (BUG-2026-12-26-202245). Vite's own
 *      vite:preloadError handler (src/main.tsx) hard-reloads on a chunk
 *      that is gone.
 *   4. skipWaiting + clients.claim → a new SW takes over fast; bumping
 *      CACHE on each deploy drops every previous shell, so we never serve
 *      an old page across versions.
 *
 * Registered from src/main.tsx in PRODUCTION builds only.
 * ============================================================ */

// Cache name is keyed to the start-up file's name (the ?v= on the registration
// URL, see main.tsx), which changes when any screen changed. Such a deploy → a
// distinct cache → activate drops every prior build's shell, so a stale
// index.html that points at chunk hashes a newer deploy already purged can
// never linger and white-screen an installed PWA (2026-06-27). Falls back to a
// fixed name if the query is somehow absent.
const BUILD_VERSION = (() => {
  try {
    return new URL(self.location.href).searchParams.get('v') || 'v3';
  } catch {
    return 'v3';
  }
})();
const CACHE = `hookka-shell-${BUILD_VERSION}`;

// The /assets/ files. The whole app is about 520 of them; past the limit the
// oldest that the current build does not name go (pruneAssets).
const ASSETS = 'hookka-assets';
const ASSETS_MAX = 700;

// The in-app PDF preview (src/lib/pdf-preview.ts) puts the PDF it is showing
// here under /pdf-preview/<document name>.pdf, so the browser's own Save names
// the file after the document instead of a blob GUID (review D1). Kept across
// deploys (activate skips it); the page keeps only the latest preview in it.
const PDF_PREVIEW_CACHE = 'hookka-pdf-preview';
const PDF_PREVIEW_PREFIX = '/pdf-preview/';

// The minimal app shell to pre-cache so a cold offline open still paints.
// Keep this tiny: just the entry HTML + the manifest + icons. Hashed JS/CSS
// are cached on-demand (runtime), not pre-cached, because their names change
// every build.
const SHELL = ['/worker', '/manifest.webmanifest', '/pwa-icon-192.png'];

// Background pre-cache of all hashed build assets referenced by the
// current /dashboard HTML. Solves the owner-reported case (2026-06-29)
// where react-vendor.js took 38s to download on a flaky factory wifi,
// stranding the user on a blank page until React arrived. With this:
//
//   1. First install (any visit) → fetch /dashboard, parse out every
//      /assets/* link, cache them all in background. Next visit (or
//      navigation to a new route) hits SW cache → 0 ms.
//   2. New deploy → new index hash → SW updates → install re-runs →
//      new chunk URLs precached IN BACKGROUND while the user keeps
//      using the OLD cached version. By the time they reload, the new
//      chunks are already local. No "38s react-vendor" wait.
//
// Safety: per-asset 8s timeout, total cap of 250 assets (the HTML names about
// 50, worker-assets.json about 40, m-assets.json 141), allSettled so
// one 404 (e.g. removed chunk between deploys) doesn't fail install.
// Skipped if /dashboard fetch itself fails (offline at install time —
// rare, but we don't want to block the SW activation on it).
async function precacheBuildAssets(mobile) {
  const urls = new Set();
  try {
    const cache = await caches.open(ASSETS);
    // Respect "Data Saver" mode (Android Chrome / Brave / Edge surface this).
    // Pre-cache would silently burn extra MB on a worker's 4G hotspot data
    // plan; if they explicitly opted into saver mode, skip the background
    // pull and fall back to on-demand caching as the user navigates.
    const conn =
      typeof navigator !== 'undefined' && navigator.connection
        ? navigator.connection
        : null;
    if (conn && conn.saveData === true) return;
    const indexResp = await fetch('/dashboard', { credentials: 'omit' });
    if (!indexResp.ok) return;
    const html = await indexResp.text();
    // Match every /assets/<hash>.(js|css) referenced by <script> / <link> tags.
    // Dedupe with a Set (preload + script tag often point at the same URL).
    const re = /\/assets\/[A-Za-z0-9_.-]+\.(?:js|css)/g;
    let m;
    while ((m = re.exec(html)) !== null) urls.add(m[0]);
    // The worker phone's screens are lazy chunks that no HTML names; the build
    // lists them (vite.config.ts), so they are on the phone before first use.
    // The office phone's list only when the app asking is on /m: it is several
    // times the worker's, and a desktop or worker phone never opens it.
    const lists = mobile ? ['/worker-assets.json', '/m-assets.json'] : ['/worker-assets.json'];
    for (const name of lists) {
      const names = await fetch(name, { credentials: 'omit' })
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => []);
      for (const u of names) {
        if (typeof u === 'string' && u.startsWith('/assets/')) urls.add(u);
      }
    }
    const here = new Set((await cache.keys()).map((r) => new URL(r.url).pathname));
    const list = [...urls].filter((u) => !here.has(u)).slice(0, 250);
    // Four at a time. This used to fire them all at once, which is what made
    // every deploy look like an outage: install → skipWaiting → the new SW
    // claims the booting page → the page's own entry chunks queue behind 60
    // parallel downloads and arrive MINUTES late. No error, no failed request,
    // just a splash that hangs until the precache drains and then works. The
    // point of this precache is to be invisible; dozens of parallel fetches on
    // factory wifi are the opposite of invisible.
    const PARALLEL = 4;
    const queue = [...list];
    const worker = async () => {
      for (let url = queue.shift(); url; url = queue.shift()) {
        await Promise.race([
          cache.add(url),
          // Per-asset 8s timeout — a single slow chunk can't hold up the rest.
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('precache-timeout')), 8000),
          ),
        ]).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } catch {
    // /dashboard unreachable at install (offline / DNS hiccup) — skip
    // precache and let the on-demand cache-first rule below populate it
    // when the user actually navigates. Better to install the SW with
    // an empty asset cache than to wedge the whole install loop.
  } finally {
    await pruneAssets(urls).catch(() => {});
  }
}

// A page. For about a minute after a release the host answers some requests with its
// own 404 page; ours never do (an unknown address gets the app), so ask again.
async function openPage(req) {
  for (const wait of [400, 1500]) {
    const res = await fetch(req);
    if (res.status !== 404) return res;
    await new Promise((go) => setTimeout(go, wait));
  }
  return fetch(req);
}

// A script or stylesheet, not the host's "not found" page.
function isBuildFile(res) {
  return res.ok && !/text\/html/i.test(res.headers.get('content-type') || '');
}

// In the minute of a release the host can answer "not found" for a file that is there.
// The browser remembers that for hours, and Cloudflare for some minutes for everybody
// near (29 Dec 2026, the start-up file). Under a name nobody asked for yet the file
// comes, so ask again that way.
async function getBuildFile(req) {
  let res = await fetch(req);
  if (!isBuildFile(res)) res = await fetch(req.url, { cache: 'reload' });
  for (const wait of [0, 700, 2000]) {
    if (isBuildFile(res)) break;
    if (wait) await new Promise((go) => setTimeout(go, wait));
    const other = await fetch(`${req.url}?again=${Date.now()}`, { cache: 'no-store' });
    // Without the address it was asked under: the file must not know itself by that one.
    res = isBuildFile(other) ? new Response(other.body, { status: 200, headers: other.headers }) : other;
  }
  return res;
}

async function pruneAssets(current) {
  const cache = await caches.open(ASSETS);
  const files = await cache.keys(); // oldest first
  let extra = files.length - ASSETS_MAX;
  for (const file of files) {
    if (extra <= 0) return;
    if (current.has(new URL(file.url).pathname)) continue;
    await cache.delete(file);
    extra--;
  }
}

self.addEventListener('install', (event) => {
  // Pre-cache the shell, but don't fail the whole install if one URL 404s.
  // Then kick off the build-asset precache (background; we don't await it
  // for install to complete — skipWaiting fires immediately, asset
  // download continues after the SW takes over).
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (cache) => {
        await Promise.allSettled(SHELL.map((url) => cache.add(url)));
        // The heavy precache does NOT start here. Install runs while a page is
        // booting, and skipWaiting hands that page to this SW immediately — so
        // anything started here competes with the very chunks the app needs to
        // render. The client asks for it once it has actually painted
        // (main.tsx → postMessage 'PRECACHE_ASSETS').
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  // Drop every shell that isn't the current version → no cross-deploy staleness.
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE && k !== ASSETS && k !== PDF_PREVIEW_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Only handle GET; never touch POST/PUT/etc (mutations must hit the network).
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept cross-origin requests (fonts, CDNs) — let the browser do it.
  if (url.origin !== self.location.origin) return;

  // RULE 1: never cache the API — always live network, no fallback.
  if (url.pathname.startsWith('/api/')) return;

  // The PDF preview path is answered from its own cache only — never the
  // network (it does not exist there). Checked BEFORE the navigate rule: an
  // iframe or tab loading it is a navigation.
  if (url.pathname.startsWith(PDF_PREVIEW_PREFIX)) {
    event.respondWith(
      caches
        .open(PDF_PREVIEW_CACHE)
        .then((c) => c.match(url.origin + url.pathname))
        .then(
          (hit) =>
            hit ||
            new Response('This preview has expired. Open the document again.', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            }),
        )
        .catch(() => new Response('', { status: 504 })),
    );
    return;
  }

  // RULE 2: navigations (page loads) = network-first with shell fallback.
  if (req.mode === 'navigate') {
    event.respondWith(
      openPage(req)
        .then((res) => {
          // Cache a copy of successful navigations so offline reopen works.
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => {
          // The network fetch failed (offline / weak wifi). NEVER resolve
          // respondWith to undefined — that throws "Failed to convert value
          // to 'Response'" and the navigation HARD-FAILS into a dead white
          // screen, the exact weak-wifi symptom we're trying to kill (was a
          // real bug: caches.match('/worker') is undefined when the shell
          // isn't cached yet). Fall back cached-page → cached-shell → a tiny
          // self-reloading placeholder so the page recovers the moment the
          // network returns instead of stranding the user.
          return (
            (await caches.match(req)) ||
            (await caches.match('/worker')) ||
            (await caches.match('/dashboard')) ||
            new Response(
              '<!doctype html><meta charset="utf-8">' +
                '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                '<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;' +
                'height:100vh;margin:0;color:#6B5C32;background:#FAF9F7">' +
                '<div style="text-align:center"><p>Reconnecting…</p>' +
                '<script>setTimeout(function(){location.reload()},2000)</script></div></body>',
              { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
            )
          );
        }),
    );
    return;
  }

  // RULE 3: hashed build assets = cache-first (immutable, fingerprinted).
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          getBuildFile(req)
            .then((res) => {
              if (isBuildFile(res)) {
                const copy = res.clone();
                caches.open(ASSETS).then((c) => c.put(req, copy));
              }
              return res;
            }),
      ),
    );
    return;
  }

  // The ~10 MB CJK font for PDFs (/fonts/*, review H1-1): leave it to the
  // browser's HTTP cache (_headers gives it a year). Stale-while-revalidate
  // below would re-download all of it on every PDF and copy it into every
  // build's cache.
  if (url.pathname.startsWith('/fonts/')) return;

  // Printable forms (/forms/*, e.g. the customer consent form): always from the
  // network, so a replaced form is never served stale from this cache.
  if (url.pathname.startsWith('/forms/')) return;

  // Asked for past every cache (/?v=…, which release is live now): no copy is kept either.
  if (req.cache === 'no-store') return;

  // Everything else (icons, manifest, favicon): stale-while-revalidate.
  event.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        // Both cache miss + network fail must still yield a Response (never
        // undefined → "Failed to convert value to 'Response'").
        .catch(() => hit || new Response('', { status: 504 }));
      return hit || network;
    }),
  );
});

// Allow the page to tell a waiting SW to activate immediately.
let precacheStarted = false;

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  // Sent by the app once it has rendered and been alive a few seconds. Only
  // then is there spare bandwidth to warm the cache for the NEXT visit.
  if (event.data === 'PRECACHE_ASSETS' && !precacheStarted) {
    precacheStarted = true;
    const mobile = /^\/m(\/|$)/.test(event.source ? new URL(event.source.url).pathname : '');
    event.waitUntil(precacheBuildAssets(mobile));
  }
});

// ============================================================
// Web Push (additive) — Worker Portal notifications.
//
// The backend (src/api/lib/web-push.ts) sends an aes128gcm-encrypted JSON
// payload: { title, body, url?, icon?, badge?, tag? }. We show a system
// notification on `push`, and on `notificationclick` focus an already-open
// worker tab (or open a new one) at the payload's url. Nothing here touches the
// caching rules above.
// ============================================================
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // Non-JSON payload — fall back to plain text in the body.
    try {
      data = { body: event.data ? event.data.text() : '' };
    } catch {
      data = {};
    }
  }
  const title = data.title || 'Hookka';
  const options = {
    body: data.body || '',
    // Icons reuse the PWA install icons (already in public/). badge is the
    // monochrome status-bar glyph; both 404-safe — the OS just omits a missing one.
    icon: data.icon || '/pwa-icon-192.png',
    badge: data.badge || '/pwa-icon-192.png',
    // Coalesce repeat reminders so a worker isn't buried under duplicates.
    tag: data.tag || undefined,
    data: { url: data.url || '/worker' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/worker';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        // Focus an already-open worker-portal tab if there is one; otherwise
        // open a fresh window at the target URL.
        for (const client of clientList) {
          try {
            const url = new URL(client.url);
            if (url.pathname.startsWith('/worker') && 'focus' in client) {
              return client.focus();
            }
          } catch {
            /* ignore unparseable client URLs */
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow(target);
        return undefined;
      }),
  );
});
