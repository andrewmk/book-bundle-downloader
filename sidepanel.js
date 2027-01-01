// The side panel: scan the current page, let the user pick files, then show what
// the queue engine in background.js is doing. Nothing here is store-specific —
// the store is detected from the active tab's URL through the same registry the
// content scripts use, and the copy that differs per store (the hint under the
// scan button, the extra advice) comes from that store's adapter.

let port = null;
let foundItems = []; // files in page-scan order, never mutated
let isQueueActive = false; // true while a queue is running or queued
let sortMode = 'page'; // 'page' | 'alphabetical'
let scanTabId = null; // the tab the files were scanned from (where the page lives)
let scanStore = null; // the store that page belongs to
let runStoreId = null; // the store the running queue belongs to

const notOnSupportedSite = document.getElementById('not-on-supported-site');
const storeLabel = document.getElementById('store-label');
const scanArea = document.getElementById('scan-area');
const scanHint = document.getElementById('scan-hint');
const adviceLine = document.getElementById('advice');
const linkList = document.getElementById('link-list');
const progressArea = document.getElementById('progress-area');
const doneArea = document.getElementById('done-area');

const scanBtn = document.getElementById('scan-btn');
const startBtn = document.getElementById('start-btn');
const rescanBtn = document.getElementById('rescan-btn');
const cancelBtn = document.getElementById('cancel-btn');
const restartBtn = document.getElementById('restart-btn');
const selectAllBtn = document.getElementById('select-all-btn');
const selectNoneBtn = document.getElementById('select-none-btn');
const selectTypeActions = document.getElementById('select-type-actions');
const sortToggleBtn = document.getElementById('sort-toggle-btn');

const linksScroll = document.getElementById('links-scroll');
const progressLinksScroll = document.getElementById('progress-links-scroll');
const linkCount = document.getElementById('link-count');
const progressBar = document.getElementById('progress-bar');
const progressFraction = document.getElementById('progress-fraction');
const activeFilesTitle = document.getElementById('active-files-title');
const activeFiles = document.getElementById('active-files');

const mainView = document.getElementById('main-view');
const settingsView = document.getElementById('settings-view');
const settingsBtn = document.getElementById('settings-btn');
const backBtn = document.getElementById('back-btn');
const maxParallelInput = document.getElementById('max-parallel-input');

// The manifest is the authority on which files make a page talk to us, so the manual
// re-injection below can never drift from what gets injected normally. Every group has
// to be there, worlds included: re-injecting only the one that answers a scan leaves a
// page that can be listed but never emptied, because the group running in the page's
// own world is the one that hands a file's address over.
const CONTENT_SCRIPT_GROUPS = (chrome.runtime.getManifest().content_scripts || []).map(
  (group) => ({ files: group.js, world: group.world || 'ISOLATED' })
);
const PAGE_WORLD_GROUPS = CONTENT_SCRIPT_GROUPS.filter((group) => group.world === 'MAIN');

function injectGroups(tabId, groups) {
  return Promise.all(
    groups.map((group) =>
      chrome.scripting.executeScript({
        target: { tabId },
        files: group.files,
        world: group.world,
        injectImmediately: true,
      })
    )
  );
}

function show(el) { el.style.display = ''; }
function hide(el) { el.style.display = 'none'; }

document.getElementById('supported-hosts').textContent = BBD.supportedHosts();

// The running screen reserves a row for every file that can download at once, and the
// number of rows comes from the same constant the settings offer, not from the CSS.
document.documentElement.style.setProperty('--max-parallel', String(BBD.settings.MAX_PARALLEL_LIMIT));

// --- connection to the queue engine ---

function connectPort() {
  port = chrome.runtime.connect({ name: 'sidepanel' });
  port.onMessage.addListener(handleProgress);
  port.onDisconnect.addListener(() => {
    port = null;
    // Chrome tears the service worker down and restarts it (e.g. during a long
    // download), which drops this port. Reconnect so the panel picks the live
    // state back up instead of going stale.
    setTimeout(connectPort, 250);
  });
  port.postMessage({ action: 'getProgress' });
}

function handleProgress(msg) {
  if (msg.type !== 'progress') return;

  if (msg.status === 'idle') {
    isQueueActive = false;
    runStoreId = null;
    renderStoreLabel();
    return;
  }

  if (msg.status === 'queued') {
    isQueueActive = true;
    runStoreId = msg.siteId ?? runStoreId;
    renderStoreLabel();
    return;
  }

  if (msg.status === 'downloading' || msg.status === 'error') {
    isQueueActive = true;
    runStoreId = msg.siteId ?? runStoreId;
    renderStoreLabel();
    hide(scanArea); hide(doneArea); hide(linkList);
    show(progressArea);

    // A panel that wasn't around when the run started (opened mid-download, or
    // the service worker restarted) never got a list to build the dots from —
    // or it's showing a stale list from an earlier run. Rebuild whenever the
    // run's signature doesn't match what's on screen.
    if (msg.items && msg.items.length) {
      const signature = msg.items.map(BBD.displayTitle).join('|');
      if (progressLinksScroll.dataset.signature !== signature) {
        renderProgressList(msg.items);
      }
    }

    const pct = msg.total > 0 ? (msg.done / msg.total) * 100 : 0;
    progressBar.style.width = pct + '%';
    progressFraction.textContent = `${msg.done} / ${msg.total}`;

    renderActiveFiles(msg.active || []);
    updateDots(msg);
    return;
  }

  if (msg.status === 'done' || msg.status === 'cancelled') {
    isQueueActive = false;
    hide(scanArea); hide(progressArea);
    show(doneArea);
    clearActiveFiles();
    doneArea.querySelector('.status-done').textContent = msg.status === 'cancelled'
      ? '⚠️ Downloads cancelled.'
      : '✅ All downloads complete!';
  }
}

// --- in-flight files ---

// One row per running download, kept in step with the `active` array of each
// progress message (rows appear and disappear as downloads start and finish).
// Keyed by the item's uid: that is unique per file in a run, whereas the URL is
// not even present for a store that starts the download itself — keying by URL
// showed one row for four in-flight files.
const activeFileRows = new Map();

function renderActiveFiles(active) {
  activeFilesTitle.textContent =
    active.length === 1 ? 'Downloading' : `Downloading ${active.length} files`;

  const activeIds = new Set();
  for (const file of active) {
    activeIds.add(file.uid);
    let row = activeFileRows.get(file.uid);
    if (!row) {
      row = buildActiveFileRow(file.title);
      activeFiles.appendChild(row);
      activeFileRows.set(file.uid, row);
    }
    updateActiveFileRow(row, file);
  }
  for (const [uid, row] of [...activeFileRows]) {
    if (!activeIds.has(uid)) {
      row.remove();
      activeFileRows.delete(uid);
    }
  }
}

function buildActiveFileRow(title) {
  const row = document.createElement('div');
  row.className = 'active-file';

  const name = document.createElement('div');
  name.className = 'active-file-name';
  name.textContent = title;
  name.title = title;

  const track = document.createElement('div');
  track.className = 'progress-bar-track';
  const fill = document.createElement('div');
  fill.className = 'progress-bar-fill file-progress-bar-fill active-file-bar';
  track.appendChild(fill);

  const meta = document.createElement('div');
  meta.className = 'active-file-meta';

  row.appendChild(name);
  row.appendChild(track);
  row.appendChild(meta);
  return row;
}

function updateActiveFileRow(row, file) {
  const received = file.bytesReceived || 0;
  const total = file.totalBytes || 0;
  const fill = row.querySelector('.active-file-bar');
  const meta = row.querySelector('.active-file-meta');

  if (total > 0) {
    const pct = Math.min(100, (received / total) * 100);
    fill.style.width = pct + '%';
    meta.textContent = `${Math.floor(pct)}% · ${formatBytes(received)} / ${formatBytes(total)}`;
  } else {
    // No content length reported (or not started yet) — show what has arrived
    // without pretending to know a percentage.
    fill.style.width = received > 0 ? '100%' : '0%';
    meta.textContent = received > 0 ? formatBytes(received) : 'Starting…';
  }
}

function clearActiveFiles() {
  activeFileRows.clear();
  activeFiles.innerHTML = '';
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// --- the progress dot list ---

function updateDots(msg) {
  // Only the progress-step list has dots; the scan-step list uses checkboxes and
  // is hidden once downloading starts. Parallel downloads finish out of order,
  // so dots follow the completed/active label sets, never list position.
  const items = progressLinksScroll.querySelectorAll('.link-item');
  const completed = new Set(msg.completed || []);
  const active = new Set((msg.active || []).map((file) => file.title));
  let activeItem = null;

  items.forEach((item) => {
    const dot = item.querySelector('.link-dot');
    if (!dot) return;
    const name = item.dataset.name;
    dot.className = 'link-dot';
    if (completed.has(name)) {
      dot.classList.add('done');
    } else if (active.has(name)) {
      dot.classList.add('active');
      if (!activeItem) activeItem = item;
    }
  });

  if (activeItem && progressLinksScroll.offsetParent !== null) {
    activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function renderProgressList(items) {
  // Static (checkbox-free) dot list shown once downloads start.
  progressLinksScroll.dataset.signature = items.map(BBD.displayTitle).join('|');
  progressLinksScroll.innerHTML = items
    .map((item) => {
      const label = escHtml(BBD.displayTitle(item));
      return `<div class="link-item" data-name="${label}"><div class="link-dot"></div><div class="link-name" title="${label}">${label}</div></div>`;
    })
    .join('');
}

function escHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- the pick-your-files list ---

function getOrderedItems() {
  if (sortMode !== 'alphabetical') return foundItems;
  return [...foundItems].sort((a, b) =>
    BBD.displayTitle(a).localeCompare(BBD.displayTitle(b), undefined, { sensitivity: 'base' })
  );
}

// Re-render the checklist. `keepSelection` is for a re-render of the same scan —
// sorting — where disturbing what the user ticked would be rude. A new scan never
// keeps it: a deselection was a decision about that scan's files, and the ticks are
// keyed by position in the scan, which the next scan need not agree with.
function renderItems({ keepSelection = false } = {}) {
  const items = getOrderedItems();

  const checkedIndexes = new Set();
  if (keepSelection) {
    linksScroll.querySelectorAll('.link-check').forEach((cb) => {
      if (cb.checked) checkedIndexes.add(Number(cb.dataset.index));
    });
  }

  // data-index is the position in foundItems — the original scan order, not the
  // possibly re-sorted display order — so a selection stays tied to its file.
  linksScroll.innerHTML = items
    .map((item) => {
      const index = foundItems.indexOf(item);
      const label = escHtml(BBD.displayTitle(item));
      const checked = keepSelection ? checkedIndexes.has(index) : true;
      return `<label class="link-item" data-name="${label}">
        <input type="checkbox" class="link-check" data-index="${index}" ${checked ? 'checked' : ''}>
        <div class="link-name" title="${label}">${label}</div>
      </label>`;
    })
    .join('');
  linksScroll.querySelectorAll('.link-check').forEach((cb) => {
    cb.addEventListener('change', updateSelectionUI);
  });

  renderTypeChips(items);
  updateSelectionUI();
}

function renderTypeChips(items) {
  // One chip per file format present in this scan, so the filter row always
  // matches what this bundle actually offers (PDF, EPUB, MOBI, CBZ, CBR…)
  // instead of a hardcoded list.
  const counts = new Map();
  items.forEach((item) => {
    const format = BBD.formatLabel(item) || 'Other';
    counts.set(format, (counts.get(format) || 0) + 1);
  });

  if (counts.size <= 1) {
    selectTypeActions.innerHTML = ''; // nothing to filter when it's all one format
    return;
  }

  selectTypeActions.innerHTML = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([format, count]) => `<button class="type-chip" data-ext="${escHtml(format)}">${escHtml(format)} (${count})</button>`)
    .join('');

  selectTypeActions.querySelectorAll('.type-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const format = chip.dataset.ext;
      linksScroll.querySelectorAll('.link-check').forEach((cb) => {
        const item = foundItems[Number(cb.dataset.index)];
        cb.checked = (BBD.formatLabel(item) || 'Other') === format;
      });
      updateSelectionUI();
    });
  });
}

function getSelectedItems() {
  // Checkboxes can be in a different order than foundItems when sorting is on,
  // so selection is looked up by data-index. Downloads still go in display order.
  const selectedIndexes = new Set();
  linksScroll.querySelectorAll('.link-check').forEach((cb) => {
    if (cb.checked) selectedIndexes.add(Number(cb.dataset.index));
  });
  return getOrderedItems().filter((item) => selectedIndexes.has(foundItems.indexOf(item)));
}

function updateSelectionUI() {
  const selected = getSelectedItems();
  linkCount.textContent = `${selected.length} / ${foundItems.length}`;
  startBtn.disabled = selected.length === 0;
  startBtn.textContent = selected.length === foundItems.length
    ? '⬇ Download All'
    : `⬇ Download Selected (${selected.length})`;
}

// --- store detection ---

function renderStoreLabel() {
  const store = BBD.siteForId(isQueueActive ? runStoreId : scanStore?.id);
  storeLabel.innerHTML = store
    ? `Detected: <span class="site-badge">${escHtml(store.name)}</span>`
    : 'No supported store detected';
}

// The parts of the panel whose wording or behaviour belongs to a store.
function applyStoreCopy(store) {
  scanHint.textContent = store ? store.scanHint : '';
  adviceLine.textContent = store?.advice || '';
  if (store?.advice) show(adviceLine); else hide(adviceLine);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function scanPage() {
  const tab = await getActiveTab();
  const store = BBD.detect(tab?.url || '');
  if (!store) {
    hide(scanArea);
    show(notOnSupportedSite);
    return;
  }

  scanBtn.disabled = true;
  scanBtn.textContent = '⏳ Scanning...';

  // Only a store whose file addresses are invented in page JS needs the page hooked;
  // a store that starts the download itself needs nothing from the page's world.
  const needsHook = store.mode === 'url';
  let results;
  let unhooked = false;
  try {
    results = await requestScan(tab.id, needsHook);
    unhooked = needsHook && results?.pageHook === false;
  } finally {
    scanBtn.disabled = false;
    scanBtn.textContent = '🔍 Scan for Files';
  }

  if (unhooked) {
    // Re-injecting could not put the hook in, so the files listed here could not be
    // started. Say that instead of offering a queue whose every file would fail.
    scanBtn.textContent = '⚠️ Reload this page, then scan';
    return;
  }

  foundItems = BBD.dedupe(results?.items || []);

  scanTabId = tab.id;
  scanStore = store;

  if (foundItems.length === 0) {
    scanBtn.textContent = '⚠️ Nothing found — try rescan';
    return;
  }

  renderItems();
  hide(scanArea);
  show(linkList);
}

// Ask the page what it offers. `needsHook` is whether this store's files can only be
// obtained through the page's own world, which decides how far the repairs below go.
async function requestScan(tabId, needsHook) {
  let results;
  try {
    results = await askPage(tabId);
  } catch (error) {
    // The page was open before the extension was installed or reloaded, so nothing is
    // listening in it yet: inject everything the manifest declares and ask again.
    await injectGroups(tabId, CONTENT_SCRIPT_GROUPS);
    results = await askPage(tabId);
  }

  // A page that answers but cannot hand a file over is the same state by a different
  // route — the group that runs in the page's world never got in. Inject that group
  // and ask once more; the panel only refuses the scan if it is still missing.
  if (needsHook && results?.pageHook === false) {
    await injectGroups(tabId, PAGE_WORLD_GROUPS).catch(() => {});
    results = await askPage(tabId);
  }

  return results;
}

function askPage(tabId) {
  return chrome.tabs.sendMessage(tabId, { action: 'getDownloadItems' });
}

scanBtn.addEventListener('click', scanPage);

rescanBtn.addEventListener('click', () => {
  hide(linkList);
  show(scanArea);
  scanPage();
});

selectAllBtn.addEventListener('click', () => {
  linksScroll.querySelectorAll('.link-check').forEach((cb) => (cb.checked = true));
  updateSelectionUI();
});

selectNoneBtn.addEventListener('click', () => {
  linksScroll.querySelectorAll('.link-check').forEach((cb) => (cb.checked = false));
  updateSelectionUI();
});

function updateSortToggleLabel() {
  sortToggleBtn.textContent = sortMode === 'alphabetical' ? 'Sort: A–Z' : 'Sort: Page order';
}

sortToggleBtn.addEventListener('click', () => {
  sortMode = sortMode === 'alphabetical' ? 'page' : 'alphabetical';
  updateSortToggleLabel();
  chrome.storage.local.set({ sortMode });
  if (foundItems.length) renderItems({ keepSelection: true });
});

// Restore the user's preferred sort order before the first scan.
chrome.storage.local.get('sortMode', (data) => {
  if (data.sortMode === 'alphabetical' || data.sortMode === 'page') {
    sortMode = data.sortMode;
    updateSortToggleLabel();
  }
});

startBtn.addEventListener('click', () => {
  const selected = getSelectedItems();
  if (selected.length === 0 || !scanStore) return;

  if (!port) connectPort();
  renderProgressList(selected);
  clearActiveFiles();
  // tabId is where the queue drives its clicks; siteId is the store to drive.
  port.postMessage({
    action: 'startQueue',
    links: selected,
    tabId: scanTabId,
    siteId: scanStore.id,
  });
  show(progressArea);
  progressBar.style.width = '0%';
  progressFraction.textContent = `0 / ${selected.length}`;
  activeFilesTitle.textContent = 'Downloading';
});

cancelBtn.addEventListener('click', () => {
  if (port) port.postMessage({ action: 'cancelQueue' });
});

restartBtn.addEventListener('click', () => {
  hide(doneArea); hide(progressArea);
  foundItems = [];
  linksScroll.innerHTML = ''; // no checklist to carry into the next scan
  show(scanArea);
  scanBtn.textContent = '🔍 Scan for Files';
  if (port) port.postMessage({ action: 'acknowledgeDone' });
});

function refreshStoreState(tab) {
  // Never touch the UI while a queue is running or queued — switching tabs, even
  // away to another store, must not interrupt it or change what's on screen.
  if (isQueueActive) return;

  const store = BBD.detect(tab?.url || '');
  scanStore = store;
  renderStoreLabel();
  applyStoreCopy(store);

  // Only the initial scan step reacts to tab changes; leave a file list or the
  // done screen alone.
  const inScanStep = scanArea.style.display !== 'none' || notOnSupportedSite.style.display !== 'none';
  if (!inScanStep) return;

  if (store) {
    hide(notOnSupportedSite);
    show(scanArea);
  } else {
    hide(scanArea);
    show(notOnSupportedSite);
  }
}

// On open, connect and find out whether a download is already running before
// touching the UI based on the active tab, so the tab-based check can't run
// before we know a queue is active.
connectPort();
port.onMessage.addListener(function initialSync(msg) {
  if (msg.type !== 'progress') return;
  port.onMessage.removeListener(initialSync);
  getActiveTab().then(refreshStoreState);
});

// The panel stays open across tab switches and navigation, so keep the detected
// store live instead of checking only once.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then(refreshStoreState).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  getActiveTab().then((activeTab) => {
    if (activeTab && activeTab.id === tabId) refreshStoreState(tab);
  });
});

/* ---------------- settings ---------------- */

const { MAX_PARALLEL_KEY, clampMaxParallel } = BBD.settings;

settingsBtn.addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(MAX_PARALLEL_KEY);
  maxParallelInput.value = clampMaxParallel(stored[MAX_PARALLEL_KEY]);
  hide(mainView);
  show(settingsView);
});

backBtn.addEventListener('click', () => {
  hide(settingsView);
  show(mainView);
});

// Saved on change; the service worker watches this key and applies the new limit
// immediately, even to a run already in progress.
maxParallelInput.addEventListener('change', () => {
  const value = clampMaxParallel(maxParallelInput.value);
  maxParallelInput.value = value;
  chrome.storage.local.set({ [MAX_PARALLEL_KEY]: value });
});
