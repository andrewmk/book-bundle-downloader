// Finding a Chrome to test against, shared by the test suite and icons/build.sh.
// Preference order: $CHROME_PATH, a Chrome on PATH, a Playwright-downloaded
// Chrome for Testing. A snap chromium that cannot start for this user is skipped
// — it is on PATH and executable, but running it fails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function runs(candidate) {
  if (!candidate) return false;
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 20000 });
    return true;
  } catch {
    return false;
  }
}

function fromPlaywrightCache() {
  const root = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => name.startsWith('chromium'))
    .sort()
    .reverse()
    .flatMap((name) => [
      path.join(root, name, 'chrome-linux64', 'chrome'),
      path.join(root, name, 'chrome-linux', 'chrome'),
      path.join(root, name, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ]);
}

function findChrome() {
  const fromPath = ['google-chrome', 'google-chrome-stable', 'chrome', 'chromium', 'chromium-browser']
    .map((name) => {
      try {
        return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
      } catch {
        return '';
      }
    })
    .filter(Boolean);

  const candidates = [process.env.CHROME_PATH, ...fromPath, ...fromPlaywrightCache()].filter(Boolean);
  const found = candidates.find(runs);
  if (!found) {
    throw new Error(
      'no usable Chrome found — install Chrome, run `npx playwright install chromium`, ' +
        'or point CHROME_PATH at the binary'
    );
  }
  return found;
}

module.exports = { findChrome };
