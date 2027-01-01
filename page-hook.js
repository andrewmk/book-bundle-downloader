// Runs in the page's own world (see manifest: "world": "MAIN",
// "run_at": "document_start") on the stores that invent a file's URL inside page
// JS — Humble's library pages and DigiPhile's book library. Fanatical is not one
// of them: its own script starts the browser download, so there is nothing to
// capture there.
//
// Those pages hand a file over in one of two shapes, and this script can only see
// either from the page's own world:
//
//   • Humble calls window.open(signedUrl, "_blank", "noopener,noreferrer"), which a
//     content script cannot intercept from its isolated world, so the wrapper lives here.
//   • DigiPhile builds `<a href="{signedUrl}" download="{its own filename}">`, presses it,
//     and lets the browser download it. Stopping that one default is enough — and only
//     the default is stopped, so the page's own handlers still see the click and nothing
//     it does around the download is missed.
//
// Either is swallowed only while the content script has armed it: the content script
// writes a random one-time token into document.documentElement's dataset (the DOM is
// shared between worlds), presses the file's control, then reads the captured URL back
// from there. At any other time both paths pass straight through, so a link or a
// window.open the user causes themselves still does what the page intended.
(() => {
  // The advertisement is the page's, not this world's, and it goes up before the
  // guard below: a re-injection has to restore it even when a wrapper is already
  // in place, because the extension reads the advertisement as the whole contract.
  document.documentElement.dataset.bbdHook = '1';

  // Named for what this version installs, so a page still holding an older version's
  // hook — an update without a reload — gets this one rather than being told off by the
  // previous wrapper's guard.
  if (window.__bbdHandoverHooked) return;
  window.__bbdHandoverHooked = true;

  const originalOpen = window.open;
  window.open = function (url, name, features) {
    if (capture(String(url))) return null; // swallowed: the extension downloads it itself
    return originalOpen.call(window, url, name, features);
  };

  document.addEventListener(
    'click',
    (event) => {
      const anchor = anchorOf(event.target);
      if (!anchor) return;
      // The attribute, not the resolved address, is what says whether this link is a
      // file at all: `href="#"` resolves to the page's own URL, which would be handed
      // over as if it were the book.
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;
      if (capture(anchor.href)) event.preventDefault();
    },
    true
  );

  // The one place that decides whether a handover belongs to us. Only while armed, and
  // only the first handover of one arming counts — so a page that did both shapes at
  // once still yields one file, not whichever arrived last, and a second attempt is
  // swallowed rather than opening a tab or starting a duplicate download.
  function capture(url) {
    const root = document.documentElement;
    const token = root ? root.dataset.bbdCapture : null;
    if (!token || token === 'off') return false;
    if (root.dataset.bbdCapturedToken === token) return true;
    root.dataset.bbdCapturedUrl = String(url);
    root.dataset.bbdCapturedToken = token;
    return true;
  }

  function anchorOf(target) {
    const element = target instanceof Element ? target : target?.parentElement;
    return element?.closest?.('a') || null;
  }
})();
