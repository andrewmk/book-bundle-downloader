// Runs in the page's own world (see manifest: "world": "MAIN",
// "run_at": "document_start") on humblebundle.com only, because only Humble
// invents its download URLs inside page JS.
//
// Humble's library pages trigger each file with window.open(signedUrl, "_blank",
// "noopener,noreferrer"). A content script runs in an isolated world and cannot
// override the page's window.open, so this script — which can — wraps it.
//
// The wrapper only swallows a call while the content script has armed it: the
// content script writes a random one-time token into document.documentElement's
// dataset (the DOM is shared between worlds), clicks the file's button, then
// reads the captured URL back from there. At any other time window.open passes
// straight through, so links the user clicks themselves still open tabs.
(() => {
  if (window.__bbdOpenHooked) return;
  window.__bbdOpenHooked = true;

  // Advertise that the hook is in place, so the adapter can fail fast with a
  // clear error instead of timing out when a browser policy blocked this script.
  document.documentElement.dataset.bbdHook = '1';

  const originalOpen = window.open;
  window.open = function (url, name, features) {
    const root = document.documentElement;
    const token = root ? root.dataset.bbdCapture : null;
    if (token && token !== 'off') {
      root.dataset.bbdCapturedUrl = String(url);
      root.dataset.bbdCapturedToken = token;
      return null; // swallowed: the extension downloads this URL itself
    }
    return originalOpen.call(window, url, name, features);
  };
})();
