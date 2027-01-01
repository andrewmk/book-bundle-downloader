// The queue engine: takes the file list the side panel selected, gets each file
// started through whichever store's adapter owns the page, and tracks the
// results — up to `maxParallel` files at a time.
//
// Two things make this more than a loop over chrome.downloads.download():
//
// 1. No store hands us a URL. Humble and DigiPhile invent a signed URL at click
//    time (captured by the MAIN-world hook) and Fanatical's page downloads the
//    file itself, so every file is started by making the page act, and what the
//    page gives back is either a URL to fetch or a download to adopt and rename.
// 2. MV3 service workers are killed by Chrome after ~30s idle, including
//    mid-download while waiting on a large file. Chrome re-wakes the worker for
//    genuine extension events like chrome.downloads.onChanged, so downloads
//    themselves — tracked natively by Chrome — keep going, but all in-memory
//    state here is wiped. So the queue and progress are persisted to session
//    storage and rebuilt on startup, and connected panels reconnect their ports.
//
// INVARIANT: at most one page interaction is in flight at a time. Every store
// needs it, for the same reason — a click's result has to be attributable to that
// click: Humble and DigiPhile to know which handover (a `window.open`, a link the
// page presses) was the signed URL of the file being started, Fanatical to know
// which new download its button
// caused. Downloads themselves stay parallel; only the *starting* is serial, via
// `withPageLock`.

importScripts(
  'lib/item.js',
  'lib/settings.js',
  'sites/registry.js',
  'sites/humble.js',
  'sites/fanatical.js',
  'sites/digiphile.js'
);

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error(error));

const { MAX_PARALLEL_KEY, DEFAULT_MAX_PARALLEL, MAX_PARALLEL_LIMIT, clampMaxParallel } = BBD.settings;

const POLL_INTERVAL_MS = 500;
// How long to wait for the page to turn a click into a download.
const CLICK_TIMEOUT_MS = 30000;

const STATE_KEY = 'downloadQueueState';

let maxParallel = DEFAULT_MAX_PARALLEL;

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get(MAX_PARALLEL_KEY);
    maxParallel = clampMaxParallel(stored[MAX_PARALLEL_KEY]);
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
}

// The Settings screen writes the new limit to local storage. React so the change
// applies without a reload — including to a run already in progress, where
// raising the limit starts more queued downloads immediately.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[MAX_PARALLEL_KEY]) return;
  const next = clampMaxParallel(changes[MAX_PARALLEL_KEY].newValue);
  if (next === maxParallel) return;
  maxParallel = next;
  console.log(`Simultaneous downloads set to ${next}`);
  if (isDownloading) advanceQueue();
});

// --- run state ---

let queue = []; // items waiting for a free download slot
let inFlight = new Map(); // chrome downloadId -> item being downloaded
let starting = new Set(); // items whose download is not registered yet (they hold a slot)
let allItems = []; // the full list for this run, for panels that (re)connect mid-run
let isDownloading = false; // true while anything is queued or in flight
let runTabId = null; // the store page the queue is driving
let runSiteId = null; // which store that page belongs to
let progress = { done: 0, total: 0, status: 'idle', completed: [] };
let pollTimer = null;

// A click we have made that has not produced a download yet. See armClick().
// Only stores whose own page starts the download (site.mode === 'download') can
// claim one, so a download the user caused elsewhere is never mistaken for ours.
let pendingClick = null;
let pageLock = Promise.resolve();

// downloadId-or-url -> the filename we want, for every download we started. Every
// file is named by the onDeterminingFilename listener below rather than by the
// `filename` passed to downloads.download() — docs/architecture.md, invariant 2.
const desiredNames = new Map();

// --- persistence ---

function serialisableItem(item) {
  const { button, ...rest } = item; // never present here, but keep it structured-cloneable
  return rest;
}

async function persistState() {
  try {
    await chrome.storage.session.set({
      [STATE_KEY]: {
        queue,
        inFlight: Array.from(inFlight.entries()),
        starting: [...starting].map(serialisableItem),
        allItems,
        progress,
        tabId: runTabId,
        siteId: runSiteId,
      },
    });
  } catch (error) {
    console.error('Failed to persist state:', error);
  }
}

async function restoreState() {
  try {
    const stored = await chrome.storage.session.get(STATE_KEY);
    const saved = stored?.[STATE_KEY];
    if (!saved) return;

    queue = saved.queue || [];
    allItems = saved.allItems || [];
    progress = saved.progress || progress;
    inFlight = new Map(saved.inFlight || []);
    starting = new Set(saved.starting || []);
    runTabId = saved.tabId ?? null;
    runSiteId = saved.siteId ?? null;
    isDownloading = false;

    const wasRunning =
      progress.status === 'queued' ||
      progress.status === 'downloading' ||
      progress.status === 'error';
    if (!wasRunning) return;

    // A download may have finished or failed while the worker was asleep, and we
    // may have missed the onChanged events that would have settled it, so ask
    // each in-flight download what its actual state is.
    const stillActive = new Map();
    for (const item of starting) {
      // Its start was still in flight when the worker died, so the download id
      // was never learned. If the page handed us a URL the download can be found
      // and adopted; a page-driven download that never reported an id cannot be,
      // so it goes back in the queue to be clicked again.
      const found = item.url ? await findDownloadByUrl(item.url) : null;
      if (found && found.state === 'complete') {
        markCompleted(item);
      } else if (found && found.state === 'interrupted') {
        markCompleted(item);
        progress.status = 'error';
      } else if (found) {
        stillActive.set(found.id, {
          ...serialisableItem(item),
          bytesReceived: found.bytesReceived,
          totalBytes: found.totalBytes,
        });
      } else {
        queue.unshift(item);
      }
    }
    starting.clear();

    for (const [id, item] of inFlight) {
      const found = await findDownloadById(id);
      if (!found || found.state === 'complete') {
        markCompleted(item);
      } else if (found.state === 'interrupted') {
        markCompleted(item);
        progress.status = 'error';
      } else {
        // Still running: carry its byte counters over so per-file progress keeps
        // updating; onChanged will settle it normally.
        stillActive.set(id, {
          ...item,
          bytesReceived: found.bytesReceived,
          totalBytes: found.totalBytes,
        });
      }
    }
    inFlight = stillActive;
    await persistState();

    if (queue.length > 0 || inFlight.size > 0) {
      isDownloading = true;
      if (inFlight.size > 0) startPolling();
      advanceQueue();
    } else if (wasRunning) {
      // Everything had already finished while the worker was asleep.
      finishRun();
    }
  } catch (error) {
    console.error('Failed to restore state:', error);
  }
}

async function findDownloadById(id) {
  try {
    const [item] = await chrome.downloads.search({ id });
    return item || null;
  } catch (error) {
    console.error('Failed to look up download:', error);
    return null;
  }
}

async function findDownloadByUrl(url) {
  try {
    const results = await chrome.downloads.search({ url });
    return (
      results.find((r) => r.state === 'in_progress' || r.state === 'complete') || null
    );
  } catch (error) {
    console.error('Failed to look up pending download:', error);
    return null;
  }
}

// Startup work that must finish before acting on panel messages: a start or
// cancel that raced a mid-restore state would otherwise apply a stale
// parallelism limit, or be clobbered by the restore.
const ready = (async () => {
  await loadSettings();
  await restoreState();
})();

// --- progress reporting ---

function buildProgressMessage() {
  const active = [];
  for (const item of inFlight.values()) {
    active.push({
      // `uid` is the item's own identity, present for every store. A URL cannot
      // serve: a store that downloads the file itself hands the engine no URL, and
      // the panel needs one row per in-flight file, not one per URL.
      uid: item.uid,
      title: BBD.displayTitle(item),
      url: item.url,
      bytesReceived: item.bytesReceived || 0,
      totalBytes: item.totalBytes || 0,
    });
  }
  return {
    type: 'progress',
    done: progress.done,
    total: progress.total,
    status: progress.status,
    siteId: runSiteId,
    active,
    completed: progress.completed.slice(),
    items: allItems,
  };
}

function broadcastProgress() {
  persistState();
  const message = buildProgressMessage();
  for (const port of panelPorts) {
    try {
      port.postMessage(message);
    } catch {
      // A panel that vanished between broadcasts; onDisconnect removes it.
    }
  }
}

function markCompleted(item) {
  progress.done++;
  progress.completed.push(BBD.displayTitle(item));
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(pollInFlight, POLL_INTERVAL_MS);
}

async function pollInFlight() {
  if (inFlight.size === 0) {
    stopPolling();
    return;
  }
  for (const [id, item] of [...inFlight]) {
    const found = await findDownloadById(id);
    // Running downloads report live byte counts; other states are settled by the
    // onChanged listener, not here.
    if (found && found.state === 'in_progress') {
      item.bytesReceived = found.bytesReceived;
      item.totalBytes = found.totalBytes; // 0/-1 when unknown (e.g. chunked response)
    }
  }
  broadcastProgress();
}

// --- starting one file, through the page ---

// Serialise page interaction: see the invariant at the top of this file.
function withPageLock(task) {
  const run = pageLock.then(task);
  pageLock = run.then(
    () => {},
    () => {}
  );
  return run;
}

// Record that a click is about to happen, so the download it causes can be
// attributed to it. The click happens inside the page while we wait for the
// message response, and the download can appear before that response arrives, so
// this is armed before the message is sent and its promise is what the starter
// waits on.
function armClick(item) {
  const click = { item, cancelled: false };
  click.promise = new Promise((resolve, reject) => {
    click.resolve = resolve;
    click.reject = reject;
  });
  // Nothing awaits the promise if the page turns out to hand back a URL, or if
  // the run is cancelled first; never let that surface as an unhandled rejection.
  click.promise.catch(() => {});
  click.timer = setTimeout(() => {
    if (pendingClick === click) pendingClick = null;
    click.reject(new Error('download-did-not-start'));
  }, CLICK_TIMEOUT_MS);
  pendingClick = click;
  return click;
}

function settleClick(click, downloadId, error) {
  if (pendingClick === click) pendingClick = null;
  clearTimeout(click.timer);
  if (error) click.reject(error);
  else click.resolve(downloadId);
}

// Make the page start this file's download, and return either the URL to fetch
// or the id of the download the page started.
async function beginViaPage(item) {
  const tab = await requireRunTab();
  // Only watch for a new download when this store's page is the one that
  // downloads, otherwise an unrelated download would be adopted and renamed.
  const click = BBD.siteForId(runSiteId)?.mode === 'download' ? armClick(item) : null;

  let response;
  try {
    response = await chrome.tabs.sendMessage(tab.id, { action: 'beginDownload', uid: item.uid });
  } catch (error) {
    if (click) settleClick(click, null, error);
    throw error;
  }
  if (!response || response.ok !== true) {
    const error = new Error(response?.error || 'page-did-not-respond');
    if (click) settleClick(click, null, error);
    throw error;
  }

  if (response.url) {
    if (click) settleClick(click, null); // the page handed us the file instead
    return { url: response.url };
  }

  if (!click) throw new Error('page-started-nothing');
  return { downloadId: await click.promise };
}

// The page must still be there, and still be the same store the run started on —
// the user can navigate the tab anywhere while a queue is running.
async function requireRunTab() {
  if (runTabId === null) throw new Error('no-source-tab');
  const tab = await chrome.tabs.get(runTabId).catch(() => null);
  if (!tab || !BBD.isSameStore(runSiteId, tab.url)) throw new Error('source-tab-unavailable');
  return tab;
}

// --- queue management ---

// Fill every free slot. Called when a run starts, whenever a download settles
// (freeing a slot), and when the parallelism limit goes up mid-run. `starting`
// counts as busy too: a slot is held from the moment a file is picked up until
// its download is registered or has failed, so a run can never be declared
// finished while a start is still pending.
function advanceQueue() {
  if (!isDownloading) return;

  while (inFlight.size + starting.size < maxParallel && queue.length > 0) {
    const item = queue.shift();
    starting.add(item);
    startDownload(item);
  }

  if (queue.length === 0 && inFlight.size === 0 && starting.size === 0) finishRun();
}

function finishRun() {
  isDownloading = false;
  progress.status = 'done';
  stopPolling();
  desiredNames.clear();
  broadcastProgress();
}

async function startDownload(item) {
  progress.status = 'downloading';
  try {
    const begun = await withPageLock(() => beginViaPage(item));
    starting.delete(item);

    let downloadId = begun.downloadId;
    if (begun.url) {
      item.url = begun.url;
      const filename = BBD.filenameFor(item, begun.url);
      // Keyed by URL as well as by id, because the download can reach
      // onDeterminingFilename before this call resolves.
      desiredNames.set(begun.url, filename);
      downloadId = await chrome.downloads.download({
        url: begun.url,
        filename,
        saveAs: false,
        conflictAction: 'uniquify',
      });
      desiredNames.set(String(downloadId), filename);
    }

    // The run may have been cancelled while the page was working; don't
    // resurrect it with a fresh download.
    if (!isDownloading) {
      if (downloadId !== undefined) chrome.downloads.cancel(downloadId).catch(() => {});
      return;
    }

    inFlight.set(downloadId, { ...serialisableItem(item), bytesReceived: 0, totalBytes: 0 });
    await persistState();
    startPolling();
    broadcastProgress();
  } catch (error) {
    starting.delete(item);
    if (!isDownloading) return; // cancelled while in flight — nothing to report
    console.error(`Could not download ${BBD.displayTitle(item)}:`, error);
    markCompleted(item);
    progress.status = 'error';
    broadcastProgress();
    advanceQueue();
  }
}

// Settle a finished or failed download: update the counters, then fill the freed
// slot. Guarded so a download can never be counted twice.
function settleDownload(downloadId, completed) {
  if (!inFlight.has(downloadId)) return;
  const item = inFlight.get(downloadId);
  inFlight.delete(downloadId);
  desiredNames.delete(String(downloadId));
  if (item.url) desiredNames.delete(item.url);

  markCompleted(item);
  progress.status = completed ? 'downloading' : 'error';
  if (!completed) console.warn('Download interrupted:', BBD.displayTitle(item));

  broadcastProgress();
  advanceQueue();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!inFlight.has(delta.id)) return;
  const state = delta.state?.current;
  if (state === 'complete') settleDownload(delta.id, true);
  else if (state === 'interrupted') settleDownload(delta.id, false);
});

// A page-driven download: the click that caused it is still unclaimed, so this
// download is ours. Renaming it is what `desiredNames` is for.
chrome.downloads.onCreated.addListener((download) => {
  const click = pendingClick;
  if (!click) return;

  if (click.cancelled) {
    // The user cancelled after we clicked; throw away the file it caused.
    settleClick(click, null, new Error('cancelled'));
    chrome.downloads.cancel(download.id).catch(() => {});
    return;
  }

  desiredNames.set(String(download.id), BBD.filenameFor(click.item, download.filename || download.url));
  settleClick(click, download.id, null);
});

// Chrome hands every download's filename to this listener while it is registered,
// so the extension's own downloads must be named here — see the note on
// `desiredNames` and docs/architecture.md, invariant 2.
chrome.downloads.onDeterminingFilename.addListener((download, suggest) => {
  const name =
    desiredNames.get(String(download.id)) ||
    desiredNames.get(download.url) ||
    desiredNames.get(download.finalUrl);
  if (name) {
    // Both keys are dropped by settleDownload, since for a download we started
    // ourselves this can fire before the download id is known.
    suggest({ filename: name, conflictAction: 'uniquify' });
  } else {
    suggest(); // not a file we asked for — leave Chrome's own suggestion alone
  }
});

// --- side panel connections ---

const panelPorts = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;
  panelPorts.add(port);
  port.postMessage(buildProgressMessage());

  port.onMessage.addListener(async (message) => {
    await ready;

    if (message.action === 'startQueue') {
      stopPolling();
      queue = (message.links || []).map(serialisableItem);
      allItems = queue.slice();
      runTabId = message.tabId ?? null;
      runSiteId = message.siteId ?? null;
      inFlight = new Map();
      starting = new Set();
      desiredNames.clear();
      progress = { done: 0, total: queue.length, status: 'queued', completed: [] };
      isDownloading = true;
      broadcastProgress();
      advanceQueue();
    } else if (message.action === 'cancelQueue') {
      isDownloading = false;
      queue = [];
      runTabId = null;
      stopPolling();
      // A click already made may still produce a download: keep it claimed so it
      // gets cancelled rather than left to land unannounced.
      if (pendingClick) {
        pendingClick.cancelled = true;
        pendingClick.reject(new Error('cancelled'));
      }
      for (const id of [...inFlight.keys()]) {
        chrome.downloads.cancel(id).catch(() => {});
      }
      inFlight = new Map();
      starting.clear();
      desiredNames.clear();
      progress.status = 'cancelled';
      broadcastProgress();
    } else if (message.action === 'getProgress') {
      port.postMessage(buildProgressMessage());
    } else if (message.action === 'acknowledgeDone') {
      // The user dismissed the done/cancelled screen ("Start over"). Go back to
      // idle so this terminal status does not keep reappearing on later
      // reconnects (new panel, service-worker restart).
      if (progress.status === 'done' || progress.status === 'cancelled') {
        stopPolling();
        queue = [];
        allItems = [];
        runTabId = null;
        runSiteId = null;
        inFlight = new Map();
        starting.clear();
        desiredNames.clear();
        isDownloading = false;
        progress = { done: 0, total: 0, status: 'idle', completed: [] };
        broadcastProgress();
      }
    }
  });

  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
  });
});
