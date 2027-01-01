// DigiPhile.
//
// Their book library (https://www.digiphile.co/customer/library/books) is one
// card per book: a cover, the title, a line naming each format with its size
// ("EPUB (671.39 KB)"), and a single "Download" control per book. That control
// is a menu trigger rather than a link — the per-format entries are not in the
// DOM until it is opened — and choosing one makes the page invent a signed URL,
// put it in a link with a `download` name of its own, and press that link. That is
// why this store needs the MAIN-world hook in page-hook.js and takes Humble's
// 'url' mode: the hook stops the store's own download and hands the address to us,
// so no tab and no store-named file appears, and the file gets our name instead.
//
// The formats are read off the row, not off the menu: the row is the only place
// they are visible without clicking anything, so a scan costs no downloads and
// the panel can list every format of every book at once. The menu is only
// opened at download time, for the one format the queue is starting.
(function () {
  const BBD = globalThis.BBD;

  const CAPTURE_TIMEOUT_MS = 30000;
  const MENU_OPEN_TIMEOUT_MS = 5000;
  // The menu animates out after it closes, so let it finish leaving before the
  // queue's next click, or that click could be aimed at a menu on its way out.
  const MENU_SETTLE_MS = 150;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // The control that opens one book's format menu, and the row it belongs to.
  // The row is found by climbing from the control rather than by a layout class
  // of its own: the control is the thing this adapter has to click, so a row is
  // exactly "the card holding a Download menu and a title" — which rules out the
  // page's own Download All and Multi-Select buttons, its page-size select and
  // its nav menus without naming any of them.
  const MENU_TRIGGER = 'button[aria-haspopup="menu"]';
  const ROW = 'div.flex-col';
  // The row's small-print line — the one that reads "EPUB (671.39 KB) CBZ (12 MB)".
  const FORMAT_LINE = 'div.text-xs';

  // A format chip's whole text: the format, in the store's own capitals, then
  // its size in brackets. Anchored at both ends so "by Tanith Lee" and
  // "Assigned on Jan 1, 2027" are not formats, and requiring capitals so the
  // one-word "New" badge is not one either.
  const FORMAT_LABEL = /^([A-Z][A-Z0-9]{1,6})(?:\s*\(([^)]*)\))?$/;

  // The uid's stand-in format for a book the store offers in only one version.
  // Its real extension comes from the file itself, in lib/item.js.
  const ONLY_FILE = 'file';

  // One entry per file the page offers, each with the control that starts it.
  function scanRows(root) {
    if (refundedTabSelected(root)) return [];

    const rows = [];
    root.querySelectorAll(MENU_TRIGGER).forEach((trigger) => {
      if (!/^download$/i.test(label(trigger))) return;
      const row = trigger.closest(ROW);
      if (!row || !row.querySelector('h3')) return;
      // Only the rows the page is actually showing. Its two tabs both keep their
      // books in the DOM and hide one set, and a card behind a tab the user is
      // not on is not a file they asked to download.
      if (!row.getClientRects().length) return;
      rows.push({ trigger, row });
    });

    const items = [];
    rows.forEach(({ trigger, row }, index) => {
      const title = rowTitle(row) || 'download';
      const chips = formatChips(row);
      // A book the store offers no choice in is still one real file, so it gets
      // one entry with no format. A card with no Download control is not a file
      // at all, and was already dropped above.
      const formats = chips.length
        ? chips.map((chip) => parseChip(label(chip)))
        : [{ format: '', size: '' }];

      formats.forEach(({ format, size }) => {
        // Built from what the page says plus the row's position in it, so the same
        // file keeps the same uid across a re-render. One trigger stands for every
        // format of the book, so the marking alone cannot be the way back to it —
        // the store seam in docs/architecture.md carries why.
        const uid = `${title}::${format || ONLY_FILE}::${index}`;
        BBD.markControl(trigger, uid);
        items.push({ uid, title, format, size, trigger });
      });
    });

    return items;
  }

  function scan(root) {
    return scanRows(root).map(({ trigger, ...item }) => item);
  }

  // The store writes the title twice — once as the cover's alt text, once in the
  // heading, where it appends "by {author}" inside the heading itself. The alt
  // text is the clean copy, so it comes first.
  function rowTitle(row) {
    const alt = row.querySelector('img[alt]')?.getAttribute('alt')?.trim();
    if (alt) return alt;

    const heading = row.querySelector('h3');
    if (!heading) return '';
    return [...heading.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // From the small-print line when it has one, otherwise from the whole row, so
  // that the rename of one utility class costs a listing rather than the store.
  function formatChips(row) {
    for (const line of row.querySelectorAll(FORMAT_LINE)) {
      const chips = chipsIn(line);
      if (chips.length) return chips;
    }
    return chipsIn(row);
  }

  function chipsIn(scope) {
    return [...scope.querySelectorAll('span')].filter((span) => FORMAT_LABEL.test(label(span)));
  }

  function parseChip(text) {
    const [, format, size = ''] = text.match(FORMAT_LABEL);
    return { format, size: size.trim() };
  }

  function label(element) {
    return element.textContent.replace(/\s+/g, ' ').trim();
  }

  // The page pairs a "My Library" tab with a "Refunded" one, and books that were
  // refunded are not files we may start. Those tabs are plain buttons with no
  // selected state in the markup, so the reading is the rendered underline: the
  // selected one draws a visible bottom border, the other a transparent one.
  // Anything short of positively finding Refunded selected scans as normal —
  // failing open is the side that does not quietly swallow a whole shelf.
  function refundedTabSelected(root) {
    const tabs = [...root.querySelectorAll('button')].filter((button) =>
      /^(my library|refunded)$/i.test(label(button))
    );
    const refunded = tabs.find((tab) => /refunded/i.test(label(tab)));
    const library = tabs.find((tab) => /my library/i.test(label(tab)));
    return !!refunded && !!library && underlineIsVisible(refunded) && !underlineIsVisible(library);
  }

  function underlineIsVisible(button) {
    const style = getComputedStyle(button);
    if (parseFloat(style.borderBottomWidth) === 0) return false;
    const channels = style.borderBottomColor.match(/[\d.]+/g) || [];
    return channels.length < 4 || parseFloat(channels[3]) > 0;
  }

  // Press one book's trigger, pick the wanted format out of the menu that opens,
  // and hand back the URL the page invents for it.
  //
  // Only one of these may be in flight at a time, since the captured handover
  // has to be attributed to the click that caused it. That is the queue engine's
  // job (it holds a page lock across every begin()), not this file's.
  async function begin(uid) {
    const { format } = uidParts(uid);
    // Either the control still carries our marking, or the page has re-rendered
    // since the scan and the file is found again by rebuilding the scan.
    const trigger =
      BBD.controlFor(document, uid) || scanRows(document).find((item) => item.uid === uid)?.trigger;
    if (!trigger) return { ok: false, error: 'button-not-found' };

    const root = document.documentElement;
    if (root.dataset.bbdHook !== '1') {
      // page-hook.js did not run, so nothing will capture the URL — say so now
      // rather than timing out in 30 seconds.
      return { ok: false, error: 'page-hook-missing' };
    }

    const token = 'bbd-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    delete root.dataset.bbdCapturedUrl;
    delete root.dataset.bbdCapturedToken;
    root.dataset.bbdCapture = token;

    try {
      const menu = await openMenu(trigger);
      if (!menu) return { ok: false, error: menuNotOpened(trigger) };

      const entry = menuEntryFor(menu, format);
      if (!entry) return { ok: false, error: format ? 'format-not-offered' : 'format-ambiguous' };

      pressControl(entry);
      return await waitForUrl(token);
    } finally {
      // Disarm so a link or window.open the user causes by hand is never swallowed, and
      // leave the page with no menu hanging over the next row.
      if (root.dataset.bbdCapture === token) delete root.dataset.bbdCapture;
      delete root.dataset.bbdCapturedUrl;
      delete root.dataset.bbdCapturedToken;
      await closeMenu(trigger);
    }
  }

  async function waitForUrl(token) {
    const root = document.documentElement;
    const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (root.dataset.bbdCapturedToken === token) {
        const url = absoluteUrl(root.dataset.bbdCapturedUrl);
        return url ? { ok: true, url } : { ok: false, error: 'unusable-url' };
      }
      await sleep(25);
    }
    return { ok: false, error: 'url-not-captured' };
  }

  // The menu is a portal that only exists once the trigger is clicked. The store
  // says which trigger a menu belongs to — its content is labelled by the trigger's
  // own id — so attribution is a stated link rather than a guess, and a menu left
  // over from the previous file, or one the user opened elsewhere, cannot be taken
  // for ours. The freshness test is there for a build that stops labelling.
  async function openMenu(trigger) {
    const before = new Set(openMenus());
    pressControl(trigger);

    const deadline = Date.now() + MENU_OPEN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const ours = ourMenu(trigger, before);
      if (ours) return ours;
      await sleep(25);
    }
    return null;
  }

  function ourMenu(trigger, before) {
    const menus = openMenus();
    if (trigger.id) {
      const labelled = menus.find((menu) => menu.getAttribute('aria-labelledby') === trigger.id);
      if (labelled) return labelled;
    }
    return menus.find((menu) => !before.has(menu));
  }

  function openMenus() {
    return [...document.querySelectorAll('[role="menu"]')].filter(
      (menu) => menu.getAttribute('data-state') !== 'closed' && menu.getClientRects().length > 0
    );
  }

  // A press, not a click: the store's controls answer the pointer, and a bare
  // `.click()` is ignored by the trigger that opens the menu — so both controls are
  // pressed with the gestures a real pointer produces, in the order it produces them.
  // The rule and its reason are in docs/architecture.md.
  function pressControl(control) {
    const pointer = {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    control.dispatchEvent(new PointerEvent('pointerdown', pointer));
    control.dispatchEvent(new MouseEvent('mousedown', pointer));
    control.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0 }));
    control.dispatchEvent(new MouseEvent('mouseup', { ...pointer, buttons: 0 }));
    control.dispatchEvent(new MouseEvent('click', { ...pointer, buttons: 0, detail: 1 }));
  }

  // Say what the page was doing when the menu failed to arrive — whether the control
  // itself thinks it is open, and how many menus the page has at all. Those two
  // separate a press the store ignored from a menu parked somewhere this adapter is
  // not looking, and nothing outside the page can tell them apart.
  function menuNotOpened(trigger) {
    const opened =
      trigger.getAttribute('data-state') === 'open' || trigger.getAttribute('aria-expanded') === 'true';
    const menus = document.querySelectorAll('[role="menu"]').length;
    return `menu-not-opened (the control ${opened ? 'says it is open' : 'never opened'}, ${menus} menu${menus === 1 ? '' : 's'} on the page)`;
  }

  // An entry is exactly the format the card named, and matching stays that strict:
  // one label that is not this file's format fails the file with format-not-offered
  // rather than risking an archive or someone else's edition. A book listed with no
  // format can only be started when the menu offers one thing, since nothing then
  // says which entry its file is.
  function menuEntryFor(menu, format) {
    const entries = [...menu.querySelectorAll('[role="menuitem"]')].map((entry) => ({
      entry,
      label: entryLabel(entry),
    }));

    if (!format) return entries.length === 1 ? entries[0].entry : null;

    const wanted = format.toUpperCase();
    return entries.find(({ label }) => label === wanted)?.entry || null;
  }

  // The format is the entry's first span and its size the next, so the entry's whole
  // text runs them together as "EPUB1.63 MB" — matching that against a format would
  // work by luck, and the size is not part of the name we are looking for.
  function entryLabel(entry) {
    return label(entry.querySelector('span') || entry).toUpperCase();
  }

  // Choosing an entry closes the menu, so the trigger is only pressed again for
  // the cases where that did not happen — pressing it while the menu is closed
  // would open it, which is why its own state is checked first.
  async function closeMenu(trigger) {
    if (trigger.getAttribute('data-state') === 'open') pressControl(trigger);
    await sleep(MENU_SETTLE_MS);
  }

  // `Title::FORMAT::index`, read from the right, so a title that ever contains
  // the separator still comes back whole.
  function uidParts(uid) {
    const parts = String(uid).split('::');
    const format = parts.length >= 3 ? parts[parts.length - 2] : '';
    return { format: format === ONLY_FILE ? '' : format.toUpperCase() };
  }

  // The engine and chrome.downloads both need an absolute URL; a page that ever
  // hands over a relative one is resolved against the page here rather
  // than deep in the queue.
  function absoluteUrl(captured) {
    try {
      return new URL(captured, document.baseURI).href;
    } catch {
      return null;
    }
  }

  BBD.defineSite({
    id: 'digiphile',
    name: 'DigiPhile',
    hosts: ['digiphile.co'],
    scanHint: 'Open your Book Library on DigiPhile (the My Library tab), then click scan.',
    advice:
      'DigiPhile lists a page of books at a time, so set the page size it shows you, or scan each page in turn.',
    mode: 'url',
    scan,
    begin,
  });
})();
