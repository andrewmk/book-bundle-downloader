// Fanatical.
//
// Their order/downloads pages offer each file as a button inside a Bootstrap
// dropdown — one dropdown per title, one item per format. There is no URL to
// read: the button's handler asks Fanatical's own JS for the file and starts a
// browser download directly. So this adapter just clicks, and the queue engine
// adopts whatever download Chrome reports next and renames it.
//
// Because attribution works by "whatever download appeared next is ours", the
// clicks have to stay one at a time — again the engine's page lock, not ours.
(function () {
  const BBD = globalThis.BBD;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const ARTICLE_SELECTOR = 'article.bundle-order-item, article.comic-order-item';
  const BUTTON_SELECTOR = '.download-buttons-container button.dropdown-item';

  function scan(root) {
    const items = [];

    root.querySelectorAll(ARTICLE_SELECTOR).forEach((article) => {
      const gameTitle = article.querySelector('.game-name')?.textContent.trim() || '';

      article.querySelectorAll(BUTTON_SELECTOR).forEach((button, index) => {
        const issueName = text(button, '.issue-name');
        const format = text(button, '.issue-format');
        const size = text(button, '.issue-file-size');
        const md5 = button.getAttribute('title')?.match(/MD5 Hash - ([a-f0-9]+)/i)?.[1] || '';

        const uid = md5
          ? `${article.id}::${md5}`
          : `${article.id}::${format}::${issueName}::${index}`;
        BBD.markControl(button, uid);

        items.push({
          uid,
          // A title of its own when the page gives one, otherwise the game's —
          // the format is appended to whatever name we end up showing.
          title: issueName || gameTitle || 'download',
          format,
          size,
        });
      });
    });

    return items;
  }

  function text(scope, selector) {
    return (
      scope.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim() || ''
    );
  }

  async function begin(uid) {
    const button = BBD.controlFor(document, uid);
    if (!button) return { ok: false, error: 'button-not-found' };

    // The dropdown items only become interactive once their toggle has been
    // opened, so open it (if it isn't already) and let it render before the
    // click that actually starts the download.
    const toggle = button.closest('.btn-group')?.querySelector('.dropdown-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') {
      toggle.click();
      await sleep(200);
    }

    button.click();

    // Tidy the menu away again so a queue of clicks doesn't leave open dropdowns
    // stacked over the page.
    await sleep(150);
    if (toggle && toggle.getAttribute('aria-expanded') === 'true') toggle.click();

    // No URL: Fanatical's own JS starts the download, and the engine adopts it.
    return { ok: true };
  }

  BBD.defineSite({
    id: 'fanatical',
    name: 'Fanatical',
    hosts: ['fanatical.com'],
    scanHint: "Open the bundle's order page on Fanatical, then click scan.",
    advice:
      'Fanatical starts each download itself, so keep this tab open while a queue runs, and click Allow if Chrome asks about multiple downloads.',
    mode: 'download',
    scan,
    begin,
  });
})();
