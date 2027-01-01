---
id: goal-book-bundle-downloader
type: goal-and-requirements
status: draft
title: Book Bundle Downloader — goal and requirements
tags: [extension, site-adapters]
---

## Goal

Someone who owns a book or comic bundle on Humble Bundle, Fanatical or DigiPhile can
collect the whole shelf in one action, with files named the way they want them,
instead of clicking once per title per format.

## Problem

Every one of these stores makes you drive your own library one file at a time: open
the bundle, press a format button per title, answer a download prompt per file, wait
for each one. Hundreds of clicks for a shelf that should be one job.

The two predecessor extensions each solved this for one store, and had drifted
apart doing nearly the same thing — two queue engines, two panels, two copies of
every naming rule. The product is one extension that behaves per store.

## Audience

Buyers of book and comic bundles on these stores who keep the files locally (a
personal library, a comic reader, Calibre). They are logged into the store in the
same browser, and they care about not losing files and about names a library
manager can sort by.

## Capabilities

- Detects which store the active tab is on by hostname. On any other page the panel
  says so and lists what is supported rather than offering a scan.
- Scans the page for every file it can start, showing title, format and size; files
  are chosen one by one or by format. A file the store offers in one version only is
  listed as well, with no format to choose — its name takes its extension from the
  file.
- Only ever lists what the page is showing the user: a row behind another tab of the
  store's own page, or a row the page offers nothing to download, is not in the list.
- Stops at the page the user opened. A store that paginates is scanned a page at a
  time, and the extension never fetches a page the user did not open — so a shelf
  wider than one page is scanned a page at a time, and every scan starts with
  everything selected.
- Downloads the selection concurrently, with one setting for how many at a time
  (1–6, default 4; six is the most the browser will run against one store at once)
  that takes effect immediately, including mid-run.
- Names every file `Title (FORMAT).ext` by one rule shared by every store, so a
  store that already puts an extension in its title text does not produce a doubled
  one.
- Reports progress per file and a finished/cancelled end state; a run survives the
  browser killing its background worker, and cancelling leaves no file half-counted.
- Starts where the user is logged in: it drives the page the user can already see,
  so it needs no account credentials of its own.

## Principles

- **One engine, one panel, one naming rule; the store difference is data.** Per-store
  knowledge lives behind a single adapter seam (see the architecture spec). The two
  predecessor extensions are the counter-example: everything was duplicated, so
  every fix had to be made twice.
- **The page is the authority on what may be downloaded.** The extension only ever
  triggers downloads the logged-in page itself offers.
- **A deselection is about the files that scan found.** Every scan — a first scan, a
  rescan, and the scan after "Start over" — comes back with everything selected, so an
  old choice is never quietly applied to a list that may hold different files in a
  different order. Re-sorting is the same list, so it keeps what was ticked.
- **The panel keeps its shape whatever it finds.** Its contents fit the panel rather
  than scrolling it: the file lists scroll inside themselves and the action button
  stays at the bottom, so a long shelf never hides Download or Cancel, and the files
  currently downloading stay displayed above the list in a block that keeps its
  height all the way through a run. A panel that grew a page scrollbar jumped as rows
  came and went, a block that grew with them jumped too, and a Cancel that scrolls
  away is worse than a long list.
- **Supported page shapes are current page shapes.** Humble's old link-listing
  library pages are not scraped any more; such a page scans as empty. Decided with
  the user, not an accident of the rewrite.

## Non-goals

- Renaming, moving or migrating files already downloaded by the two predecessor
  extensions.
- Publishing: a Chrome Web Store listing, and the signing and review around it.
  (`npm run pack` produces a plain zip of the committed tree so the extension can
  be archived or shared; that is not publishing, and the repo holds no signing key
  — see the README's Packaging section.)
- Any store without an adapter. A store's knowledge lives in one adapter file, and a
  store is not supported until that file exists — the queue, the panel and the naming
  rules stay store-blind.
- Anything a store sells that is not a file — Steam keys, and the revealing or
  copying of them. The panel knows files: one row, one name, one progress bar.
- A store's own combined or bulk download. One archive carries no per-file choice and
  no name to give it, which is the whole point of the list.
- Fetching anything the page does not itself offer: no DRM removal, no store API
  access, no scraping outside the page.
