// Tests for the queue engine in background.js, with the chrome.* APIs stubbed.
//
// The stubs model the two things the real browser does that the engine is built
// around:
//
//   • a fake store page, so beginDownload() can hand back a URL (Humble) or start
//     a browser download itself (Fanatical) — including the ordering hazard where
//     the download appears before the message's response does;
//   • Chrome's filename behaviour while an onDeterminingFilename listener is
//     registered: the `filename` passed to downloads.download() is IGNORED and
//     whatever the listener suggests wins (crbug.com/1106297). Modelled here on
//     purpose, because it is the trap the engine works around — a download that
//     reaches the listener unlisted must fail a test.
//
// Run with: node test/engine.test.js

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const HUMBLE_URL = 'https://www.humblebundle.com/home/library/abc';
const FANATICAL_URL = 'https://www.fanatical.com/en/orders/42';

// ---------------------------------------------------------------------------
// fake browser state — survives a simulated service-worker restart
// ---------------------------------------------------------------------------

let downloads = new Map();
let sessionStore = {};
let localStore = {};

// per-worker registrations, reset on each simulated restart
let onChangedListeners = [];
let onCreatedListeners = [];
let onDeterminingFilenameListeners = [];
let storageListeners = [];
let connectListeners = [];
let timers = [];
let nextTimerId = 1;
let workerLogs = []; // what the worker printed; shown when a test fails

const quietConsole = {
  log: (...args) => workerLogs.push(['log', ...args]),
  warn: (...args) => workerLogs.push(['warn', ...args]),
  error: (...args) => workerLogs.push(['error', ...args]),
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function flush(rounds = 15) {
  for (let i = 0; i < rounds; i++) await settle();
}

function emit(listenerList, ...args) {
  for (const fn of [...listenerList]) fn(...args);
}

function fireIntervals() {
  for (const timer of timers.filter((t) => t.interval)) timer.fn();
}

// Fire the pending one-shot timers: how a test makes the 30-second click timeout
// happen without waiting for it.
function fireTimeouts() {
  for (const timer of [...timers.filter((t) => !t.interval)]) {
    timers = timers.filter((t) => t !== timer);
    timer.fn();
  }
}

function autoName(url) {
  try {
    return new URL(url).pathname.split('/').pop() || 'download';
  } catch {
    return 'download';
  }
}

let nextDownloadId = 1000;

function addDownload({ url, filename }) {
  const record = {
    id: nextDownloadId++,
    url,
    finalUrl: url,
    filename: filename || autoName(url),
    state: 'in_progress',
    bytesReceived: 0,
    totalBytes: 1024,
  };
  downloads.set(record.id, record);
  return record;
}

// Chrome decides a download's filename just after it reports the download: the
// extension's onCreated listener runs first, then onDeterminingFilename.
function determineFilename(record) {
  let suggestion = null;
  emit(onDeterminingFilenameListeners, { ...record }, (value) => {
    suggestion = value;
  });
  // With a listener registered it takes the decision over entirely: no filename
  // suggested means Chrome's own name, not the one downloads.download() asked for.
  record.filename = suggestion?.filename || autoName(record.url);
  return record;
}

// The extension-initiated path: onCreated, then the filename decision.
function startDownload({ url, filename }) {
  const record = addDownload({ url, filename });
  emit(onCreatedListeners, { ...record });
  return determineFilename(record);
}

function completeDownload(id) {
  const record = downloads.get(id);
  if (!record) throw new Error(`no download ${id}`);
  record.state = 'complete';
  emit(onChangedListeners, { id, state: { previous: 'in_progress', current: 'complete' } });
}

function downloadNamed(name) {
  const record = downloads.get(
    [...downloads.values()].find((d) => d.filename === name)?.id
  );
  if (!record) throw new Error(`no download named ${name} (have: ${filenames().join(', ')})`);
  return record;
}

function settleByName(name) {
  const record = [...downloads.values()].find((d) => d.state === 'in_progress' && d.filename === name);
  if (!record) throw new Error(`no in-flight download named ${name} (have: ${filenames().join(', ')})`);
  completeDownload(record.id);
  return record;
}

function completeAllInFlight() {
  for (const record of inFlightRecords()) completeDownload(record.id);
}

function inFlightRecords() {
  return [...downloads.values()].filter((d) => d.state === 'in_progress');
}

function filenames() {
  return [...downloads.values()].map((d) => d.filename).sort();
}

// ---------------------------------------------------------------------------
// the fake store page the engine drives
// ---------------------------------------------------------------------------

function makePage(overrides = {}) {
  return {
    tabId: 7,
    url: HUMBLE_URL,
    siteId: 'humble',
    mode: 'url', // 'url' hands a URL back; 'download' means the page downloads
    items: [],
    beginDelayTicks: 2,
    failWith: null,
    noDownloadFor: new Set(), // uids whose click produces nothing
    createdBeforeResponse: true,
    beginCalls: [],
    concurrentBegins: 0,
    maxConcurrentBegins: 0,
    ...overrides,
  };
}

let page = makePage();

function pageItems(count, { format = 'EPUB' } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    uid: `uid-${i}`,
    title: `Book ${String.fromCharCode(65 + i)}`,
    format,
    size: `${10 + i}.1 MB`,
  }));
}

function humblePage(items) {
  return makePage({ items });
}

function fanaticalPage(items, overrides = {}) {
  return makePage({
    url: FANATICAL_URL,
    siteId: 'fanatical',
    mode: 'download',
    items,
    ...overrides,
  });
}

const label = (index) => `Book ${String.fromCharCode(65 + index)} (EPUB)`;
const fileName = (index) => `${label(index)}.epub`;
const displayLabel = (index) => `${label(index)} · ${10 + index}.1 MB`;

function urlForItem(item) {
  return `https://cdn.humble.com/library/${item.uid}.epub`;
}

async function fakeSendMessage(tabId, message) {
  if (tabId !== page.tabId) throw new Error('chrome.tabs.ReceiverNotFound');

  if (message.action === 'getDownloadItems') return { items: page.items };

  if (message.action === 'beginDownload') {
    page.beginCalls.push(message.uid);
    page.concurrentBegins++;
    page.maxConcurrentBegins = Math.max(page.maxConcurrentBegins, page.concurrentBegins);
    try {
      for (let i = 0; i < page.beginDelayTicks; i++) await settle();
      if (page.failWith) return { ok: false, error: page.failWith };

      const item = page.items.find((it) => it.uid === message.uid);
      if (!item) return { ok: false, error: 'button-not-found' };

      if (page.mode === 'url') return { ok: true, url: urlForItem(item) };

      if (page.noDownloadFor.has(item.uid)) return { ok: true };

      // The store's own page starts the download. Emitting onCreated before the
      // response is the real ordering hazard: the engine must have claimed the
      // click already.
      const record = addDownload({
        url: `https://downloads.fanatical.com/files/${item.uid}.epub`,
        filename: 'fanatical-invented-this-name.epub',
      });
      if (!page.createdBeforeResponse) await settle();
      emit(onCreatedListeners, { ...record });
      await settle(); // Chrome decides the name just after reporting the download
      determineFilename(record);
      return { ok: true };
    } finally {
      page.concurrentBegins--;
    }
  }

  throw new Error(`unexpected message ${message.action}`);
}

// ---------------------------------------------------------------------------
// the worker
// ---------------------------------------------------------------------------

// Each simulated worker gets a generation. Once Chrome has torn one down, every
// API call it still has in flight stops answering — the faithful way to emulate
// an abandoned worker, whose pending continuations simply never run again.
let workerGeneration = 0;
function gated(generation, produce) {
  return (...args) => {
    if (generation !== workerGeneration) return new Promise(() => {});
    return produce(...args);
  };
}

function makeChrome(generation) {
  return {
    sidePanel: { setPanelBehavior: () => Promise.resolve() },
    downloads: {
      download: gated(generation, async ({ url, filename }) => startDownload({ url, filename }).id),
      search: gated(generation, async ({ id, url }) => {
        const out = [];
        for (const record of downloads.values()) {
          if (id !== undefined && record.id === id) out.push(record);
          else if (id === undefined && url && record.url === url) out.push(record);
        }
        return out;
      }),
      // Chrome's cancel is async: onChanged lands after the current work.
      cancel: gated(generation, (id) =>
        Promise.resolve().then(() => {
          const record = downloads.get(id);
          if (!record || record.state !== 'in_progress') return;
          record.state = 'interrupted';
          emit(onChangedListeners, {
            id,
            state: { previous: 'in_progress', current: 'interrupted' },
            interrupt: { current: 'canceled' },
          });
        })),
      onChanged: { addListener: (fn) => onChangedListeners.push(fn) },
      onCreated: { addListener: (fn) => onCreatedListeners.push(fn) },
      onDeterminingFilename: { addListener: (fn) => onDeterminingFilenameListeners.push(fn) },
    },
    storage: {
      session: {
        set: gated(generation, async (object) => Object.assign(sessionStore, object)),
        get: gated(generation, async (key) => ({ [key]: sessionStore[key] })),
      },
      local: {
        set: gated(generation, async (object) => {
          const changes = {};
          for (const [key, value] of Object.entries(object)) {
            changes[key] = { newValue: value };
            localStore[key] = value;
          }
          emit(storageListeners, changes, 'local');
        }),
        get: gated(generation, async (key) => ({ [key]: localStore[key] })),
      },
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
    runtime: { onConnect: { addListener: (fn) => connectListeners.push(fn) } },
    tabs: {
      get: gated(
        generation,
        async (tabId) => (tabId === page.tabId ? { id: page.tabId, url: page.url } : null)
      ),
      sendMessage: gated(generation, fakeSendMessage),
    },
  };
}

// Simulate a service-worker (re)start: listeners and timers are gone, downloads
// and storage survive.
function loadWorker() {
  workerGeneration++;
  timers = [];
  workerLogs = [];
  onChangedListeners = [];
  onCreatedListeners = [];
  onDeterminingFilenameListeners = [];
  storageListeners = [];
  connectListeners = [];

  const sandbox = {
    chrome: makeChrome(workerGeneration),
    console: quietConsole,
    URL,
    CSS: { escape: (value) => value },
    importScripts: (...files) => {
      for (const file of files) {
        vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
      }
    },
    setTimeout: (fn) => {
      const timer = { id: nextTimerId++, fn, interval: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
    setInterval: (fn) => {
      const timer = { id: nextTimerId++, fn, interval: true };
      timers.push(timer);
      return timer.id;
    },
    clearInterval: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), context, {
    filename: 'background.js',
  });
  return context;
}

function makePort() {
  const port = {
    name: 'sidepanel',
    messages: [],
    onMessage: { addListener: (fn) => (port.handle = fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (message) => port.messages.push(message),
  };
  connectListeners[0](port);
  return port;
}

// A clean browser, page, worker and panel.
async function startFresh({ page: pageOverrides = {}, local = {}, session = {} } = {}) {
  downloads = new Map();
  nextDownloadId = 1000;
  page = makePage(pageOverrides);
  sessionStore = { ...session };
  localStore = { ...local };
  const worker = loadWorker();
  const port = makePort();
  await flush();
  return { worker, port };
}

function startQueue(port, { count = page.items.length, siteId = page.siteId } = {}) {
  port.handle({
    action: 'startQueue',
    links: page.items.slice(0, count),
    tabId: page.tabId,
    siteId,
  });
}

function lastMessage(port) {
  return port.messages[port.messages.length - 1];
}
function activeTitles(port) {
  // Spread first: an array mapped from one the worker made belongs to the
  // worker's realm, which assert.deepStrictEqual treats as a different type.
  return [...lastMessage(port).active].map((file) => file.title).sort();
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('a url store downloads in parallel, named Title (FORMAT).ext', async () => {
  const { port } = await startFresh({ page: { items: pageItems(6) } });

  assert.strictEqual(lastMessage(port).status, 'idle');
  startQueue(port);
  await flush();

  let message = lastMessage(port);
  assert.strictEqual(inFlightRecords().length, 4, 'starts 4 of 6 by default');
  assert.strictEqual(message.status, 'downloading');
  assert.strictEqual(message.total, 6);
  assert.strictEqual(message.active.length, 4);
  assert.ok(message.active.every((file) => file.uid && file.url && file.title && 'bytesReceived' in file));
  assert.deepStrictEqual(filenames(), [fileName(0), fileName(1), fileName(2), fileName(3)]);

  settleByName(fileName(0));
  await flush();
  message = lastMessage(port);
  assert.strictEqual(message.done, 1);
  assert.deepStrictEqual([...message.completed], [displayLabel(0)]);
  assert.strictEqual(message.active.length, 4, 'the freed slot was refilled');
  assert.ok(message.active.some((file) => file.title.startsWith('Book E')), 'the fifth file started');

  for (const index of [1, 2, 3, 4, 5]) {
    settleByName(fileName(index));
    await flush();
  }
  message = lastMessage(port);
  assert.strictEqual(message.status, 'done');
  assert.strictEqual(message.done, 6);
  assert.strictEqual(message.active.length, 0);
});

test('the page is only ever asked to start one file at a time', async () => {
  const { port } = await startFresh({ page: { items: pageItems(9) } });

  startQueue(port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 4, 'four slots are busy');
  assert.strictEqual(page.maxConcurrentBegins, 1, 'never two page interactions at once');

  for (let round = 0; round < 3; round++) {
    completeAllInFlight();
    await flush();
  }
  assert.strictEqual(lastMessage(port).status, 'done');
  assert.strictEqual(page.maxConcurrentBegins, 1, 'still one at a time throughout the run');
});

test('a store that downloads itself has its files adopted and renamed', async () => {
  const { port } = await startFresh({ page: fanaticalPage(pageItems(5)) });

  startQueue(port);
  await flush();

  assert.strictEqual(inFlightRecords().length, 4, 'four adopted downloads in flight');
  assert.strictEqual(page.maxConcurrentBegins, 1, 'clicks stay one at a time');
  assert.deepStrictEqual(filenames(), [fileName(0), fileName(1), fileName(2), fileName(3)]);
  assert.ok(!filenames().includes('fanatical-invented-this-name.epub'), 'the store name was replaced');

  // The panel renders one row per in-flight file, so each has to be told apart
  // from the others. A store that downloads itself hands the engine no URL, so
  // whatever the panel is given to distinguish files with cannot be the URL.
  const active = lastMessage(port).active;
  assert.strictEqual(active.length, 4);
  assert.strictEqual(new Set(active.map((file) => file.uid)).size, 4, 'one identity per in-flight file');
  assert.ok(active.every((file) => file.uid && file.title), 'and both identities are present');

  for (let round = 0; round < 2; round++) {
    completeAllInFlight();
    await flush();
  }
  const message = lastMessage(port);
  assert.strictEqual(message.status, 'done');
  assert.strictEqual(message.done, 5);
  assert.strictEqual(downloads.size, 5, 'each click produced exactly one file');
});

test('adoption works when the download appears after the page replies', async () => {
  const items = pageItems(3);
  const { port } = await startFresh({
    page: fanaticalPage(items, { createdBeforeResponse: false }),
    local: { maxParallel: 3 },
  });

  startQueue(port);
  await flush();

  assert.strictEqual(inFlightRecords().length, 3);
  assert.deepStrictEqual(filenames(), [fileName(0), fileName(1), fileName(2)]);
});

test('a click that never produces a download times out and the queue carries on', async () => {
  const items = pageItems(2);
  const { port } = await startFresh({
    page: fanaticalPage(items, { noDownloadFor: new Set(['uid-0']) }),
    local: { maxParallel: 1 },
  });

  startQueue(port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 0, 'the first click produced nothing');

  fireTimeouts(); // the 30s wait for the page to act expires
  await flush();
  assert.strictEqual(lastMessage(port).done, 1, 'the timed-out file counted as handled');
  assert.ok(
    [...downloads.values()].every((record) => !record.url.includes('uid-0')),
    'nothing was downloaded for the file that never appeared'
  );

  completeAllInFlight();
  await flush();
  const message = lastMessage(port);
  // A file that could not be downloaded is counted as handled and the run still
  // finishes, exactly as both source extensions behaved.
  assert.strictEqual(message.status, 'done');
  assert.strictEqual(message.done, 2);
  assert.strictEqual(downloads.size, 1, 'only the second file was downloaded');
  assert.deepStrictEqual(filenames(), [fileName(1)]);
});

test('a page that reports a problem fails that file and moves on', async () => {
  const { port } = await startFresh({
    page: { items: pageItems(2), failWith: 'button-not-found' },
    local: { maxParallel: 1 },
  });

  startQueue(port);
  await flush();
  const message = lastMessage(port);
  assert.strictEqual(message.done, 2, 'both files were handled as failures');
  assert.strictEqual(message.status, 'done', 'failings do not stop or fail the run');
  assert.strictEqual(downloads.size, 0);
  assert.strictEqual(page.beginCalls.length, 2, 'each file was attempted once');
});

test('the queue will not click on in a tab that moved to the other store', async () => {
  const { port } = await startFresh({ page: humblePage(pageItems(6)) });

  startQueue(port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 4, 'two files are still queued');

  // The user navigates that tab to the other store while files are running.
  page.url = FANATICAL_URL;
  completeAllInFlight();
  await flush();

  const message = lastMessage(port);
  assert.strictEqual(message.done, 6, 'the rest were reported, not clicked');
  assert.strictEqual(downloads.size, 4, 'nothing was started off the wrong page');
});

test('cancel stops every download and counts nothing as done', async () => {
  const { port } = await startFresh({ page: humblePage(pageItems(6)) });

  startQueue(port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 4);

  port.handle({ action: 'cancelQueue' });
  await flush();

  const message = lastMessage(port);
  assert.strictEqual(message.status, 'cancelled');
  assert.strictEqual(message.done, 0, 'cancelled files are not counted as done');
  assert.strictEqual(inFlightRecords().length, 0);
  assert.strictEqual(downloads.size, 4);
});

test('a click already made when the user cancels has its file thrown away', async () => {
  const { port } = await startFresh({
    page: fanaticalPage(pageItems(2), { beginDelayTicks: 4 }),
    local: { maxParallel: 1 },
  });

  startQueue(port);
  port.handle({ action: 'cancelQueue' }); // while the click is still in flight
  await flush();

  assert.strictEqual(lastMessage(port).status, 'cancelled');
  assert.strictEqual(lastMessage(port).done, 0);
  assert.strictEqual(inFlightRecords().length, 0, 'the late download was cancelled too');
});

test('a mid-run limit change applies immediately, down then up', async () => {
  const { worker, port } = await startFresh({ page: humblePage(pageItems(8)) });

  startQueue(port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 4);

  await worker.chrome.storage.local.set({ maxParallel: 2 });
  await flush();
  assert.strictEqual(inFlightRecords().length, 4, 'in-flight files are not cancelled');
  settleByName(fileName(0));
  settleByName(fileName(1));
  await flush();
  assert.strictEqual(inFlightRecords().length, 2, 'no refill below the new limit');

  await worker.chrome.storage.local.set({ maxParallel: 6 });
  await flush();
  assert.strictEqual(inFlightRecords().length, 6, 'raising it starts more queued files');

  for (let round = 0; round < 3; round++) {
    completeAllInFlight();
    await flush();
  }
  assert.strictEqual(lastMessage(port).status, 'done');
  assert.strictEqual(lastMessage(port).done, 8);
});

test('a stored limit outside 1-6 is clamped', async () => {
  let started = await startFresh({ page: humblePage(pageItems(10)), local: { maxParallel: 99 } });
  startQueue(started.port);
  await flush(40); // 6 slots, and each page interaction is serialised
  assert.strictEqual(inFlightRecords().length, 6, '99 clamps to 6');

  started = await startFresh({ page: humblePage(pageItems(3)), local: { maxParallel: '0' } });
  startQueue(started.port);
  await flush();
  assert.strictEqual(inFlightRecords().length, 1, "'0' clamps to 1");
});

test('progress polling reports bytes for every in-flight file', async () => {
  const { port } = await startFresh({ page: humblePage(pageItems(2)), local: { maxParallel: 2 } });

  startQueue(port);
  await flush();
  for (const record of downloads.values()) record.bytesReceived = 512;
  fireIntervals();
  await flush();

  const message = lastMessage(port);
  assert.strictEqual(message.active.length, 2);
  assert.ok(message.active.every((file) => file.bytesReceived === 512));
});

test('a worker restart mid-run reconciles what finished while it slept', async () => {
  const items = pageItems(6);
  await startFresh({ page: humblePage(items), local: { maxParallel: 2 } });

  const runningPort = makePort();
  startQueue(runningPort);
  await flush();
  assert.strictEqual(inFlightRecords().length, 2, 'limit read from storage');

  // Chrome finished one file while the worker was asleep: its state changes and
  // no onChanged event ever reaches the extension.
  downloadNamed(fileName(0)).state = 'complete';

  loadWorker(); // Chrome restarted the worker
  const port = makePort();
  await flush();

  const message = lastMessage(port);
  assert.strictEqual(message.status, 'downloading', 'the run resumed');
  assert.strictEqual(message.done, 1, 'the finish while asleep was reconciled');
  assert.ok(message.completed.includes(displayLabel(0)));
  assert.strictEqual(inFlightRecords().length, 2, 'still limited to 2');
  assert.deepStrictEqual(activeTitles(port), [displayLabel(1), displayLabel(2)]);

  settleByName(fileName(1));
  await flush();
  assert.strictEqual(lastMessage(port).done, 2);
  assert.ok(
    lastMessage(port).active.some((file) => file.title.startsWith('Book D')),
    'the next queued file started'
  );
});

test('a restart re-queues a page-driven file whose download was never seen', async () => {
  const items = pageItems(3);
  page = fanaticalPage(items);

  // State of a worker that died mid-run: one file in flight, one whose click had
  // not produced a download yet, one still queued.
  downloads = new Map();
  nextDownloadId = 1000;
  localStore = { maxParallel: 3 };
  const running = addDownload({
    url: 'https://downloads.fanatical.com/files/uid-0.epub',
    filename: fileName(0),
  });
  sessionStore = {
    downloadQueueState: {
      queue: [items[2]],
      inFlight: [[running.id, { ...items[0], bytesReceived: 0, totalBytes: 1024 }]],
      starting: [items[1]],
      allItems: items,
      progress: { done: 0, total: 3, status: 'downloading', completed: [] },
      tabId: page.tabId,
      siteId: page.siteId,
    },
  };

  loadWorker();
  const port = makePort();
  await flush();

  const message = lastMessage(port);
  assert.strictEqual(message.status, 'downloading');
  assert.strictEqual(inFlightRecords().length, 3, 'the unclaimed file was clicked again');
  assert.strictEqual(message.done, 0, 'nothing was counted twice');
});

test('startQueue that races worker startup still uses the stored limit', async () => {
  const items = pageItems(4);
  downloads = new Map();
  nextDownloadId = 1000;
  sessionStore = {};
  localStore = { maxParallel: 1 };
  page = humblePage(items);

  loadWorker(); // no waiting for startup to finish
  const port = makePort();
  port.handle({ action: 'startQueue', links: items, tabId: page.tabId, siteId: page.siteId });
  await flush();

  assert.strictEqual(inFlightRecords().length, 1, 'the stored limit was applied anyway');
  for (let round = 0; round < 4; round++) {
    completeAllInFlight();
    await flush();
  }
  assert.strictEqual(lastMessage(port).status, 'done');
  assert.strictEqual(lastMessage(port).done, 4);
});

(async () => {
  let passed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      console.error(`  ✗ ${name}`);
      console.error(error && error.stack ? error.stack : error);
      for (const [level, ...args] of workerLogs) console.error(`    worker ${level}:`, ...args);
      console.error(`\n${passed} of ${tests.length} tests passed before failing.`);
      process.exit(1);
    }
  }
  console.log(`\nAll ${passed} engine tests passed.`);
})();
