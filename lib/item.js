// Item semantics shared by every context that shows or saves a scanned file:
// the service worker, the content scripts and the side panel all load this
// file, so a file's on-screen name, its entry in the progress list and its
// name on disk are computed by the same code. (The two extensions this one is
// built from each kept their own copy, with comments apologising for having to
// keep them in sync.)
//
// Loaded as a plain script, not a module: content scripts cannot `import`, so
// the one definition has to be reachable as a global from all three contexts.
(function () {
  const BBD = (globalThis.BBD = globalThis.BBD || {});

  // A trailing extension in title text, e.g. "The Cimmerian Vol 1.epub".
  // Must start with a letter so "Whatever 2.1" is left alone, but may contain
  // digits for the formats that have them (azw3, kf8).
  const TRAILING_EXTENSION = /\.[a-z][a-z0-9]{0,4}$/i;

  function firstToken(value) {
    return String(value == null ? '' : value).trim().split(/\s+/)[0] || '';
  }

  // '.epub' for a filename, a path or a URL; '' when there isn't one.
  function extensionFrom(nameOrUrl) {
    if (!nameOrUrl) return '';
    let path = String(nameOrUrl);
    if (path.includes('://')) {
      try {
        path = new URL(path).pathname;
      } catch {
        return '';
      }
    }
    path = path.split(/[?#]/)[0];
    const match = path.match(/\.([a-z][a-z0-9]{0,5})$/i);
    return match ? '.' + match[1].toLowerCase() : '';
  }

  // The extension the file is actually saved with: whatever the URL (or, for a
  // page-initiated download, the name Chrome picked) says, then the title, then
  // the format the page advertised for the file.
  function extensionFor(item, nameOrUrl) {
    const fromName = extensionFrom(nameOrUrl) || extensionFrom(item && item.title);
    if (fromName) return fromName;
    const format = cleanFormat(item && item.format);
    return format ? '.' + format : '';
  }

  // The format label shown to the user ('EPUB'), from the label the page put on
  // the download button when it has one, else from the file's extension.
  function formatLabel(item) {
    const advertised = cleanFormat(item && item.format);
    if (advertised) return advertised.toUpperCase();
    const ext = extensionFor(item);
    return ext ? ext.slice(1).toUpperCase() : '';
  }

  function cleanFormat(format) {
    return firstToken(format).replace(/[^a-z0-9]/gi, '').toLowerCase();
  }

  // Title text without a duplicated extension, and without the padding that
  // would end up inside a filename.
  function baseTitle(item) {
    return String((item && item.title) || '')
      .replace(TRAILING_EXTENSION, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // The one naming scheme for every store: "Title (FORMAT).epub".
  function filenameFor(item, nameOrUrl) {
    const format = formatLabel(item);
    const base = sanitizeFilename(baseTitle(item) + (format ? ` (${format})` : ''));
    return (base || 'download') + extensionFor(item, nameOrUrl);
  }

  function sanitizeFilename(name) {
    return String(name)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 180);
  }

  // What a file is called in the panel and in progress messages. It doubles as
  // the item's identity there: several formats of one book share a title, and
  // downloads finish out of order, so the label has to be unique and derivable
  // from the item alone.
  function displayTitle(item) {
    const format = formatLabel(item);
    const size = String((item && item.size) || '').trim();
    return (
      baseTitle(item) +
      (format ? ` (${format})` : '') +
      (size ? ` · ${size}` : '')
    );
  }

  function dedupe(items) {
    const seen = new Set();
    return (items || []).filter((item) => {
      if (!item || !item.uid || seen.has(item.uid)) return false;
      seen.add(item.uid);
      return true;
    });
  }

  BBD.extensionFrom = extensionFrom;
  BBD.extensionFor = extensionFor;
  BBD.formatLabel = formatLabel;
  BBD.baseTitle = baseTitle;
  BBD.filenameFor = filenameFor;
  BBD.sanitizeFilename = sanitizeFilename;
  BBD.displayTitle = displayTitle;
  BBD.dedupe = dedupe;
})();
