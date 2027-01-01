// Content script: the page-side endpoint of the queue engine, injected on every
// supported store. All it does is work out which store this page belongs to and
// route the engine's two requests to that store's adapter — the scanning and the
// "start this file" click. Everything about how a file is actually obtained
// lives in sites/<store>.js.
(function () {
  const site = BBD.detect(location.href);
  if (!site) return; // injected somewhere we don't serve (e.g. a re-injection race)

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'getDownloadItems') {
      // Which store the run belongs to is decided from the tab's URL in the side
      // panel, not from here: this script is only ever running on that page.
      sendResponse({
        items: BBD.dedupe(site.scan(document)),
        // Whether this page can hand a file's address over at all, which is all the
        // extension can see of the MAIN-world hook. Only a store whose URLs are
        // invented in page JS asks about it — elsewhere its absence is normal.
        pageHook: document.documentElement.dataset.bbdHook === '1',
      });
      return;
    }

    if (message.action === 'beginDownload') {
      site
        .begin(message.uid)
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
      return true; // response arrives asynchronously
    }
  });
})();
