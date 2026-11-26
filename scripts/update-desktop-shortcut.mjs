import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const projectRoot = process.cwd();
const exePath = path.join(projectRoot, 'release', 'win-unpacked', 'SafeShrink.exe');
const workDir = path.join(projectRoot, 'release', 'win-unpacked');
const iconPath = path.join(projectRoot, 'resources', 'icon.ico');
const shortcutPath = path.join(os.homedir(), 'Desktop', 'SafeShrink.lnk');

if (!fs.existsSync(exePath)) {
  throw new Error(`SafeShrink.exe not found at ${exePath}. Run build & electron-builder first.`);
}

const psScript = `
$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut('${shortcutPath.replace(/'/g, "''")}')
$sc.TargetPath = '${exePath.replace(/'/g, "''")}'
$sc.WorkingDirectory = '${workDir.replace(/'/g, "''")}'
$sc.IconLocation = '${iconPath.replace(/'/g, "''")},0'
$sc.Description = 'SafeShrink - Zero-data-loss Video Compressor'
$sc.Save()
`.trim();

execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
  stdio: 'inherit',
  windowsHide: true
});

console.log(`Updated Desktop shortcut: ${shortcutPath} -> ${exePath}`);
