import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electronBinary = require('electron');

const buildRes = spawnSync('npx', ['electron-vite', 'build'], {
  stdio: 'inherit',
  shell: true
});
if (buildRes.status !== 0) {
  process.exit(buildRes.status ?? 1);
}

const e2eRes = spawnSync(electronBinary, ['.', '--e2e-test'], {
  stdio: 'inherit',
  windowsHide: true
});
process.exit(e2eRes.status ?? 1);
