---
id: arch-book-bundle-downloader
type: architecture-design
status: draft
title: Book Bundle Downloader — architecture
parent: goal-book-bundle-downloader
tags: [extension, site-adapters, downloads]
---

Shapes the code cannot show: why the parts are split this way, and the rules that
hold them together. File-by-file roles are in the README.

## Three hosts, no build step

The extension runs in a service worker, a content script on both stores, and a side
panel, plus a `world: MAIN` content script on Humble only. Chrome loads a content
script without modules, so shared code is plain classic scripts that extend one
`BBD` global, and every context loads the same files (`importScripts` in the worker,
`<script src>` in the panel). A build step to bundle ES modules was rejected: it
would buy nothing the extension needs, and would leave a compiled artifact as the
thing Chrome actually runs.

## The store seam

`sites/registry.js` owns one contract per store: identity and hosts, the copy the
panel shows for that store, how a file's download starts (`mode`), `scan(document)`
and `begin(item)`. The engine branches on `mode` and on nothing else store-shaped;
everything else is data. This is where a third store would be added, and the point
of the merge: in the two predecessor extensions there was no such seam, so each had
grown its own copy of the same queue, panel and naming rules.

A store that hides its URL behind a click also needs a MAIN-world hook, since only
the page's own world can see what it hands to `window.open`.

## Two ways a file is handed over

- **A URL** (Humble): the extension clicks the format button, the MAIN-world hook
  captures the signed URL the page passes to `window.open`, and the extension
  downloads it. The page is needed only to make each click — a file already
  downloading is on its own. The adapter resolves whatever the page handed against
  the page's own base, so a relative URL never reaches Chrome's download API.
- **A download the browser starts** (Fanatical): the page's own script saves the
  file under a name the store chose. While a click is unclaimed, the first new
  browser download is taken to be that click's and is renamed. A click whose
  download has not appeared within 30 s is an error for that item and the queue
  carries on. A download the *user* started racing our click can be renamed by
  mistake — accepted rather than chased with heuristics.

## Invariants

1. **Page interaction is serialised.** Only one `begin()` runs at a time. Both modes
   depend on attributing something to a click — a `window.open`, a new download — and
   two clicks in flight make that unattributable. Downloads themselves stay parallel;
   only the starting is serial.
2. **Every filename is decided in `onDeterminingFilename`.** While that listener is
   registered Chrome ignores the `filename` given to `downloads.download()`
   (crbug.com/1106297, crbug.com/40706258). The listener is unavoidable for the
   browser-started mode, so the URL mode is named through it too, via a
   wanted-names map keyed first by URL (the listener can fire before the download id
   is known) then by id, dropped when the download settles. Removing the listener
   would silently give every file the store's own name.
3. **One derivation of a file's name and label.** `lib/item.js` computes both the on
   disk name and the panel label, and is loaded by every context, so the list, the
   progress rows and the file cannot disagree. The label carries the format because
   formats of one title share a title and finish out of order.
4. **`uid` is the identity a file has across contexts.** The engine's in-flight list
   reaches the panel carrying each file's `uid`, and the panel keys its "Downloading"
   rows on it. Not on a URL: a store that starts the download itself hands the engine
   no URL at all, and keying on that silently merged four in-flight files into one row
   while the header counted them correctly.
5. **The source tab must still be the same store.** Each click re-checks the tab's
   URL against the store the run started on; if the user navigated it, the item fails
   rather than clicking somewhere else.
6. **Run state is rebuilt after the worker dies.** Queue, in-flight and progress live
   in session storage and are restored on startup; a browser-started file whose
   download was never seen is re-queued rather than silently lost.
7. **The panel is a fixed-height column: the lists scroll, the page never does.**
   `body` → `.body` → `#main-view` → the current screen form one flex column, so a
   scrolling list absorbs whatever height is left and the action buttons — Download
   All / Rescan, and Cancel while a run is going — stay pinned at the bottom. Two
   edits break this silently: giving a list a `max-height: calc(100vh - …)` again
   (any fixed allowance is wrong for whatever sits above it, so the panel grows a
   document scrollbar that comes and goes as rows do — the panel visibly jumps), and
   setting `display: block` on a screen, which overrides the `display: flex` the
   layout needs and un-caps the list inside it; `show()` therefore clears the inline
   style rather than writing one. The running screen reserves the height of
   `MAX_PARALLEL_LIMIT` in-flight rows whether or not that many are running, so its
   height is a function of the panel's height and never of how many files happen to be
   downloading — a block sized by its content is the jump the reservation exists to
   kill. A panel too short for the reservation squeezes the band, which scrolls its own
   rows, while the file list holds its own quarter of the panel and does not give the
   squeeze back.
8. **Six concurrent downloads is the ceiling.** `MAX_PARALLEL_LIMIT` is six because
   Chromium will not run more than six downloads against one host at a time — verified
   in the browser suite, where the queue plateaus at six with the setting raised higher.
   The setting's maximum, the clamp, and the height the panel reserves for in-flight
   rows all come from that one constant, so they cannot drift apart.

## Verification

Two tiers, because neither can see what the other does:

- The **engine suite** runs `background.js` against stubbed `chrome.*`, which is the
  only practical way to reach the rare states: a worker restart mid-run, a click that
  produces nothing, cancellation between a click and its download, a stored limit out
  of range.
- The **browser suite** loads the real extension into a real Chrome and drives local
  fixture pages that imitate both stores, so the manifest wiring, the adapters'
  selectors, the MAIN-world hook, the panel's rendering, the panel's fitted layout at
  a short panel height, and Chrome's own filename decision are all exercised. Fixtures
  are served over plain http on the real host names, and the suite builds its own copy
  of the extension with `http://` added to the match patterns, so the shipped manifest
  stays https-only.

**Known limit of the browser tier, verified rather than assumed:** in this headless
Chrome a download that the *page* starts is never finalised — the same fixture click
with no extension installed stalls identically — so the browser-started mode is
asserted on Chrome's download records (each file being written under the name the
extension chose) rather than on finished files. Only the URL mode is asserted end to
end on disk.

The suite loads the extension from a copy of `packaged-files.json` — the same list
`npm run pack` archives — and which tree it copies from is settable
(`BBD_EXT_SRC`), so the whole browser tier can be run against an unpacked package.
That is what proves a package is complete: a file missing from the package is a
broken content-script or panel load, and it fails there rather than on someone's
machine.

Both tiers use imitations of the store pages: they prove the plumbing and the shape
of the selectors, not that a logged-in store page still matches them. Checking
against real accounts stays with a human, and is the thing a store redesign needs.
