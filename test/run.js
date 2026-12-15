// Runs both suites: the engine with the chrome.* APIs stubbed, then the real
// Chrome end-to-end run. `npm test`.
const { spawnSync } = require('child_process');
const path = require('path');

const suites = ['engine.test.js', 'browser.test.js'];
let failed = 0;

for (const suite of suites) {
  console.log(`\n${suite}`);
  const result = spawnSync(process.execPath, [path.join(__dirname, suite)], { stdio: 'inherit' });
  if (result.status !== 0) failed++;
}

process.exit(failed ? 1 : 0);
