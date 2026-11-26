import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HARD_BLOCKED_DIR_NAMES, VIDEO_EXTENSIONS } from '../../shared/presets';
import type {
  AppSettings,
  DriveInfo,
  FileStatus,
  HardwareProfile,
  MediaProbeInfo,
  ScanProgressEvent,
  ScanSummary,
  ScannedFileItem
} from '../../shared/types';
import { SafeShrinkDatabase, normalizeMediaPath } from '../db/database';
import { probeMediaFile } from '../engine/verifier';
import { getBinaryPaths } from '../ffmpeg/binaries';
import { estimateFileCompression } from './estimator';

const execFileAsync = promisify(execFile);

const FILE_ATTRIBUTE_OFFLINE = 0x1000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x40000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400000;
const CLOUD_MASK =
  FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

const STALE_TEMP_SUFFIXES = ['.__vc_tmp.mp4', '.__hb_tmp.mp4'];

export function isPathHardBlocked(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const tmpRoot = path.resolve(os.tmpdir());
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normTmpRoot = process.platform === 'win32' ? tmpRoot.toLowerCase() : tmpRoot;

  // Allow explicitly targeted subdirectories inside OS temp (e.g., E2E synthetic test dirs)
  // while still blocking any hard-blocked sub-segments underneath them.
  if (normResolved.startsWith(`${normTmpRoot}${path.sep}`)) {
    const rel = resolved.slice(tmpRoot.length + 1);
    const relSegments = rel
      .split(path.sep)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return relSegments.some((seg) => HARD_BLOCKED_DIR_NAMES.has(seg));
  }

  const parsed = path.parse(resolved);
  const rest = parsed.dir.slice(parsed.root.length);
  const segments = [...rest.split(path.sep), parsed.base]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return segments.some((seg) => HARD_BLOCKED_DIR_NAMES.has(seg));
}

export async function listWindowsDrives(): Promise<DriveInfo[]> {
  if (process.platform !== 'win32') {
    return [{ root: '/', label: 'Root', driveType: 'Fixed' }];
  }

  const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3,4 } | ForEach-Object {
  [PSCustomObject]@{
    root = ($_.DeviceID + '\\')
    label = if ($_.VolumeName) { $_.VolumeName } else { 'Local Disk' }
    driveType = switch ($_.DriveType) { 2 {'Removable'} 3 {'Fixed'} 4 {'Network'} default {'Other'} }
    totalBytes = if ($_.Size) { [double]$_.Size } else { $null }
    freeBytes = if ($_.FreeSpace) { [double]$_.FreeSpace } else { $null }
  }
} | ConvertTo-Json -Compress
`.trim();

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as DriveInfo | DriveInfo[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const fallback: DriveInfo[] = [];
    for (let code = 67; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(root)) {
          fallback.push({ root, label: 'Drive', driveType: 'Fixed' });
        }
      } catch {
        // ignore inaccessible drive
      }
    }
    return fallback;
  }
}

async function detectCloudPlaceholders(filePaths: string[]): Promise<Set<string>> {
  const cloudSet = new Set<string>();
  if (process.platform !== 'win32' || filePaths.length === 0) {
    return cloudSet;
  }

  const chunkSize = 200;
  const script = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$raw = [Console]::In.ReadToEnd()
if (-not $raw) { exit 0 }
$paths = $raw | ConvertFrom-Json
$mask = ${CLOUD_MASK}
$flagged = @()
foreach ($p in $paths) {
  try {
    $attr = [int][System.IO.File]::GetAttributes($p)
    if (($attr -band $mask) -ne 0) {
      $flagged += $p
    }
  } catch {}
}
if ($flagged.Count -gt 0) {
  $flagged | ConvertTo-Json -Compress
}
`.trim();

  for (let i = 0; i < filePaths.length; i += chunkSize) {
    const chunk = filePaths.slice(i, i + chunkSize);
    try {
      const stdout = await new Promise<string>((resolve) => {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { windowsHide: true }
        );
        let out = '';
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve('');
        }, 6000);

        child.stdout.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        child.on('close', () => {
          clearTimeout(timer);
          resolve(out.trim());
        });
        child.on('error', () => {
          clearTimeout(timer);
          resolve('');
        });
        child.stdin.write(JSON.stringify(chunk), 'utf8');
        child.stdin.end();
      });

      if (stdout) {
        const parsed = JSON.parse(stdout) as string | string[];
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const p of list) {
          cloudSet.add(normalizeMediaPath(p));
        }
      }
    } catch {
      // Non-fatal: continue scanning
    }
  }

  return cloudSet;
}

interface DiscoveredEntry {
  filePath: string;
  rootPath: string;
  relativePath: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  mtimeMs: number;
}

export class SafeScanner {
  private cancelled = false;

  cancel(): void {
    this.cancelled = true;
  }

  async scan(
    roots: string[],
    settings: AppSettings,
    hardware: HardwareProfile,
    db: SafeShrinkDatabase,
    onProgress?: (event: ScanProgressEvent) => void
  ): Promise<ScanSummary> {
    this.cancelled = false;
    const startMs = Date.now();
    const binaries = getBinaryPaths();

    const uniqueRoots = Array.from(
      new Set(roots.map((r) => path.resolve(r)).filter((r) => fs.existsSync(r)))
    );

    const discovered: DiscoveredEntry[] = [];
    const seenPaths = new Set<string>();
    let cleanedTempCount = 0;

    const walkDir = (dirPath: string, rootPath: string): void => {
      if (this.cancelled) return;
      if (isPathHardBlocked(dirPath)) return;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (this.cancelled) return;
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isSymbolicLink()) {
          continue;
        }

        if (entry.isDirectory()) {
          if (!HARD_BLOCKED_DIR_NAMES.has(entry.name.toLowerCase())) {
            walkDir(fullPath, rootPath);
          }
          continue;
        }

        if (!entry.isFile()) continue;

        const lowerName = entry.name.toLowerCase();
        if (lowerName.includes('.__vc_orig_tmp') || lowerName.includes('.__vc_bak_tmp')) {
          continue;
        }
        if (STALE_TEMP_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) {
          try {
            fs.unlinkSync(fullPath);
            cleanedTempCount += 1;
          } catch {
            // ignore locked temp file
          }
          continue;
        }

        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXTENSIONS.has(ext)) continue;

        const norm = normalizeMediaPath(fullPath);
        if (seenPaths.has(norm)) continue;
        seenPaths.add(norm);

        try {
          const stat = fs.statSync(fullPath);
          discovered.push({
            filePath: fullPath,
            rootPath,
            relativePath: path.relative(rootPath, fullPath) || entry.name,
            fileName: entry.name,
            extension: ext,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs
          });

          if (discovered.length % 25 === 0) {
            onProgress?.({
              phase: 'discovering',
              discoveredCount: discovered.length,
              probedCount: 0,
              totalToProbe: 0,
              currentPath: fullPath
            });
          }
        } catch {
          // ignore inaccessible file
        }
      }
    };

    for (const root of uniqueRoots) {
      if (this.cancelled) break;
      if (isPathHardBlocked(root)) continue;

      try {
        const stat = fs.statSync(root);
        if (stat.isDirectory()) {
          walkDir(root, root);
        } else if (stat.isFile()) {
          const lowerName = path.basename(root).toLowerCase();
          if (lowerName.includes('.__vc_orig_tmp') || lowerName.includes('.__vc_bak_tmp')) {
            continue;
          }
          if (STALE_TEMP_SUFFIXES.some((s) => lowerName.endsWith(s))) {
            try {
              fs.unlinkSync(root);
              cleanedTempCount += 1;
            } catch {
              // ignore
            }
          } else {
            const ext = path.extname(root).toLowerCase();
            const norm = normalizeMediaPath(root);
            if (VIDEO_EXTENSIONS.has(ext) && !seenPaths.has(norm)) {
              seenPaths.add(norm);
              discovered.push({
                filePath: root,
                rootPath: path.dirname(root),
                relativePath: path.basename(root),
                fileName: path.basename(root),
                extension: ext,
                sizeBytes: stat.size,
                mtimeMs: stat.mtimeMs
              });
            }
          }
        }
      } catch {
        // ignore invalid root
      }
    }

    if (this.cancelled) {
      onProgress?.({
        phase: 'cancelled',
        discoveredCount: discovered.length,
        probedCount: 0,
        totalToProbe: 0
      });
      return this.buildSummary(uniqueRoots, [], cleanedTempCount, startMs);
    }

    onProgress?.({
      phase: 'checking_cloud',
      discoveredCount: discovered.length,
      probedCount: 0,
      totalToProbe: discovered.length
    });

    const cloudSet = await detectCloudPlaceholders(discovered.map((d) => d.filePath));
    const minBytes = Math.max(0, settings.minFileSizeMb) * 1024 * 1024;

    const preClassified: ScannedFileItem[] = [];
    const toProbe: Array<{ index: number; entry: DiscoveredEntry }> = [];

    for (const entry of discovered) {
      const norm = normalizeMediaPath(entry.filePath);
      const id = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);

      const baseItem: ScannedFileItem = {
        id,
        filePath: entry.filePath,
        rootPath: entry.rootPath,
        relativePath: entry.relativePath,
        fileName: entry.fileName,
        extension: entry.extension,
        sizeBytes: entry.sizeBytes,
        mtimeMs: entry.mtimeMs,
        status: 'QUEUED'
      };

      if (cloudSet.has(norm)) {
        baseItem.status = 'SKIP_CLOUD';
        baseItem.reason = 'Cloud-only / offline placeholder';
        preClassified.push(baseItem);
        continue;
      }

      if (entry.sizeBytes <= 0) {
        baseItem.status = 'SKIP_CORRUPT';
        baseItem.reason = 'Zero-byte file';
        preClassified.push(baseItem);
        continue;
      }

      if (
        !settings.reprocessCompleted &&
        db.isAlreadyHandled(
          entry.filePath,
          entry.sizeBytes,
          entry.mtimeMs,
          settings.qualityProfile,
          settings.speedMode
        )
      ) {
        baseItem.status = 'SKIP_PROCESSED';
        baseItem.reason = 'Already processed in history';
        preClassified.push(baseItem);
        continue;
      }

      const parsed = path.parse(entry.filePath);
      const targetMp4Path = path.join(parsed.dir, `${parsed.name}.mp4`);
      if (
        normalizeMediaPath(targetMp4Path) !== norm &&
        fs.existsSync(targetMp4Path)
      ) {
        baseItem.status = 'SKIP_CONFLICT';
        baseItem.reason = `Target already exists: ${path.basename(targetMp4Path)}`;
        preClassified.push(baseItem);
        continue;
      }

      if (entry.sizeBytes < minBytes) {
        baseItem.status = 'SKIP_SMALL';
        baseItem.reason = `Smaller than ${settings.minFileSizeMb} MB`;
        preClassified.push(baseItem);
        continue;
      }

      const idx = preClassified.length;
      preClassified.push(baseItem);
      toProbe.push({ index: idx, entry });
    }

    let probedCount = 0;
    const concurrency = 4;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (!this.cancelled) {
        const myIdx = cursor++;
        if (myIdx >= toProbe.length) break;
        const { index, entry } = toProbe[myIdx];
        const item = preClassified[index];

        let probe: MediaProbeInfo | null = null;
        if (binaries.ffprobeExists) {
          probe = await probeMediaFile(binaries.ffprobe, entry.filePath);
        }

        if (!probe || probe.width <= 0 || probe.height <= 0 || probe.durationSec <= 0) {
          item.status = 'SKIP_CORRUPT';
          item.reason = 'Invalid or unreadable video stream';
        } else {
          item.probe = probe;
          const codecLower = probe.codec.toLowerCase();
          if (!settings.includeAlreadyHevc && (codecLower === 'hevc' || codecLower === 'h265' || codecLower === 'av1')) {
            item.status = 'SKIP_CODEC';
            item.reason = `Already ${codecLower.toUpperCase()}`;
          } else {
            item.status = 'QUEUED';
            item.estimate = estimateFileCompression(entry.sizeBytes, probe, settings, hardware);
          }
        }

        probedCount += 1;
        onProgress?.({
          phase: 'probing',
          discoveredCount: discovered.length,
          probedCount,
          totalToProbe: toProbe.length,
          currentPath: entry.filePath
        });
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, toProbe.length)) }, () => worker())
    );

    if (this.cancelled) {
      onProgress?.({
        phase: 'cancelled',
        discoveredCount: discovered.length,
        probedCount,
        totalToProbe: toProbe.length
      });
      return this.buildSummary(uniqueRoots, [], cleanedTempCount, startMs);
    }

    // Sort queued smallest-first for fast early wins; keep skipped items after
    const queued = preClassified
      .filter((i) => i.status === 'QUEUED')
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const skipped = preClassified.filter((i) => i.status !== 'QUEUED');

    onProgress?.({
      phase: 'done',
      discoveredCount: discovered.length,
      probedCount,
      totalToProbe: toProbe.length
    });

    return this.buildSummary(uniqueRoots, [...queued, ...skipped], cleanedTempCount, startMs);
  }

  async reEstimate(
    items: ScannedFileItem[],
    settings: AppSettings,
    hardware: HardwareProfile,
    db?: SafeShrinkDatabase
  ): Promise<ScanSummary> {
    const binaries = getBinaryPaths();
    const updated: ScannedFileItem[] = [];

    for (const item of items) {
      if (item.status === 'SKIP_PROCESSED' && db && !settings.reprocessCompleted) {
        const stillSkipped = db.isAlreadyHandled(
          item.filePath,
          item.sizeBytes,
          item.mtimeMs,
          settings.qualityProfile,
          settings.speedMode
        );
        if (!stillSkipped) {
          let probe = item.probe ?? null;
          if (!probe && binaries.ffprobeExists) {
            probe = await probeMediaFile(binaries.ffprobe, item.filePath);
          }
          if (probe && probe.width > 0 && probe.height > 0 && probe.durationSec > 0) {
            updated.push({
              ...item,
              probe,
              status: 'QUEUED',
              reason: undefined,
              estimate: estimateFileCompression(item.sizeBytes, probe, settings, hardware)
            });
            continue;
          }
        }
      }

      if (!item.probe) {
        updated.push(item);
        continue;
      }

      const codecLower = item.probe.codec.toLowerCase();
      if (item.status === 'QUEUED' || item.status === 'SKIP_CODEC') {
        if (
          !settings.includeAlreadyHevc &&
          (codecLower === 'hevc' || codecLower === 'h265' || codecLower === 'av1')
        ) {
          updated.push({
            ...item,
            status: 'SKIP_CODEC',
            reason: `Already ${codecLower.toUpperCase()}`,
            estimate: undefined
          });
        } else {
          updated.push({
            ...item,
            status: 'QUEUED',
            reason: undefined,
            estimate: estimateFileCompression(item.sizeBytes, item.probe, settings, hardware)
          });
        }
      } else {
        updated.push(item);
      }
    }

    const queued = updated
      .filter((i) => i.status === 'QUEUED')
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const skipped = updated.filter((i) => i.status !== 'QUEUED');

    return this.buildSummary(
      Array.from(new Set(updated.map((i) => i.rootPath))),
      [...queued, ...skipped],
      0,
      Date.now()
    );
  }

  async includeItem(
    items: ScannedFileItem[],
    fileId: string,
    settings: AppSettings,
    hardware: HardwareProfile
  ): Promise<ScanSummary> {
    const binaries = getBinaryPaths();
    const updated: ScannedFileItem[] = [];

    for (const item of items) {
      if (item.id !== fileId) {
        updated.push(item);
        continue;
      }

      let probe = item.probe ?? null;
      if (!probe && binaries.ffprobeExists) {
        probe = await probeMediaFile(binaries.ffprobe, item.filePath);
      }
      if (!probe || probe.width <= 0 || probe.height <= 0 || probe.durationSec <= 0) {
        updated.push({
          ...item,
          status: 'SKIP_CORRUPT',
          reason: 'Invalid or unreadable video stream'
        });
      } else {
        updated.push({
          ...item,
          probe,
          status: 'QUEUED',
          reason: undefined,
          estimate: estimateFileCompression(item.sizeBytes, probe, settings, hardware)
        });
      }
    }

    const queued = updated
      .filter((i) => i.status === 'QUEUED')
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const skipped = updated.filter((i) => i.status !== 'QUEUED');

    return this.buildSummary(
      Array.from(new Set(updated.map((i) => i.rootPath))),
      [...queued, ...skipped],
      0,
      Date.now()
    );
  }

  private buildSummary(
    roots: string[],
    items: ScannedFileItem[],
    cleanedTempCount: number,
    startMs: number
  ): ScanSummary {
    let queuedCount = 0;
    let skippedCount = 0;
    let totalQueuedBytes = 0;
    let totalEstimatedSavedBytes = 0;
    let totalEstimatedDurationSec = 0;
    const skipBreakdown: Partial<Record<FileStatus, number>> = {};

    for (const item of items) {
      if (item.status === 'QUEUED') {
        queuedCount += 1;
        totalQueuedBytes += item.sizeBytes;
        totalEstimatedSavedBytes += item.estimate?.estimatedSavedBytes ?? 0;
        totalEstimatedDurationSec += item.estimate?.estimatedDurationSec ?? 0;
      } else {
        skippedCount += 1;
        skipBreakdown[item.status] = (skipBreakdown[item.status] ?? 0) + 1;
      }
    }

    const totalEstimatedSavingsPct =
      totalQueuedBytes > 0
        ? Math.round((totalEstimatedSavedBytes / totalQueuedBytes) * 1000) / 10
        : 0;

    return {
      roots,
      items,
      queuedCount,
      skippedCount,
      totalQueuedBytes,
      totalEstimatedSavedBytes,
      totalEstimatedSavingsPct,
      totalEstimatedDurationSec,
      cleanedTempCount,
      skipBreakdown,
      durationMs: Date.now() - startMs
    };
  }
}
