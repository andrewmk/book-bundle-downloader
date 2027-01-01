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

The extension runs in a service worker, a content script on all three stores, and a
side panel, plus a `world: MAIN` content script on the two stores that invent a
file's URL in page JS. Chrome loads a content script without modules, so shared code
is plain classic scripts that extend one `BBD` global, and every context loads the
same files (`importScripts` in the worker, `<script src>` in the panel). A build step
to bundle ES modules was rejected: it would buy nothing the extension needs, and
would leave a compiled artifact as the thing Chrome actually runs.

## The store seam

`sites/registry.js` owns one contract per store: identity and hosts, the copy the
panel shows for that store, how a file's download starts (`mode`), `scan(document)`
and `begin(item)`. The engine branches on `mode` and on nothing else store-shaped;
everything else is data. This is where a third store would be added, and the point
of the merge: in the two predecessor extensions there was no such seam, so each had
grown its own copy of the same queue, panel and naming rules.

A store that hides its URL behind a click also needs a MAIN-world hook, since only
the page's own world can see what it does with the URL once it has it.

Adding DigiPhile through this seam needed no change to the queue, the panel or the
naming rule — which is the claim the merge was making. It did move two things the
seam had assumed, both of them about how a scan finds its rows:

- **One control can stand for several files.** Humble and Fanatical put one control
  on each file, so a `uid` and a marked control came to the same thing. DigiPhile puts
  one menu trigger on each book and its formats inside the menu, so several `uid`s
  share a control — and `markControl` can only remember the last one written to it.
  An adapter in that shape must therefore also be able to re-derive a file's control
  from a fresh scan, or every file but the last of such a group fails the moment the
  marked attribute is stale.
- **A row is only listed if the page is showing it.** Stores that keep both of their
  tabs in the DOM and hide one of them would otherwise have the hidden shelf offered
  for download. And where a store's state has no mark-up to read — which of two tabs
  is selected is carried by a drawn underline and nothing else — the adapter reads the
  rendered page rather than a utility class name, since class names are the first
  thing a front-end redesign changes.
- **A control is met with the gestures the store listens for.** `element.click()`
  dispatches a `click` and nothing else, and DigiPhile's menu trigger — a Radix
  dropdown trigger — has no click handler: it opens on `pointerdown`, or from the
  keyboard. So an adapter presses with the sequence a real pointer produces
  (`pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`), which a
  pointer-listening control answers and a click-listening one answers too. Humble's
  controls were verified on the real page answering `click`; that is a fact about
  Humble, not about clicking, and it is why the sequence is used rather than assumed.
  The failure of the alternative was silent in the worst way: every file reported
  `menu-not-opened` and the queue said it had finished. A start that fails therefore
  says what the page was doing at the time — whether the control claims to be open, and
  how many menus the page holds — because whether a press was ignored or a menu is
  parked somewhere the adapter is not looking is only visible from inside the page.

## Two ways a file is handed over

- **A URL** (Humble, DigiPhile): the extension presses the format's control, the
  MAIN-world hook takes the signed URL out of what the page then does, and the extension
  downloads it. What the page *does* is per store and not negotiable from our side:
  Humble calls `window.open(signedUrl)`, and DigiPhile builds
  `<a href="{signedUrl}" download="{its own filename}">`, presses it and lets the browser
  save the file. So the hook covers both — a wrapper around `window.open`, and a capture
  listener that stops a link click's default — and both are dormant unless armed, so the
  user's own clicks and links still do what the page intended. Only the default is
  stopped on the link path: the page's own handlers still see the click, so nothing it
  does around the download is missed. The adapter resolves whatever the hook captured
  against the page's own base, so a relative URL never reaches Chrome's download API.
  This is also why neither store leaves a tab behind, why a file the browser would only
  have *opened* — a PDF, say — still arrives as a file, and why a store that names the
  file itself (`download="The Birthgrave.epub"`) does not get its way: our name wins.
- **A download the browser starts** (Fanatical): the page's own script saves the
  file under a name the store chose. While a click is unclaimed, the first new
  browser download is taken to be that click's and is renamed. A click whose
  download has not appeared within 30 s is an error for that item and the queue
  carries on. A download the *user* started racing our click can be renamed by
  mistake — accepted rather than chased with heuristics.

The hook and the adapter live in different worlds and can only meet in the DOM, so
**the hook's advertisement in the page's markup is the whole contract between them** —
nothing checks that the wrapper is still there, because nothing can. That is why it goes
up before the hook's own guard: the guard is per-world and the advertisement is the
page's, so a re-injection has to restore it even when a wrapper survived.

When a page predates the install nothing has been injected into it at all, and the panel
puts that right by injecting what the manifest declares — **every** group, worlds
included, since the group that runs in the page's own world is the one that hands a file
over. Half the repair is what made this bug so quiet: re-injecting only the group that
answers a scan leaves a page that lists its files perfectly and then fails every one of
them. Repair therefore reaches for the page-world group alone when the page is already
answering — injecting the endpoint group twice would register a second listener, and
each later click would be made twice. If the page still cannot be hooked, the Scan itself
is refused with an instruction to reload it, rather than announcing a run whose every
file is about to fail.

## Invariants

1. **Page interaction is serialised.** Only one `begin()` runs at a time. Both modes
   depend on attributing something to a click — a `window.open`, a link the page presses,
   a new download — and two clicks in flight make that unattributable. Downloads
   themselves stay parallel; only the starting is serial.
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
9. **Detection is never broader than injection.** A store's `hosts` entry names the
   domain, and the registry matches that domain *and any subdomain of it*, so the
   manifest's patterns and `host_permissions` have to cover the same set — one pattern
   for the domain, one for `*.` of it. The seam breaks quietly the other way round: a
   page on an uncovered host is still detected, the panel still offers to scan it, and
   opening the panel granted `activeTab`, which is enough to re-inject the endpoint
   group but not enough for the manifest to have installed the hook. Every file then
   fails with nothing wrong that a scan can show. The browser suite holds the pair
   together by asking the registry which hosts it takes on and testing each against the
   manifest it ships with.

## Verification

Two tiers, because neither can see what the other does:

- The **engine suite** runs `background.js` against stubbed `chrome.*`, which is the
  only practical way to reach the rare states: a worker restart mid-run, a click that
  produces nothing, cancellation between a click and its download, a stored limit out
  of range.
- The **browser suite** loads the real extension into a real Chrome and drives local
  fixture pages that imitate all three stores, so the manifest wiring, the adapters'
  selectors, the MAIN-world hook, the panel's rendering, the panel's fitted layout at
  a short panel height, and Chrome's own filename decision are all exercised. Two of
  them exist because the seam broke between files rather than inside one: one page is
  served with the hook's advertisement removed, which is all a never-hooked page looks
  like, and one test asks the registry which hosts it takes on and holds each against
  the shipped manifest. A fixture has to answer the events the store answers, not merely
  carry the store's mark-up: the DigiPhile trigger listened for `click` while the real
  store's listened for `pointerdown`, and the suite stayed green through a real page that
  opened nothing. Fixtures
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
A new adapter is not finished until someone has run it on the real page — the one
verification no suite here can do. Humble and Fanatical have had that pass; the
DigiPhile adapter has not yet (unconfirmed). Its library rows and its format menu
were both read off the real page's own mark-up, so the selectors are not guesses —
what that pass still has to settle is the download itself, and what a book offered in
several formats puts beside them in its menu, since the menu that was captured
belonged to a single-format book.
