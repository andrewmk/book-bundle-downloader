# Book Bundle Downloader

A Chrome extension that turns a Humble Bundle library page, a Fanatical order page or
a DigiPhile book library into a list of files, so you can pick the formats you want
and download them all at once instead of clicking through a store's own download UI
one book at a time.

It is one extension for all three stores: it detects which site you are on and shows
the same panel either way. It replaces two separate extensions that had drifted apart
while doing nearly the same job.

## Install

1. `chrome://extensions` → turn on **Developer mode**.
2. Download the latest release from here.
3. Unzip it somewhere convenient.
4. **Load unpacked** → the extracted folder.
5. Needs Chrome 114 or newer (the side panel API).

A store page you already had open when you installed or updated the extension is put
right at Scan, so there is nothing to reload for it. If the scan button ever reads
**⚠️ Reload this page, then scan**, reload that page once — the extension could not
reach that page's own scripts, and it would rather say so than queue files it cannot
start.

## Use

1. Open the store page that lists your files:
   - Humble Bundle: the bundle's page in your
     [library](https://www.humblebundle.com/home/library).
   - Fanatical: the **order page** of the purchase you want to pull down.
   - DigiPhile: the **My Library** tab of your
     [Book Library](https://www.digiphile.co/customer/library/books). It lists a
     page of books at a time — the `pageSize` in the address, or the **Show**
     select at the foot of the list — so a shelf wider than that is scanned a
     page at a time.
2. Open the extension's side panel (click the toolbar icon) and press
   **Scan for Files**.
3. Tick the files you want — the format chips select by format — then press
   **Download All**. Every scan starts with everything selected, so scanning again
   (or **Start over** after a run) hands you a clean slate; re-sorting keeps what you
   had ticked.

Files land in Chrome's download folder. Leave Chrome's *Ask where to save each
file before downloading* off, or every file will stop and ask. If Chrome asks
whether the site may start multiple downloads, say yes — a queue is exactly
that.

## The three stores are not the same, and the panel says so

**Humble Bundle** hands out a short-lived signed URL when you press a format
button, and opens it in a new tab. The extension presses the button itself and
takes the URL out of `window.open`, then downloads the file itself — so a file
already on its way keeps going even if you close the page, and Humble's bulk
"all formats" cards are skipped (the extension wants one file per entry). The
page still has to be there while the queue is working through the list, because
every file needs its own click.

**Fanatical** does not give the file away: pressing a format button makes the
browser start a download with a name Fanatical chose. The extension opens each
title's dropdown, presses the buttons, and adopts the downloads Chrome starts,
renaming them. Here the order page has to stay open for the **whole** run, not
just while it is clicking — the panel says so on its scan screen — and a run
stops if you navigate that tab away.

**DigiPhile** names each book's formats on the book's own card, and gives it a
single **Download** button that is really a menu — the formats are not on the page
until it is open. The extension opens that menu, chooses the format it was asked
for, and takes the file's address out of the download link the store makes and
presses for itself, so nothing opens in a tab and the file lands with our name and
not the store's. The store's own combined download is left alone:
one archive is not one file with one name. It never goes looking for the next
page of your library either, so scan the pages you want in turn — and every scan
starts with everything selected, so the previous page is never quietly queued
again.

## File names

One scheme for every store, computed in one place (`lib/item.js`):

```
Title (FORMAT).epub          →  The Cimmerian Vol 1 (EPUB).epub
```

The format comes from the label the page put on its own button, falling back to
the file's extension. If a store's title already ends in an extension it is
stripped first, so a file never ends up as `Book (PDF).pdf.pdf`. A book the store
offers in one version only has no format to name, so it keeps none and takes its
extension from the file: `The Book of the Damned.epub`.

## Settings

The gear in the panel holds one setting: how many files may download at once
(1–6, default 4; six is the most Chrome runs against one store at a time). It
applies straight away, including to a run in progress.

## How it is put together

| File | Role |
|---|---|
| `background.js` | the queue: parallelism, progress, cancellation, and the naming of every download. Survives a service-worker restart. |
| `sites/registry.js` | the store contract: detection, plus the two ways a store can hand over a file. |
| `sites/humble.js`, `sites/fanatical.js`, `sites/digiphile.js` | one adapter each: what to click and what the page did when it was clicked. All the per-store knowledge lives here. |
| `content.js` | the page-side messenger: answers the queue's `getDownloadItems` / `beginDownload` with the adapter's answer. |
| `page-hook.js` | Humble and DigiPhile, `world: MAIN`: wraps `window.open` so the signed URL can be read. |
| `sidepanel.html`, `sidepanel.js` | one panel for all three stores: scan, list, select, progress. |
| `lib/item.js`, `lib/settings.js` | naming and display rules, and the settings contract — shared by every context, since a content script cannot `import`. |

Two things worth knowing before changing the download path:

- **A page-driven download has to be claimed.** `chrome.downloads.onCreated`
  watches for a download that appears while a click is unclaimed, and that is
  what adopts a Fanatical file. The claim is timed out deliberately: a button
  that never produces anything must fail rather than stall the queue.
- **Filenames are decided by a listener, not by `downloads.download()`.** Renaming a
  download the store itself started needs a `chrome.downloads.onDeterminingFilename`
  listener, and while that exists Chrome asks it about *every* download — so all the
  naming happens there. `docs/architecture.md` (invariant 2) carries the reason and the
  Chromium bugs behind it.

## Packaging

`npm run pack` writes `dist/book-bundle-downloader-<version>.zip` — the fifteen
files the extension actually loads, and nothing else (no tests, no icon source
SVGs, no `node_modules`). That list is `packaged-files.json`, and it is the same
list the browser suite builds its test copy from, so the suite can only ever test
what actually ships. `dist/` is gitignored.

It packages the **committed** tree, via `git archive HEAD`, so a build always
corresponds to a commit: uncommitted edits are not in the zip. Chrome loads an
unpacked folder rather than a zip, so unzip it first to load it yourself.

Avoid Chrome's *Pack extension* dialog unless you want a `.crx`: it writes a `.pem`
beside the zip — a private signing key that pins the extension ID — and there is
deliberately no signing key in this repo. A Web Store upload is signed by the
store, and sharing source needs no signing at all.

## Tests

```bash
npm install
npm test
```

- `test/engine.test.js` — the queue against a stubbed `chrome.*`: parallelism and
  mid-run limit changes, adoption of page-started downloads, the click that never
  produces a file, cancellation, a worker restart mid-run, clamping of a stored
  limit. Runs anywhere Node runs.
- `test/browser.test.js` — the real extension loaded into a real Chrome, driving
  local pages under `test/fixtures/` that imitate all three stores, and asserting on
  the files Chrome writes. Needs Chrome (found via `$CHROME_PATH`, `PATH`, or
  Playwright's own download; `test/chrome.js` does the looking).

The fixtures are imitations: they prove the plumbing and the shape of the
selectors, not that a logged-in store page still matches them. Checking against
real accounts stays with a human. One limitation of the browser suite is worth
knowing before you chase a red test: a download that the *page* starts is never
finalised by headless Chrome here — the same fixture click with no extension
installed stalls identically — so the Fanatical run is asserted on Chrome's
download records rather than on finished files.
