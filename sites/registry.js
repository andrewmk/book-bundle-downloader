// The site registry: what a "store" is, and how the rest of the extension finds
// the one that owns the current page.
//
// ─── The adapter contract ────────────────────────────────────────────────────
//
// A store is one file in sites/ that calls BBD.defineSite({...}). Everything a
// store does differently lives in that object; everything else — the queue, the
// progress UI, cancellation, persistence — is shared and must not grow a store
// name. An adapter is data plus two functions:
//
//   id, name        'humble' / 'Humble Bundle' — id is stored with a run, name
//                   is what the side panel shows as the detected store.
//   hosts           hostnames this store owns; the active tab's host (or any
//                   subdomain of it) is what auto-detects the store.
//   scanHint        one line shown under the Scan button on this store's pages.
//   advice          optional extra line for things the user must do on this
//                   store (keep the tab open, allow multiple downloads…).
//   mode            'url'      — begin() hands the file's address back, and the
//                                extension downloads it.
//                   'download' — the store's own page starts a browser download;
//                                the engine adopts it and renames it. Declared up
//                                front because it decides whether the engine
//                                watches for new downloads at all: a store that
//                                does not need adoption must never claim one.
//                                A store that mixes both declares 'download'.
//   scan(doc)       → [{ uid, title, format, size }] for every file offered on
//                   the page. No elements in the result — it is posted to the
//                   service worker, so it must stay structured-cloneable.
//   begin(uid)      → Promise<{ ok: true, url } | { ok: true } | { ok: false,
//                   error }> and must not resolve until the store has acted:
//                     • { url }    — the adapter obtained the file's address
//                                    (Humble: press, then take the signed URL out
//                                    of the window.open the page calls; DigiPhile:
//                                    press, then stop the link the page presses and
//                                    keep its href); the engine downloads it.
//                                    Absolute — resolve anything
//                                    shorter against the page before returning.
//                     • { ok:true} — the adapter clicked, and the *page* starts
//                                    the browser download itself (Fanatical);
//                                    the engine adopts and renames it.
//                     • { ok:false, error } — surfaced in the console; the item
//                                    is counted as failed and the queue moves on.
//
// Invariants the engine relies on:
//   • `uid` must be re-derivable from the DOM at any time (it is sent back to
//     begin() after a re-scan, and after a service-worker restart), so it is
//     built from page content, never from a counter. scan() tags the control it
//     found with `data-bbd-uid`, which is how begin() gets hold of it again —
//     see BBD.controlFor.
//   • scan() must be safe to call at any moment, including mid re-render.
//
// Adding a store: one adapter file, one defineSite call, its hosts in the
// manifest's host_permissions and content_scripts matches, and the new file
// loaded wherever the registry is read — the content-script list, the worker's
// importScripts and the panel's script tags — because a store nobody registered
// is a store the page detects and the panel does not. Plus a MAIN-world hook
// only if, like Humble and DigiPhile, the file's URL is invented by page JS at
// click time.
// ─────────────────────────────────────────────────────────────────────────────
(function () {
  const BBD = (globalThis.BBD = globalThis.BBD || {});

  const REQUIRED_FIELDS = ['id', 'name', 'hosts', 'scanHint', 'mode', 'scan', 'begin'];
  const REQUIRED_FUNCTIONS = ['scan', 'begin'];
  const MODES = ['url', 'download'];

  const sites = [];

  function defineSite(definition) {
    const missing = REQUIRED_FIELDS.filter((field) => definition[field] === undefined);
    if (missing.length) {
      throw new Error(`site definition is missing ${missing.join(', ')}`);
    }
    for (const field of REQUIRED_FUNCTIONS) {
      if (typeof definition[field] !== 'function') {
        throw new Error(`site ${definition.id}: ${field} must be a function`);
      }
    }
    if (!MODES.includes(definition.mode)) {
      throw new Error(`site ${definition.id}: mode must be one of ${MODES.join(' / ')}`);
    }
    if (sites.some((site) => site.id === definition.id)) {
      throw new Error(`site ${definition.id} is defined twice`);
    }
    sites.push(definition);
    return definition;
  }

  function list() {
    return sites.slice();
  }

  function siteForId(id) {
    return sites.find((site) => site.id === id) || null;
  }

  function ownsHost(site, hostname) {
    return site.hosts.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`)
    );
  }

  // Auto-detection: the store that owns this page's host, or null when the page
  // is somewhere we have nothing to do with.
  function detect(url) {
    let hostname;
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
    return sites.find((site) => ownsHost(site, hostname)) || null;
  }

  // True when `url` belongs to the same store the current run is scanning —
  // the guard against clicking on in a tab the user has since navigated away.
  function isSameStore(siteId, url) {
    const site = siteForId(siteId);
    const detected = detect(url);
    return !!site && !!detected && site.id === detected.id;
  }

  // 'humblebundle.com · fanatical.com' — the "where do I go?" line.
  function supportedHosts() {
    return sites.map((site) => site.hosts[0]).join(' · ');
  }

  // ─── helpers for adapters (content-script side only) ───────────────────────
  // The attribute scan() puts on each download control it hands back, so that a
  // later begin(uid) can find the same control without rebuilding the scan.
  const UID_ATTRIBUTE = 'bbd-uid';

  function markControl(element, uid) {
    element.setAttribute(UID_ATTRIBUTE, uid);
    return element;
  }

  function controlFor(root, uid) {
    // The uid is page text, so it has to be escaped to be a selector.
    return root.querySelector(`[${UID_ATTRIBUTE}="${CSS.escape(uid)}"]`);
  }

  BBD.defineSite = defineSite;
  BBD.sites = list;
  BBD.siteForId = siteForId;
  BBD.detect = detect;
  BBD.isSameStore = isSameStore;
  BBD.supportedHosts = supportedHosts;
  BBD.markControl = markControl;
  BBD.controlFor = controlFor;
})();
