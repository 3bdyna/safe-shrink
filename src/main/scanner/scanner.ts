import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  HARD_BLOCKED_DIR_NAMES,
  VIDEO_EXTENSIONS,
  buildHardwareSignature,
  selectEncoderForSettings
} from '../../shared/presets';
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
import {
  type CalibrationFactors,
  computeCalibrationFactors,
  estimateFileCompression
} from './estimator';

const execFileAsync = promisify(execFile);

const FILE_ATTRIBUTE_OFFLINE = 0x1000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x40000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400000;
const CLOUD_MASK =
  FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

const STALE_TEMP_SUFFIXES = ['.__vc_tmp.mp4', '.__hb_tmp.mp4'];

const CLOUD_SYNC_DIR_NAMES = new Set<string>([
  'onedrive',
  'onedrive - personal',
  'iclouddrive',
  'icloud drive',
  'icloud photos',
  'dropbox',
  'google drive',
  'googledrive',
  'box',
  'box sync',
  'mega',
  'megasync'
]);

function getKnownCloudRoots(): string[] {
  const envRoots = [
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial
  ]
    .filter((p): p is string => Boolean(p && p.trim()))
    .map((p) => normalizeMediaPath(p));
  return Array.from(new Set(envRoots));
}

function isCloudSyncDirName(dirName: string): boolean {
  const lower = dirName.trim().toLowerCase();
  return CLOUD_SYNC_DIR_NAMES.has(lower) || lower.startsWith('onedrive - ');
}

function isInsideCloudSyncLocation(targetPath: string, knownCloudRoots: string[]): boolean {
  const norm = normalizeMediaPath(targetPath);
  for (const root of knownCloudRoots) {
    if (norm === root || norm.startsWith(`${root}${path.sep}`)) {
      return true;
    }
  }
  const segments = norm.split(path.sep).filter(Boolean);
  return segments.some((seg) => isCloudSyncDirName(seg));
}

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

  const chunkSize = 2000;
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
  private lastCleanedTempCount = 0;

  cancel(): void {
    this.cancelled = true;
  }

  private getCalibration(
    settings: AppSettings,
    hardware: HardwareProfile,
    db?: SafeShrinkDatabase
  ): CalibrationFactors | undefined {
    if (!db || db.isClosed()) return undefined;
    try {
      const encoder = selectEncoderForSettings(settings, hardware.availableEncoders);
      const hwSig = buildHardwareSignature(hardware);
      const samples = db.getCalibrationSamples(encoder, settings.speedMode, hwSig, 40);
      return computeCalibrationFactors(samples, settings, hardware);
    } catch {
      return undefined;
    }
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
    const calibration = this.getCalibration(settings, hardware, db);

    const uniqueRoots = Array.from(
      new Set(roots.map((r) => path.resolve(r)).filter((r) => fs.existsSync(r)))
    );

    const knownCloudRoots = getKnownCloudRoots();
    const discovered: DiscoveredEntry[] = [];
    const seenPaths = new Set<string>();
    let cleanedTempCount = 0;
    let lastProgressEmitMs = 0;

    const emitThrottled = (ev: ScanProgressEvent, force = false): void => {
      if (!onProgress) return;
      const now = Date.now();
      if (force || now - lastProgressEmitMs >= 120) {
        lastProgressEmitMs = now;
        onProgress(ev);
      }
    };

    const walkDir = async (
      dirPath: string,
      rootPath: string,
      allowCloudSubdirs: boolean
    ): Promise<void> => {
      if (this.cancelled) return;
      if (isPathHardBlocked(dirPath)) return;

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }

      const subdirs: string[] = [];

      for (const entry of entries) {
        if (this.cancelled) return;
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isSymbolicLink()) {
          continue;
        }

        if (entry.isDirectory()) {
          if (HARD_BLOCKED_DIR_NAMES.has(entry.name.toLowerCase())) {
            continue;
          }
          // Never descend into OneDrive / iCloud / Dropbox / Google Drive unless user explicitly picked a cloud root
          if (
            !allowCloudSubdirs &&
            (isCloudSyncDirName(entry.name) ||
              isInsideCloudSyncLocation(fullPath, knownCloudRoots))
          ) {
            continue;
          }
          subdirs.push(fullPath);
          continue;
        }

        if (!entry.isFile()) continue;

        const lowerName = entry.name.toLowerCase();
        if (lowerName.includes('.__vc_orig_tmp') || lowerName.includes('.__vc_bak_tmp')) {
          continue;
        }
        if (STALE_TEMP_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))) {
          try {
            await fs.promises.unlink(fullPath);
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
          const stat = await fs.promises.stat(fullPath);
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
            emitThrottled({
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

      for (const sub of subdirs) {
        if (this.cancelled) return;
        await walkDir(sub, rootPath, allowCloudSubdirs);
      }
    };

    for (const root of uniqueRoots) {
      if (this.cancelled) break;
      if (isPathHardBlocked(root)) continue;

      try {
        const stat = await fs.promises.stat(root);
        if (stat.isDirectory()) {
          const allowCloud = isInsideCloudSyncLocation(root, knownCloudRoots);
          await walkDir(root, root, allowCloud);
        } else if (stat.isFile()) {
          const lowerName = path.basename(root).toLowerCase();
          if (lowerName.includes('.__vc_orig_tmp') || lowerName.includes('.__vc_bak_tmp')) {
            continue;
          }
          if (STALE_TEMP_SUFFIXES.some((s) => lowerName.endsWith(s))) {
            try {
              await fs.promises.unlink(root);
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

    this.lastCleanedTempCount = cleanedTempCount;

    if (this.cancelled) {
      emitThrottled(
        {
          phase: 'cancelled',
          discoveredCount: discovered.length,
          probedCount: 0,
          totalToProbe: 0
        },
        true
      );
      return this.buildSummary(uniqueRoots, [], cleanedTempCount, startMs);
    }

    const minBytes = Math.max(0, settings.minFileSizeMb) * 1024 * 1024;
    const preClassified: ScannedFileItem[] = [];
    const cloudCandidates: Array<{ index: number; entry: DiscoveredEntry; norm: string }> = [];
    const seenTargetMp4 = new Set<string>();

    // Run fast local checks BEFORE cloud placeholder PowerShell check so skipped files don't waste PS spawns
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
      const targetMp4Norm = normalizeMediaPath(targetMp4Path);
      if (
        (targetMp4Norm !== norm && fs.existsSync(targetMp4Path)) ||
        seenTargetMp4.has(targetMp4Norm)
      ) {
        baseItem.status = 'SKIP_CONFLICT';
        baseItem.reason = `Target already exists: ${path.basename(targetMp4Path)}`;
        preClassified.push(baseItem);
        continue;
      }
      seenTargetMp4.add(targetMp4Norm);

      if (entry.sizeBytes < minBytes) {
        baseItem.status = 'SKIP_SMALL';
        baseItem.reason = `Smaller than ${settings.minFileSizeMb} MB`;
        preClassified.push(baseItem);
        continue;
      }

      const idx = preClassified.length;
      preClassified.push(baseItem);
      cloudCandidates.push({ index: idx, entry, norm });
    }

    const cloudCheckTargets = cloudCandidates.filter((c) =>
      isInsideCloudSyncLocation(c.entry.filePath, knownCloudRoots)
    );

    let cloudSet = new Set<string>();
    if (cloudCheckTargets.length > 0) {
      emitThrottled(
        {
          phase: 'checking_cloud',
          discoveredCount: discovered.length,
          probedCount: 0,
          totalToProbe: cloudCheckTargets.length
        },
        true
      );
      cloudSet = await detectCloudPlaceholders(cloudCheckTargets.map((c) => c.entry.filePath));
    }
    const toProbe: Array<{ index: number; entry: DiscoveredEntry }> = [];

    for (const candidate of cloudCandidates) {
      if (cloudSet.has(candidate.norm)) {
        const item = preClassified[candidate.index];
        item.status = 'SKIP_CLOUD';
        item.reason = 'Cloud-only / offline placeholder';
        continue;
      }
      toProbe.push({ index: candidate.index, entry: candidate.entry });
    }

    let probedCount = 0;
    const concurrency = Math.min(8, Math.max(4, Math.floor(os.cpus().length / 2)));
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
          if (
            !settings.includeAlreadyHevc &&
            (codecLower === 'hevc' || codecLower === 'h265' || codecLower === 'av1')
          ) {
            item.status = 'SKIP_CODEC';
            item.reason = `Already ${codecLower.toUpperCase()}`;
          } else {
            item.status = 'QUEUED';
            item.estimate = estimateFileCompression(
              entry.sizeBytes,
              probe,
              settings,
              hardware,
              calibration
            );
          }
        }

        probedCount += 1;
        emitThrottled(
          {
            phase: 'probing',
            discoveredCount: discovered.length,
            probedCount,
            totalToProbe: toProbe.length,
            currentPath: entry.filePath
          },
          probedCount === toProbe.length
        );
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, toProbe.length)) }, () => worker())
    );

    if (this.cancelled) {
      emitThrottled(
        {
          phase: 'cancelled',
          discoveredCount: discovered.length,
          probedCount,
          totalToProbe: toProbe.length
        },
        true
      );
      return this.buildSummary(uniqueRoots, [], cleanedTempCount, startMs);
    }

    // Sort queued smallest-first for fast early wins; keep skipped items after
    const queued = preClassified
      .filter((i) => i.status === 'QUEUED')
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const skipped = preClassified.filter((i) => i.status !== 'QUEUED');

    emitThrottled(
      {
        phase: 'done',
        discoveredCount: discovered.length,
        probedCount,
        totalToProbe: toProbe.length
      },
      true
    );

    return this.buildSummary(uniqueRoots, [...queued, ...skipped], cleanedTempCount, startMs);
  }

  async reEstimate(
    items: ScannedFileItem[],
    settings: AppSettings,
    hardware: HardwareProfile,
    db?: SafeShrinkDatabase
  ): Promise<ScanSummary> {
    const binaries = getBinaryPaths();
    const calibration = this.getCalibration(settings, hardware, db);
    const minBytes = Math.max(0, settings.minFileSizeMb) * 1024 * 1024;
    const updated: ScannedFileItem[] = items.map((item) => ({ ...item }));
    const toProbeIndices: number[] = [];

    for (let i = 0; i < updated.length; i++) {
      const item = updated[i];

      // Never auto-queue hard-skipped conflict/cloud/corrupt items
      if (
        item.status === 'SKIP_CONFLICT' ||
        item.status === 'SKIP_CLOUD' ||
        item.status === 'SKIP_CORRUPT'
      ) {
        continue;
      }

      // Re-evaluate history check in both directions when reprocessCompleted changes
      const handledByHistory =
        !settings.reprocessCompleted &&
        db !== undefined &&
        db.isAlreadyHandled(
          item.filePath,
          item.sizeBytes,
          item.mtimeMs,
          settings.qualityProfile,
          settings.speedMode
        );

      if (handledByHistory) {
        updated[i] = {
          ...item,
          status: 'SKIP_PROCESSED',
          reason: 'Already processed in history',
          estimate: undefined
        };
        continue;
      }

      // Re-evaluate minFileSizeMb in both directions
      if (item.sizeBytes < minBytes) {
        updated[i] = {
          ...item,
          status: 'SKIP_SMALL',
          reason: `Smaller than ${settings.minFileSizeMb} MB`,
          estimate: undefined
        };
        continue;
      }

      if (!item.probe) {
        toProbeIndices.push(i);
        continue;
      }

      const codecLower = item.probe.codec.toLowerCase();
      if (
        !settings.includeAlreadyHevc &&
        (codecLower === 'hevc' || codecLower === 'h265' || codecLower === 'av1')
      ) {
        updated[i] = {
          ...item,
          status: 'SKIP_CODEC',
          reason: `Already ${codecLower.toUpperCase()}`,
          estimate: undefined
        };
      } else {
        updated[i] = {
          ...item,
          status: 'QUEUED',
          reason: undefined,
          estimate: estimateFileCompression(
            item.sizeBytes,
            item.probe,
            settings,
            hardware,
            calibration
          )
        };
      }
    }

    // Probe newly un-skipped items concurrently
    if (toProbeIndices.length > 0 && binaries.ffprobeExists) {
      const concurrency = Math.min(6, Math.max(2, Math.floor(os.cpus().length / 2)));
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const pos = cursor++;
          if (pos >= toProbeIndices.length) break;
          const idx = toProbeIndices[pos];
          const item = updated[idx];
          const probe = await probeMediaFile(binaries.ffprobe, item.filePath);
          if (!probe || probe.width <= 0 || probe.height <= 0 || probe.durationSec <= 0) {
            updated[idx] = {
              ...item,
              status: 'SKIP_CORRUPT',
              reason: 'Invalid or unreadable video stream',
              estimate: undefined
            };
          } else {
            const codecLower = probe.codec.toLowerCase();
            if (
              !settings.includeAlreadyHevc &&
              (codecLower === 'hevc' || codecLower === 'h265' || codecLower === 'av1')
            ) {
              updated[idx] = {
                ...item,
                probe,
                status: 'SKIP_CODEC',
                reason: `Already ${codecLower.toUpperCase()}`,
                estimate: undefined
              };
            } else {
              updated[idx] = {
                ...item,
                probe,
                status: 'QUEUED',
                reason: undefined,
                estimate: estimateFileCompression(
                  item.sizeBytes,
                  probe,
                  settings,
                  hardware,
                  calibration
                )
              };
            }
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, toProbeIndices.length) }, () => worker())
      );
    }

    const queued = updated
      .filter((i) => i.status === 'QUEUED')
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    const skipped = updated.filter((i) => i.status !== 'QUEUED');

    return this.buildSummary(
      Array.from(new Set(updated.map((i) => i.rootPath))),
      [...queued, ...skipped],
      this.lastCleanedTempCount,
      Date.now()
    );
  }

  async includeItem(
    items: ScannedFileItem[],
    fileId: string,
    settings: AppSettings,
    hardware: HardwareProfile,
    db?: SafeShrinkDatabase
  ): Promise<ScanSummary> {
    const binaries = getBinaryPaths();
    const calibration = this.getCalibration(settings, hardware, db);
    const updated: ScannedFileItem[] = [];

    for (const item of items) {
      if (item.id !== fileId) {
        updated.push(item);
        continue;
      }

      // Safety guard: never allow force-queuing target-conflict or cloud-only placeholders
      if (item.status === 'SKIP_CONFLICT' || item.status === 'SKIP_CLOUD') {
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
          estimate: estimateFileCompression(
            item.sizeBytes,
            probe,
            settings,
            hardware,
            calibration
          )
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
      this.lastCleanedTempCount,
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
