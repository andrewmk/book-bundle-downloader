// End-to-end test: the unpacked extension, loaded into a real Chrome, driving
// local pages that imitate the three stores.
//
// It covers what the chrome-stub suite in engine.test.js cannot: the manifest's
// content-script wiring, the selectors in sites/*.js against a real DOM, the
// MAIN-world handover hook (a `window.open` call, or a link the page presses), the
// panel's own rendering, putting a page that never got hooked right again, and
// Chrome's real filename decision — so the assertions are
// on the files that land on disk.
//
// The fixtures are imitations, so they prove the plumbing and the selector
// shapes, not that a logged-in store page still matches them. A real-account pass
// on all three stores stays with a human.
//
// Prerequisites: Chrome (see test/chrome.js for how it is found).
// Run with: node test/browser.test.js

const fs = require('fs');
const http = require('http');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright-core');
const { findChrome } = require('./chrome');

const ROOT = path.join(__dirname, '..');
// The tree the test extension is copied from. Defaults to the repo, but pointing
// it at an unpacked `npm run pack` artifact runs the whole suite against a
// packaged build — which is how the package is proved to be complete and loadable.
const EXTENSION_SRC = process.env.BBD_EXT_SRC || ROOT;
const BUILD = path.join(__dirname, '.build');
const EXTENSION_BUILD = path.join(BUILD, 'extension');
// The files the extension ships with, read from the same list `npm run pack`
// archives. One list for both, so the suite can never test a build carrying more
// than what gets shipped.
const PACKAGED_FILES = require(path.join(ROOT, 'packaged-files.json'));
const FIXTURES = path.join(__dirname, 'fixtures');
const HOSTS = ['www.humblebundle.com', 'www.fanatical.com', 'www.digiphile.co'];

// What each fixture page offers, and the file each item must produce. The
// fixture HTML and this table are kept in step by hand; if they drift, a test
// fails — which is the point.
const HUMBLE_FILES = {
  'Neon Videos (EPUB).epub': '/files/neon-videos.epub',
  'Neon Videos (PDF).pdf': '/files/neon-videos.pdf',
  'The Silent Kingdom (CBZ).cbz': '/files/the-silent-kingdom.cbz',
  'The Silent Kingdom (MOBI).mobi': '/files/the-silent-kingdom.mobi',
  'Deep Space Almanac (CBR).cbr': '/files/deep-space.cbr',
  'Deep Space Almanac (PDF).pdf': '/files/deep-space.pdf',
};

const FANATICAL_FILES = {
  'The Cimmerian Vol 1 (EPUB).epub': '/files/cimmerian-0.epub',
  'The Cimmerian Vol 1 (PDF).pdf': '/files/cimmerian-1.pdf',
  'Witch of the Isles (CBZ).cbz': '/files/witch-0.cbz',
  'Witch of the Isles (MOBI).mobi': '/files/witch-1.mobi',
  'Island Tales (CBR).cbr': '/files/bundle-0.cbr',
  'Island Tales (PDF).pdf': '/files/bundle-1.pdf',
};

// One of these books has no format to choose, so it is named without a format
// part and takes its extension from the file, and one of them is offered to the
// page only through a relative URL.
const DIGIPHILE_FILES = {
  'The Birthgrave (EPUB).epub': '/files/birthgrave.epub',
  "Night's Master (EPUB).epub": '/files/nights-master.epub',
  "Night's Master (PDF).pdf": '/files/nights-master.pdf',
  'The Book of the Damned.epub': '/files/damned.epub',
  'Cast a Bright Shadow (EPUB).epub': '/files/bright-shadow.epub',
};

const served = new Map(); // path -> the bytes it handed out
let port = 0;

// A gate across file downloads, armed by holdFileDownloads() and opened by
// releaseFileDownloads(). Requests already in flight wait for it; later ones don't.
let heldFiles = null;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function holdFileDownloads() {
  heldFiles = deferred();
}

function releaseFileDownloads() {
  const gate = heldFiles;
  heldFiles = null;
  if (gate) gate.resolve();
}

// ---------------------------------------------------------------------------
// the fixture store: same content for each host name, routed by Host header
// ---------------------------------------------------------------------------

function fixtureFor(host) {
  if (host.startsWith('www.humblebundle.com')) return 'humble-library.html';
  if (host.startsWith('www.fanatical.com')) return 'fanatical-order.html';
  if (host.startsWith('www.digiphile.co')) return 'digiphile-library.html';
  return 'other-site.html';
}

// A long shelf, for the panel-layout test: the humble fixture with extra titles
// injected into it, so the injected cards go through the same handler that hands
// out signed URLs and every one of them downloads like the originals.
const LONG_SHELF_TITLES = 18;
// The most simultaneous downloads the settings allow — six, which is also how many
// Chromium runs against one host at a time. The in-flight band reserves this many rows.
const MAX_PARALLEL_TEST = 6;
// The long shelf is the original fixture plus the injected titles, so the run
// covers every file on it: the original six plus two formats per new title.
const LONG_SHELF_FILES = Object.keys(HUMBLE_FILES).length + LONG_SHELF_TITLES * 2;

function longShelfExpectedFiles() {
  const expected = { ...HUMBLE_FILES };
  for (let i = 1; i <= LONG_SHELF_TITLES; i++) {
    const n = String(i).padStart(2, '0');
    expected[`Long Series Book ${n} (EPUB).epub`] = `/files/long-book-${n}.epub`;
    expected[`Long Series Book ${n} (PDF).pdf`] = `/files/long-book-${n}.pdf`;
  }
  return expected;
}

// The same Humble page with the hook's advertisement taken away again after it was
// made — which is all the extension can ever see of a page it failed to hook: the
// scan works, and the only sign anything is missing is the absent advertisement.
// Whether a wrapper is still around is not knowable from here, so the advertisement
// is the whole contract, and this is the state built from it.
function unhookedFixture() {
  return fs
    .readFileSync(path.join(FIXTURES, 'humble-library.html'), 'utf8')
    .replace(
      '</body>',
      '<script>delete document.documentElement.dataset.bbdHook;</script></body>'
    );
}

function longShelfFixture() {
  const html = fs.readFileSync(path.join(FIXTURES, 'humble-library.html'), 'utf8');
  const cards = Array.from({ length: LONG_SHELF_TITLES }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return `  <div class="bg-card" data-slug="long-book-${n}">
    <div class="text-base truncate">Long Series Book ${n}</div>
    <button><span class="truncate">epub</span><span>(3.1 MB)</span></button>
    <button><span class="truncate">pdf</span><span>(12.6 MB)</span></button>
  </div>`;
  }).join('\n\n');
  const injected = html.replace(
    '  <!-- The combined-download card',
    `${cards}\n\n  <!-- The combined-download card`
  );
  if (injected === html) throw new Error('the long shelf could not be built from the humble fixture');
  return injected;
}

// The body names the path it was served for, so a saved file can be traced back
// to the button that produced it — a rename that put the wrong bytes under a
// correct-looking name fails.
function bytesFor(urlPath) {
  const body = `BOOK-BUNDLE-FIXTURE:${urlPath}\n${'x'.repeat(2048)}`;
  return Buffer.from(body, 'utf8');
}

function startServer() {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const host = String(request.headers.host || '').split(':')[0];

    if (url.pathname.startsWith('/files/')) {
      const bytes = bytesFor(url.pathname);
      served.set(url.pathname, bytes);
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
        'Content-Disposition': `attachment; filename="${path.basename(url.pathname)}` + `"`,
      });
      // Start the body so the download is genuinely in flight, then hold the rest
      // back while `holdFileDownloads()` is armed: that keeps the running screen
      // running long enough to measure, instead of racing a run of 2 KB files.
      response.write(bytes.subarray(0, 512));
      const gate = heldFiles;
      if (gate) await gate.promise;
      response.end(bytes.subarray(512));
      return;
    }

    if (url.pathname === '/long-shelf') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(longShelfFixture());
      return;
    }

    if (url.pathname === '/unhooked') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(unhookedFixture());
      return;
    }

    const fixture = fs.readFileSync(path.join(FIXTURES, fixtureFor(host)));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(fixture);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve(server);
    });
  });
}

const storeUrl = (host, page = '/') => `http://${host}:${port}${page}`;

// ---------------------------------------------------------------------------
// the extension, copied for testing so its match patterns can accept http://
// ---------------------------------------------------------------------------

function buildTestExtension() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(EXTENSION_BUILD, { recursive: true });

  for (const file of PACKAGED_FILES) {
    fs.cpSync(path.join(EXTENSION_SRC, file), path.join(EXTENSION_BUILD, file), { recursive: true });
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_BUILD, 'manifest.json'), 'utf8'));
  const httpMatches = HOSTS.flatMap((host) => [`http://${host}/*`, `https://${host}/*`]);
  for (const entry of manifest.content_scripts || []) {
    entry.matches = httpMatches;
  }
  manifest.host_permissions = httpMatches;
  // Playwright cannot subscribe to a service worker's console, so the test build
  // keeps its own copy of what the worker logged. A browser test that fails is
  // otherwise a wall of assertions with no cause.
  fs.appendFileSync(
    path.join(EXTENSION_BUILD, 'background.js'),
    [
      '',
      '// --- appended by test/browser.test.js so the suite can report what the worker logged ---',
      'const __originalConsoleError = console.error.bind(console);',
      'globalThis.__bbdErrors = [];',
      'console.error = (...args) => {',
      '  globalThis.__bbdErrors.push(args.map((a) => (a && a.stack) || String(a)).join(" | "));',
      '  __originalConsoleError(...args);',
      '};',
      ''
    ].join('\n')
  );
  // A distinct name keeps this build's identity apart from an installed copy of the
  // extension, so a stale profile can never claim to be the thing under test.
  manifest.name = 'Book Bundle Downloader (test build)';
  fs.writeFileSync(path.join(EXTENSION_BUILD, 'manifest.json'), JSON.stringify(manifest, null, 2));

  return EXTENSION_BUILD;
}

// Chrome refuses to be told where downloads go unless it is in a testing mood,
// and blocks a page's second, third and fourth download until the site is
// allowed to — which is the prompt a real user answers by hand. Both are set in
// the profile before Chrome first sees it.
function writeProfilePreferences(dir, downloadDir) {
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: downloadDir, prompt_for_download: false },
      savefile: { default_directory: downloadDir },
      profile: {
        default_content_setting_values: { automatic_downloads: 1 },
        download_directory: downloadDir,
      },
      safebrowsing: { enabled: false },
    })
  );
}

async function workerDownloads() {
  const worker = context.serviceWorkers()[0];
  if (!worker) return [];
  try {
    return await worker.evaluate(
      () => new Promise((resolve) => {
        chrome.downloads.search({}, (items) => resolve(items.map((item) => ({
          filename: item.filename,
          state: item.state,
          error: item.error,
          interrupted: item.interruptedReason,
          url: item.url,
        }))));
      })
    );
  } catch {
    return ['(worker not reachable)'];
  }
}

async function workerErrors() {
  const worker = context.serviceWorkers()[0];
  if (!worker) return ['(no service worker)'];
  try {
    return await worker.evaluate(() => globalThis.__bbdErrors || []);
  } catch {
    return ['(worker not reachable)'];
  }
}

// Put the worker back to idle so a test's view of the panel is not the previous
// test's finished (or still running) run. This is what a user does — cancel, then
// "Start over" — done through a throwaway panel page, because the panel only
// updates its own screen from the broadcasts it is connected for.
async function resetWorker() {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extension}/sidepanel.html`);
  await page.evaluate(async () => {
    const port = chrome.runtime.connect({ name: 'sidepanel' });
    port.onMessage.addListener(() => {});
    port.postMessage({ action: 'cancelQueue' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    port.postMessage({ action: 'acknowledgeDone' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    port.disconnect();
  });
  await page.close().catch(() => {});
}

// Chrome's own view of what it is downloading, which is where a page-driven
// download's name can be read even while the file is still landing.
async function downloadRecords() {
  return (await workerDownloads()).map((item) => ({
    name: item.filename.replace(/\.crdownload$/, '').split('/').pop(),
    host: new URL(item.url).hostname,
    path: new URL(item.url).pathname,
    state: item.state,
  }));
}

// Wait for this store's downloads to stop appearing. They never finish here, so
// "all of them" can only mean "the list has stopped growing".
async function waitForDownloadsToSettle(host, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let seen = '';
  let quietFor = 0;
  for (;;) {
    const records = (await downloadRecords()).filter((record) => record.host === host);
    const key = records.map((record) => record.name).sort().join(',');
    quietFor = records.length && key === seen ? quietFor + 500 : 0;
    seen = key;
    if (quietFor >= 2000) return records;
    if (Date.now() > deadline) {
      if (records.length) return records;
      throw new Error(`no downloads appeared for ${host}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function extensionId(context) {
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const worker of context.serviceWorkers()) {
      const match = /^chrome-extension:\/\/([^/]+)\//.exec(worker.url());
      if (match) return match[1];
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the extension service worker never started');
}

// ---------------------------------------------------------------------------
// driving the side panel
// ---------------------------------------------------------------------------

// Playwright normally takes downloads over: it points Chrome at a temp directory
// and renames every file to a GUID, which would hide exactly the naming decision
// these tests are about. Putting the download behaviour back to 'default' leaves
// Chrome to name the files the way it does for a real user — and that is the mode
// the extension's onDeterminingFilename listener can be seen deciding in. The cost
// is documented on the Fanatical test: a download the page starts itself is never
// finalised in headless unless the behaviour is set to 'allow', which is also the
// mode in which Chrome stops asking the extension for names at all. The two cannot
// be had at once, and the naming decision is the one worth testing.
async function realDownloads(target) {
  const cdp = await context.newCDPSession(target);
  await cdp.send('Page.setDownloadBehavior', { behavior: 'default' });
}

async function openPanel(context, extension) {
  const store = await context.newPage();
  const panel = await context.newPage();
  // What the panel printed, so a scan that never arrives can be reported with its
  // cause rather than as a bare timeout.
  panel.__logs = [];
  panel.on('console', (message) => panel.__logs.push(`[${message.type()}] ${message.text()}`));
  panel.on('pageerror', (error) => panel.__logs.push(`[pageerror] ${error.message}`));
  await realDownloads(store);
  await panel.goto(`chrome-extension://${extension}/sidepanel.html`);
  await store.bringToFront(); // the panel acts on the active tab, not on itself
  return { store, panel };
}

const inPanel = (panel, fn, argument) => panel.evaluate(fn, argument);

// A test that throws must not leave its store tab active, or the next test's
// panel would be looking at the previous test's page.
async function withStorePanel(fn) {
  await resetWorker();
  const { store, panel } = await openPanel(context, extension);
  try {
    await fn({ store, panel });
  } finally {
    await panel.close().catch(() => {});
    await store.close().catch(() => {});
  }
}

async function waitList(panel) {
  let last = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    const state = await inPanel(panel, () => ({
      list: document.getElementById('link-list').style.display !== 'none',
      scan: document.getElementById('scan-area').style.display !== 'none',
      label: document.getElementById('scan-btn').textContent,
    }));
    if (state.list) return state;
    if (!state.scan && !state.label.includes('Scanning')) return state;
    last = state;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `the scan never finished (last read ${JSON.stringify(last)}; panel: ${(panel.__logs || []).join(' | ') || 'nothing printed'})`
  );
}

async function scan(panel) {
  await inPanel(panel, () => document.getElementById('scan-btn').click());
  return waitList(panel);
}

// Wait for a scan that comes back with nothing in it. That outcome leaves the panel
// on the scan screen, so `waitList` would be waiting for a list that never shows.
async function waitScanButton(panel, wanted) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const label = await inPanel(panel, () => document.getElementById('scan-btn').textContent);
    if (wanted.test(label)) return label;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the scan never read ${wanted}`);
}

// What the selection checklist looks like from the user's side.
async function selectionState(panel) {
  return inPanel(panel, () => ({
    total: document.querySelectorAll('.link-check').length,
    checked: document.querySelectorAll('.link-check:checked').length,
    label: document.getElementById('start-btn').textContent.trim(),
  }));
}

async function uncheck(panel, indexes) {
  await inPanel(panel, (which) => {
    const boxes = [...document.querySelectorAll('.link-check')];
    which.forEach((index) => boxes[index].click());
  }, indexes);
}

// The panel's own geometry: whether the page itself scrolls, where the action
// buttons sit, and whether a list has something to scroll inside its own region.
async function panelMetrics(panel) {
  return inPanel(panel, () => {
    const doc = document.documentElement;
    const edge = (id) => {
      const el = document.getElementById(id);
      return el.offsetParent === null ? null : Math.round(el.getBoundingClientRect().bottom);
    };
    const box = (id) => {
      const el = document.getElementById(id);
      return { client: el.clientHeight, scroll: el.scrollHeight };
    };
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { top: Math.round(b.top), bottom: Math.round(b.bottom) };
    };
    return {
      viewport: window.innerHeight,
      pageScrolls: doc.scrollHeight > doc.clientHeight + 1,
      startBottom: edge('start-btn'),
      cancelBottom: edge('cancel-btn'),
      selectList: box('links-scroll'),
      progressList: box('progress-links-scroll'),
      activeRows: document.querySelectorAll('.active-file').length,
      bandRect: rect('#active-files'),
      areaScrolls: (() => {
        const el = document.getElementById('progress-area');
        return el.scrollHeight > el.clientHeight + 1;
      })(),
      head: rect('.progress-head'),
      firstActiveRow: rect('.active-file'),
      // The reserved band, and what one in-flight row costs, so the test can say
      // "six rows" without repeating the stylesheet's number.
      band: (() => {
        const el = document.getElementById('active-files');
        return Math.round(el.getBoundingClientRect().height);
      })(),
      rowOuter: (() => {
        const el = document.querySelector('.active-file');
        if (!el) return 0;
        const style = getComputedStyle(el);
        return Math.round(el.getBoundingClientRect().height + parseFloat(style.marginBottom));
      })(),
    };
  });
}

// Waits for the running view to show in-flight rows.
async function waitRunning(panel) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const metrics = await panelMetrics(panel);
    if (metrics.activeRows > 0) return metrics;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the run never showed an in-flight file');
}

// Waits for the in-flight block to stop growing, and returns it at full height. How
// many files download at once is the smaller of the user's setting and Chrome's own
// per-host download limit, so the test waits for the plateau rather than a number.
async function waitActiveRowsPlateau(panel) {
  let previous = -1;
  let stable = 0;
  for (let attempt = 0; attempt < 80; attempt++) {
    const metrics = await panelMetrics(panel);
    stable = metrics.activeRows === previous && metrics.activeRows > 0 ? stable + 1 : 0;
    if (stable >= 3) return metrics;
    previous = metrics.activeRows;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the in-flight block never settled (last saw ${previous} rows)`);
}

// Sets the panel's "Simultaneous downloads" through its own settings screen.
async function setMaxParallel(panel, value) {
  await inPanel(panel, () => document.getElementById('settings-btn').click());
  await inPanel(panel, (which) => {
    const input = document.getElementById('max-parallel-input');
    input.value = String(which);
    input.dispatchEvent(new Event('change'));
  }, value);
  await inPanel(panel, () => document.getElementById('back-btn').click());
}

// Waits for the panel's completion screen *for this run*: the fraction has to
// count something, so a screen left over from an earlier run is not it.
async function waitUntilDone(panel, expected, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await inPanel(panel, () => ({
      done: document.getElementById('done-area').style.display !== 'none',
      fraction: document.getElementById('progress-fraction').textContent,
    }));
    const counted = /^(\d+)\s*\/\s*(\d+)$/.exec(state.fraction.trim());
    if (state.done && counted && Number(counted[1]) === Number(counted[2]) && Number(counted[2]) >= expected) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error('the run never reported completion');
}

function readDir(dir) {
  return fs.readdirSync(dir).sort();
}

// Chrome writes every download to the profile's default directory, so a test
// that wants its own set of files has to empty it rather than point elsewhere.
function resetDownloads() {
  served.clear();
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
}

function assertDownloaded(dir, expected) {
  const names = readDir(dir);
  assert.deepStrictEqual(names, Object.keys(expected).sort(), `files on disk: ${names.join(', ')}`);

  for (const [name, urlPath] of Object.entries(expected)) {
    const content = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.ok(
      content.startsWith(`BOOK-BUNDLE-FIXTURE:${urlPath}\n`),
      `${name} holds the bytes of ${urlPath}, not ${content.split('\n')[0]}`
    );
  }
}

// Chrome's own rule for the shapes a manifest uses: `*.host` covers the bare host
// and any subdomain of it. Used only to ask whether a manifest pattern reaches a
// given page.
function patternCovers(pattern, url) {
  const parsed = /^(https?):\/\/([^/]+)(\/.*)?$/.exec(pattern);
  if (!parsed) return false;
  const [, scheme, host] = parsed;
  const page = new URL(url);
  if (`${scheme}:` !== page.protocol) return false;
  return host.startsWith('*.')
    ? page.hostname === host.slice(2) || page.hostname.endsWith(`.${host.slice(2)}`)
    : page.hostname === host;
}

// ---------------------------------------------------------------------------
// the tests
// ---------------------------------------------------------------------------

const tests = [];
// `BBD_TEST=<substring> node test/browser.test.js` runs only the matching tests —
// for iterating on one of them without waiting for the whole suite.
const ONLY = process.env.BBD_TEST || '';
let downloadDir;
function test(name, fn) {
  if (!ONLY || name.includes(ONLY)) tests.push({ name, fn });
}

let context;
let extension;

test('the extension loads and its service worker starts', async () => {
  assert.ok(extension, 'no extension id');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.ok(manifest.host_permissions.length >= 3, 'every store is declared');
  // Chrome documents 132 characters for the listing description, and a longer one
  // quietly says nothing to anyone reading the list — a 179-character one shipped
  // unnoticed until a real run, so the limit is asserted rather than remembered.
  assert.ok(
    manifest.description.length <= 132,
    `manifest description is ${manifest.description.length} characters, over Chrome's 132`
  );
});

// Which pages the extension takes on is said twice: each store names its hosts, and
// the manifest says where its scripts may run. They have to agree, because a page
// that is detected but cannot be injected into is worse than one that is not
// detected at all — the panel offers to scan a page that can never hand over a file.
// The panel's own re-injection reaches only hosts in host_permissions, so both halves
// of the manifest are held to the registry's claim.
test('every host the extension detects is one it can inject scripts into', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const groups = (manifest.content_scripts || []).map((group) => ({
    files: group.js,
    matches: group.matches,
    world: group.world || 'ISOLATED',
  }));
  const endpoint = groups.filter((group) => group.files.includes('content.js'));
  const pageWorld = groups.filter((group) => group.world === 'MAIN');

  const page = await context.newPage();
  let claimed;
  try {
    await page.goto(`chrome-extension://${extension}/sidepanel.html`);
    // Ask the registry which pages it takes on instead of restating its host rule
    // here: whatever it claims is what has to be reachable.
    claimed = await page.evaluate(() =>
      BBD.supportedHosts()
        .split(' · ')
        .flatMap((host) => [host, `www.${host}`, `shop.${host}`, `a.b.${host}`])
        .map((host) => ({ host, mode: BBD.detect(`https://${host}/`)?.mode }))
        .filter((row) => row.mode)
    );
  } finally {
    await page.close().catch(() => {});
  }

  assert.ok(claimed.length >= 12, `only these hosts were claimed: ${claimed.map((r) => r.host).join(', ')}`);
  assert.ok(
    endpoint.length && pageWorld.length,
    'the manifest has no endpoint group or no page-world group to check'
  );

  for (const { host, mode } of claimed) {
    const url = `https://${host}/library`;
    // Every detected page needs the endpoint group, and a page whose files are only
    // obtainable through its own world needs the hook group there too.
    const required = mode === 'url' ? [...endpoint, ...pageWorld] : [...endpoint];
    for (const group of required) {
      assert.ok(
        group.matches.some((pattern) => patternCovers(pattern, url)),
        `${host} (${mode}) is detected, but ${group.files.join('+')} cannot run there`
      );
    }
    assert.ok(
      manifest.host_permissions.some((pattern) => patternCovers(pattern, url)),
      `${host} is detected, but host_permissions cannot re-inject into it`
    );
  }
});

test('a Humble library page scans, downloads and lands Title (FORMAT).ext files', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.humblebundle.com'));
    await store.bringToFront();

    await scan(panel);

    const state = await inPanel(panel, () => ({
      badge: document.getElementById('store-label').textContent.trim(),
      hint: document.getElementById('scan-hint').textContent.trim(),
      names: [...document.querySelectorAll('#links-scroll .link-name')].map((el) => el.textContent),
      start: document.getElementById('start-btn').textContent.trim(),
    }));

    assert.match(state.badge, /Humble Bundle/);
    assert.match(state.hint, /Humble library/);
    assert.strictEqual(state.names.length, 6, `found: ${state.names.join(' | ')}`);
    assert.ok(state.names.includes('Neon Videos (EPUB) · 3.1 MB'), state.names.join(' | '));
    assert.ok(state.names.includes('Deep Space Almanac (CBR) · 55.0 MB'), state.names.join(' | '));
    assert.ok(!state.names.some((name) => name.includes('Bulk')), 'the bulk card was skipped');
    assert.match(state.start, /Download All/);

    await inPanel(panel, () => document.getElementById('start-btn').click());
    await waitUntilDone(panel, 6);

    assertDownloaded(downloadDir, HUMBLE_FILES);
    assert.strictEqual(served.size, 6, 'six files were fetched, no more');
  });
});

// A store page that was open before the extension was installed has never been
// hooked, and the panel used to turn that into a half-working page: it re-injected
// the scripts that answer a scan and left out the one that hands a file over, so the
// run was announced, every file failed with page-hook-missing, and nothing downloaded.
// The advertisement in the page's DOM is the only thing either side can see, so it is
// what this page is made to lack.
test('a page that does not advertise the hook is hooked again at scan and still downloads everything', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.humblebundle.com', '/unhooked'));
    await store.bringToFront();

    await scan(panel);
    await inPanel(panel, () => document.getElementById('start-btn').click());
    await waitUntilDone(panel, 6);

    assertDownloaded(downloadDir, HUMBLE_FILES);
    assert.strictEqual(
      await store.evaluate(() => document.documentElement.dataset.bbdHook),
      '1',
      'the page advertises the hook again after the scan'
    );
  });
});

test('a Fanatical order page opens its dropdowns and renames what they download', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.fanatical.com'));
    await store.bringToFront();

    await scan(panel);

    const state = await inPanel(panel, () => ({
      badge: document.getElementById('store-label').textContent.trim(),
      advice: document.getElementById('advice').textContent.trim(),
      names: [...document.querySelectorAll('#links-scroll .link-name')].map((el) => el.textContent),
      chips: [...document.querySelectorAll('#select-type-actions .type-chip')].map((el) => el.textContent),
      // What the page itself looks like once the extension has been through it:
      // no dropdown should be left hanging open.
      openDropdowns: [...document.querySelectorAll('.dropdown-toggle')].filter(
        (t) => t.getAttribute('aria-expanded') === 'true'
      ).length,
    }));

    assert.match(state.badge, /Fanatical/);
    assert.match(state.advice, /keep this tab open/i);
    assert.strictEqual(state.names.length, 6, `found: ${state.names.join(' | ')}`);
    assert.ok(state.names.includes('The Cimmerian Vol 1 (EPUB) · 10.1 MB'), state.names.join(' | '));
    assert.ok(state.names.includes('Island Tales (PDF) · 17.0 MB'), state.names.join(' | '));
    assert.strictEqual(state.chips.length, 5, `format chips: ${state.chips.join(' | ')}`);
    assert.strictEqual(state.openDropdowns, 0, 'no dropdown left open by the scan');

    // What this Chrome build cannot show is the run *finishing*: a download the
    // page itself starts is never finalised here — clicking the same fixture button
    // with no extension installed leaves the identical `.crdownload` behind — so the
    // queue sits at 0/6 whatever the extension does. The decision the extension makes
    // about a download it did not start is still observable, in Chrome's own records:
    // every file is being written under the name we chose.
    await inPanel(panel, () => document.getElementById('start-btn').click());

    const records = await waitForDownloadsToSettle('www.fanatical.com');
    const expectedByPath = new Map(Object.entries(FANATICAL_FILES).map(([name, file]) => [file, name]));
    for (const record of records) {
      assert.strictEqual(record.name, expectedByPath.get(record.path), `Chrome is writing ${record.name} for ${record.path}`);
    }
    // How many of the six get that far depends on how many downloads the queue has
    // in flight when none of them ever end, so the assertion is that every one of
    // them — however many that is, on the queue's first two files at least — is
    // named from the item rather than from the file Fanatical chose.
    assert.ok(records.length >= 2, `only ${records.length} download(s) started`);
    assert.notStrictEqual(new Set(records.map((record) => record.name.split('.').pop())).size, 1, 'one format only');

    // The "Downloading" list must show every file in flight. A Fanatical file has
    // no URL the engine knows, so a list keyed on the URL showed one row while the
    // header counted them all.
    const shown = await inPanel(panel, () => ({
      header: document.getElementById('active-files-title').textContent.trim(),
      rows: [...document.querySelectorAll('#active-files .active-file-name')].map((el) => el.textContent),
    }));
    assert.ok(shown.rows.length >= 2, `only ${shown.rows.length} of ${records.length} in-flight files is listed`);
    assert.strictEqual(new Set(shown.rows).size, shown.rows.length, 'each row names a different file');
    assert.strictEqual(shown.header, `Downloading ${shown.rows.length} files`, `header said "${shown.header}"`);

    // Nothing in this environment reaches the done screen, so stop the run as a user
    // would rather than leave four downloads hanging.
    await inPanel(panel, () => document.getElementById('cancel-btn').click());
  });
});

test('a DigiPhile library page opens each book menu and downloads the format it listed', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.digiphile.co'));
    await store.bringToFront();

    await scan(panel);

    const state = await inPanel(panel, () => ({
      badge: document.getElementById('store-label').textContent.trim(),
      hint: document.getElementById('scan-hint').textContent.trim(),
      advice: document.getElementById('advice').textContent.trim(),
      names: [...document.querySelectorAll('#links-scroll .link-name')].map((el) => el.textContent),
      // A scan has to cost no clicks. This store's per-format entries only exist
      // while a menu is open, so a menu open here is one the scan opened.
      openMenus: document.querySelectorAll('[role="menu"]').length,
    }));

    assert.match(state.badge, /DigiPhile/);
    assert.match(state.hint, /Book Library/);
    assert.match(state.advice, /page of books/i);
    assert.strictEqual(state.openMenus, 0, 'the scan opened a format menu');
    assert.strictEqual(state.names.length, 5, `found: ${state.names.join(' | ')}`);
    assert.ok(state.names.includes('The Birthgrave (EPUB) · 671.39 KB'), state.names.join(' | '));
    assert.ok(state.names.includes("Night's Master (PDF) · 1.2 MB"), state.names.join(' | '));
    // A book the store offers in one version is still one real file; nothing says
    // which format it is, so its label carries none.
    assert.ok(state.names.includes('The Book of the Damned'), state.names.join(' | '));
    assert.ok(
      !state.names.some((name) => /Sketchbook/.test(name)),
      'a card with nothing to download was listed'
    );
    assert.ok(
      !state.names.some((name) => /all formats/i.test(name)),
      'the store’s combined download was listed as a file'
    );

    await inPanel(panel, () => document.getElementById('start-btn').click());
    await waitUntilDone(panel, 5);

    assertDownloaded(downloadDir, DIGIPHILE_FILES);
    // Five files and no sixth archive: the combined entry sitting in one book's
    // menu was never clicked.
    assert.strictEqual(served.size, 5, `fetched ${[...served.keys()].join(', ')}`);

    const leftOpen = await inPanel(panel, () => document.querySelectorAll('[role="menu"]').length);
    assert.strictEqual(leftOpen, 0, 'a format menu was left open on the page');
  });
});

test('a DigiPhile Refunded tab offers nothing to download, and My Library offers it again', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.digiphile.co'));
    await store.bringToFront();

    await store.evaluate(() => document.getElementById('tab-refunded').click());
    await inPanel(panel, () => document.getElementById('scan-btn').click());

    // The books are on the page either way; knowing they were refunded is the
    // extension's job, and the honest answer is to list nothing rather than to
    // queue files the store will not hand over.
    await waitScanButton(panel, /Nothing found/);
    assert.ok(
      !(await inPanel(panel, () => document.getElementById('link-list').style.display !== 'none')),
      'the Refunded books were listed'
    );

    // The reading is about the tab, not a one-shot: back on My Library the same
    // page scans normally again.
    await store.evaluate(() => document.getElementById('tab-library').click());
    await scan(panel);
    assert.deepStrictEqual(
      await selectionState(panel),
      { total: 5, checked: 5, label: '⬇ Download All' },
      'My Library scans again after a Refunded scan found nothing'
    );
  });
});

test('a rescan or a start over brings back a list with everything selected', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    await store.goto(storeUrl('www.humblebundle.com'));
    await store.bringToFront();

    await scan(panel);
    assert.deepStrictEqual(await selectionState(panel), {
      total: 6, checked: 6, label: '⬇ Download All',
    }, 'a first scan selects everything');

    // A user trimming a shelf down to the few files they want…
    await uncheck(panel, [0, 1]);
    assert.strictEqual((await selectionState(panel)).label, '⬇ Download Selected (4)');

    // …and then scanning again: the deselection was about the previous scan, not
    // a standing preference, and the new scan may list the files in another order.
    await inPanel(panel, () => document.getElementById('rescan-btn').click());
    await waitList(panel);
    assert.deepStrictEqual(await selectionState(panel), {
      total: 6, checked: 6, label: '⬇ Download All',
    }, 'a rescan starts from everything selected again');

    // The same after a run ends: "Start over" means the next scan is a fresh list,
    // not one still carrying the last run's tick marks.
    await uncheck(panel, [2]);
    assert.strictEqual((await selectionState(panel)).label, '⬇ Download Selected (5)');
    await inPanel(panel, () => document.getElementById('start-btn').click());
    await waitUntilDone(panel, 5);

    await inPanel(panel, () => document.getElementById('restart-btn').click());
    await scan(panel);
    assert.deepStrictEqual(await selectionState(panel), {
      total: 6, checked: 6, label: '⬇ Download All',
    }, 'after Start over the next scan starts from everything selected');

    assert.strictEqual(readDir(downloadDir).length, 5, 'only the five selected files downloaded');
  });
});

test('a long shelf keeps the panel fitted: pinned actions, scrolling lists, no page scrollbar', async () => {
  resetDownloads();

  await withStorePanel(async ({ store, panel }) => {
    // The short, narrow end of a real side panel, where the overflow shows up.
    await panel.setViewportSize({ width: 320, height: 420 });
    await store.goto(storeUrl('www.humblebundle.com', '/long-shelf'));
    await store.bringToFront();

    await setMaxParallel(panel, MAX_PARALLEL_TEST);

    // Hold the file bodies back so the run stays in flight while the running screen
    // is measured, instead of racing a run of 42 tiny files.
    holdFileDownloads();
    try {
      await scan(panel);

      const pick = await panelMetrics(panel);
      assert.ok(!pick.pageScrolls, `the picking screen scrolls as a page: ${JSON.stringify(pick)}`);
      assert.ok(
        pick.startBottom !== null && pick.startBottom <= pick.viewport,
        `Download button below the fold: bottom ${pick.startBottom} of ${pick.viewport}`
      );
      assert.ok(pick.selectList.scroll > pick.selectList.client, 'the file list has nothing to scroll in its own region');

      await inPanel(panel, () => document.getElementById('start-btn').click());
      const first = await waitRunning(panel);

      assert.ok(!first.pageScrolls, `the running screen scrolls as a page: ${JSON.stringify(first)}`);
      assert.ok(
        first.cancelBottom !== null && first.cancelBottom <= first.viewport,
        `Cancel below the fold during a run: bottom ${first.cancelBottom} of ${first.viewport}`
      );
      assert.ok(first.progressList.scroll > first.progressList.client, 'the in-progress list has nothing to scroll in its own region');

      // The complaint was the panel "bumping up and down": the in-flight rows come and
      // go, and that must not move the footer or push anything out of the panel.
      const full = await waitActiveRowsPlateau(panel);
      assert.ok(full.activeRows >= 2, `only ${full.activeRows} in-flight rows appeared with parallelism set to ${MAX_PARALLEL_TEST}`);
      // The rows must be *shown*, not merely in the DOM: a block that squeezed them
      // into a sliver would keep the panel fitted and still hide what is downloading.
      assert.ok(
        full.firstActiveRow && full.bandRect && full.firstActiveRow.top >= full.bandRect.top - 1
          && full.firstActiveRow.bottom <= full.bandRect.bottom + 1,
        `the in-flight rows are not visible: row ${JSON.stringify(full.firstActiveRow)} inside ${JSON.stringify(full.bandRect)}`
      );
      assert.ok(!full.pageScrolls, `${full.activeRows} in-flight files make the page scroll: ${JSON.stringify(full)}`);
      assert.strictEqual(full.cancelBottom, first.cancelBottom, `Cancel moved as files came in: ${first.cancelBottom} → ${full.cancelBottom}`);

      // The reserved height is a promise about the whole run: it is the same with one
      // file in flight as with the most the browser runs at once.
      assert.strictEqual(full.band, first.band, `the in-flight band grew as files came in: ${first.band}px → ${full.band}px`);

      // A panel this short cannot afford six rows *and* a readable list, so the list
      // keeps its quarter of the panel and the band shows what fits, scrolling its own
      // rows. Its height still comes from the panel, never from how many files run.
      assert.ok(
        full.progressList.client >= Math.round(full.viewport * 0.25) - 2,
        `the file list was squeezed to ${full.progressList.client}px on a ${full.viewport}px panel`
      );
      assert.ok(full.band >= full.rowOuter, `the band shrank to ${full.band}px, under a whole row`);
      assert.ok(full.band < full.rowOuter * 6, `the band took ${full.band}px of a ${full.viewport}px panel, leaving the list nothing`);
      assert.ok(!full.areaScrolls, `the running screen scrolls itself: ${JSON.stringify(full)}`);

      // A tall enough panel reserves exactly six rows, and the file list stays
      // comfortable below it.
      await panel.setViewportSize({ width: 320, height: 780 });
      const tall = await panelMetrics(panel);
      assert.strictEqual(tall.band, tall.rowOuter * 6, `six rows need ${tall.rowOuter * 6}px; the band reserved ${tall.band}px`);
      assert.ok(
        tall.progressList.client >= Math.round(tall.viewport * 0.15),
        `the six-row band left the file list ${tall.progressList.client}px of ${tall.viewport}`
      );
      assert.ok(!tall.areaScrolls, `the running screen scrolls itself at ${tall.viewport}px: ${JSON.stringify(tall)}`);
      assert.ok(!tall.pageScrolls, `the panel scrolls as a page at ${tall.viewport}px: ${JSON.stringify(tall)}`);

      releaseFileDownloads();

      // And it must not shift while files finish either.
      const settling = [];
      for (let attempt = 0; attempt < 8; attempt++) {
        const sample = await panelMetrics(panel);
        if (sample.cancelBottom === null) break; // the run has ended; the screen moved on
        settling.push(sample.band);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.ok(settling.length >= 2, 'the run finished before the band could be sampled while files were finishing');
      assert.ok(
        settling.every((height) => height === settling[0]),
        `the in-flight band changed height as files finished: ${settling.join(' → ')}`
      );
    } finally {
      releaseFileDownloads();
    }

    await waitUntilDone(panel, LONG_SHELF_FILES);
    assert.ok(!(await panelMetrics(panel)).pageScrolls, 'the completion screen scrolls as a page');
    assertDownloaded(downloadDir, longShelfExpectedFiles());
  });
});

test('a page on an unsupported site is refused before anything is scanned', async () => {
  await withStorePanel(async ({ store, panel }) => {
    await store.goto(`http://127.0.0.1:${port}/`);
    await store.bringToFront();

    const state = await inPanel(panel, () => ({
      refused: document.getElementById('not-on-supported-site').style.display !== 'none',
      scan: document.getElementById('scan-area').style.display !== 'none',
      hosts: document.getElementById('supported-hosts').textContent.trim(),
      badge: document.getElementById('store-label').textContent.trim(),
    }));

    assert.ok(state.refused, 'the not-supported screen is shown');
    assert.ok(!state.scan, 'the scan step is hidden');
    assert.match(state.hosts, /humblebundle\.com/);
    assert.match(state.hosts, /fanatical\.com/);
    assert.match(state.hosts, /digiphile\.co/);
    assert.match(state.badge, /No supported store/);
  });
});

(async () => {
  const chrome = findChrome();
  console.log(`extension under test: ${EXTENSION_SRC}`);
  if (ONLY) console.log(`running only the tests whose name contains "${ONLY}"`);
  const server = await startServer();
  const built = buildTestExtension();

  downloadDir = path.join(BUILD, 'downloads');
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  const profileDir = path.join(BUILD, 'profile');
  fs.rmSync(profileDir, { recursive: true, force: true });
  writeProfilePreferences(profileDir, downloadDir);

  if (ONLY && tests.length === 0) {
    throw new Error(`BBD_TEST="${ONLY}" matched no test`);
  }

  context = await chromium.launchPersistentContext(profileDir, {
    executablePath: chrome,
    headless: true,
    args: [
      `--disable-extensions-except=${built}`,
      `--load-extension=${built}`,
      // The manifest's patterns are host-based, and match patterns ignore the
      // port, so the stores can be served locally on one port.
      `--host-resolver-rules=${HOSTS.map((host) => `MAP ${host} 127.0.0.1`).join(', ')}`,
      '--no-sandbox',
      '--disable-gpu',
      '--download-directory-for-tests',
      '--safebrowsing-disable-download-protection',
      '--disable-features=DownloadBubble,DownloadBubbleV2',
    ],
  });

  let failed = 0;
  try {
    extension = await extensionId(context);
    const browserCdp = await context.browser().newBrowserCDPSession();
    await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    for (const { name, fn } of tests) {
      try {
        await fn();
        console.log(`  ✓ ${name}`);
      } catch (error) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(error && error.stack ? error.stack : error);
        const said = await workerErrors();
        if (said.length) console.error(`    worker said: ${said.join('\n               ')}`);
        console.error(`    downloads: ${JSON.stringify(await workerDownloads(), null, 2)}`);
      }
    }
  } finally {
    await context.close();
    server.close();
  }

  if (failed) {
    console.error(`\n${tests.length - failed} of ${tests.length} browser tests passed.`);
    process.exit(1);
  }
  console.log(`\nAll ${tests.length} browser tests passed.`);
})();
