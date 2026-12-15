// Humble Bundle.
//
// Their current library pages (https://www.humblebundle.com/home/library/<uuid>,
// a React app) contain no download links at all. Every file — one button per
// format: EPUB, PDF, MOBI, CBZ… — is a button whose handler fetches a
// short-lived signed URL and then calls window.open(url). So this adapter
// reproduces the click and takes the URL the page invented, thanks to the
// MAIN-world hook in page-hook.js (content scripts live in an isolated world and
// cannot override the page's window.open; the DOM is the one thing both worlds
// are guaranteed to share, so arming a one-time token there and reading the
// captured URL back from it is the hand-off).
//
// The older download pages, which did have plain <a href> links to
// cdn.humble.com, are deliberately not supported: they scan as empty.
(function () {
  const BBD = globalThis.BBD;

  const CAPTURE_TIMEOUT_MS = 30000;
  const BUTTON_ENABLED_TIMEOUT_MS = 5000;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // One entry per downloadable file on the page, each with the button that
  // starts it. The card layout is: a title, then one button per format whose
  // label is the format and whose second label is the file size.
  function scanCards(root) {
    const items = [];

    root.querySelectorAll('.bg-card').forEach((card) => {
      const title = card.querySelector('.text-base.truncate')?.textContent.trim() || '';

      // The "All N Items" card offers a single combined download; we want the
      // individual files, so skip it however it is worded.
      if (!title || /^all\s+\d+\s+items?$/i.test(title)) return;
      if (/bulk download/i.test(card.textContent)) return;

      card.querySelectorAll('button').forEach((button, index) => {
        const format = button.querySelector('span.truncate')?.textContent.trim().toUpperCase() || '';
        if (!format) return; // the card's other controls have no format label

        const sizeLabel = [...button.querySelectorAll('span')].find((span) =>
          /^\(.*\)$/.test(span.textContent.trim())
        );
        const size = sizeLabel ? sizeLabel.textContent.trim().replace(/[()]/g, '') : '';

        // Built from what the page says plus the button's position in its card,
        // so it survives a React re-render: the same file gets the same uid.
        const uid = `${title}::${format}::${index}`;
        BBD.markControl(button, uid);
        items.push({ uid, title, format, size, button });
      });
    });

    return items;
  }

  function scan(root) {
    return scanCards(root).map(({ button, ...item }) => item);
  }

  // The page disables a card's buttons while it is "preparing" a download, and
  // briefly afterwards while React re-renders, so wait for clickable instead of
  // failing on a state that is about to change.
  async function waitForEnabled(button) {
    const deadline = Date.now() + BUTTON_ENABLED_TIMEOUT_MS;
    while (button.disabled && Date.now() < deadline) await sleep(25);
    return !button.disabled;
  }

  // Click one file's button and return the signed URL the page opens for it.
  //
  // Only one of these may be in flight at a time, since a captured window.open
  // has to be attributed to the click that caused it. That is the queue engine's
  // job (it holds a page lock across every begin()), not this file's.
  async function begin(uid) {
    const button = BBD.controlFor(document, uid) || scanCards(document).find((it) => it.uid === uid)?.button;
    if (!button) return { ok: false, error: 'button-not-found' };
    if (!(await waitForEnabled(button))) return { ok: false, error: 'button-disabled' };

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
      button.click();

      const deadline = Date.now() + CAPTURE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (root.dataset.bbdCapturedToken === token) {
          // Let the page re-enable the card's buttons (its handler does that
          // just after window.open returns) before the next click in the queue.
          await sleep(100);
          const url = absoluteUrl(root.dataset.bbdCapturedUrl);
          return url ? { ok: true, url } : { ok: false, error: 'unusable-url' };
        }
        await sleep(25);
      }
      return { ok: false, error: 'url-not-captured' };
    } finally {
      // Disarm so a window.open the user causes by hand is never swallowed.
      if (root.dataset.bbdCapture === token) delete root.dataset.bbdCapture;
      delete root.dataset.bbdCapturedUrl;
      delete root.dataset.bbdCapturedToken;
    }
  }

  // The engine and chrome.downloads both need an absolute URL; a page that ever
  // hands window.open a relative one is resolved against the page here rather
  // than deep in the queue.
  function absoluteUrl(captured) {
    try {
      return new URL(captured, document.baseURI).href;
    } catch {
      return null;
    }
  }

  BBD.defineSite({
    id: 'humble',
    name: 'Humble Bundle',
    hosts: ['humblebundle.com'],
    scanHint: 'Open the bundle in your Humble library, then click scan.',
    advice: null,
    mode: 'url',
    scan,
    begin,
  });
})();
