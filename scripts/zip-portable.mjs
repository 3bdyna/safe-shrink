import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = process.cwd();
const srcDir = path.join(projectRoot, 'release', 'win-unpacked');
const outZip = path.join(projectRoot, 'release', 'SafeShrink-Windows-Portable.zip');

if (!fs.existsSync(srcDir)) {
  throw new Error(`Missing ${srcDir}. Run npm run ship first.`);
}
if (fs.existsSync(outZip)) {
  fs.unlinkSync(outZip);
}

execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -Path '${srcDir}\\*' -DestinationPath '${outZip}' -CompressionLevel Optimal`
  ],
  { stdio: 'inherit', windowsHide: true }
);

console.log(`Created portable archive: ${outZip}`);
