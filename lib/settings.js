// Settings shared between the side panel that writes them and the service worker
// that obeys them. The limit and its clamping live here so the panel can't offer
// a value the engine would refuse, and vice versa.
(function () {
  const BBD = (globalThis.BBD = globalThis.BBD || {});

  const MAX_PARALLEL_KEY = 'maxParallel';
  const DEFAULT_MAX_PARALLEL = 4;
  // Six: Chromium will not run more than six downloads against one host at a time, so
  // more would just queue. The panel sizes its in-flight block from this number.
  const MAX_PARALLEL_LIMIT = 6;

  // Tolerates the empty/partial values a number input can hold while being typed
  // into, and keeps the value inside what the engine is willing to run.
  function clampMaxParallel(value) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return DEFAULT_MAX_PARALLEL;
    return Math.min(MAX_PARALLEL_LIMIT, Math.max(1, n));
  }

  BBD.settings = {
    MAX_PARALLEL_KEY,
    DEFAULT_MAX_PARALLEL,
    MAX_PARALLEL_LIMIT,
    clampMaxParallel,
  };
})();
