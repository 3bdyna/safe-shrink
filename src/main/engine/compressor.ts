import { powerSaveBlocker, shell } from 'electron';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getEffectiveMinSavingsPercent } from '../../shared/presets';
import type {
  AppSettings,
  BackupStats,
  CompressionProgressEvent,
  DisposalMode,
  FileStatus,
  HardwareProfile,
  PostJobAction,
  RunLogEntry,
  ScannedFileItem
} from '../../shared/types';
import { SafeShrinkDatabase, normalizeMediaPath } from '../db/database';
import { getBinaryPaths } from '../ffmpeg/binaries';
import { buildFfmpegArgs } from './ffmpegArgs';
import { verifyEncodedOutput } from './verifier';

const execFileAsync = promisify(execFile);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function deleteFileWithRetry(filePath: string, retries = 6, delayMs = 100): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      return;
    } catch {
      await sleep(delayMs);
    }
  }
}

function deleteFileSyncBestEffort(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

async function renameWithRetry(src: string, dest: string, retries = 10): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if (i === retries - 1) throw err;
      await sleep(Math.min(500, 100 + i * 50));
    }
  }
}

function getUniqueSiblingPath(
  dir: string,
  baseName: string,
  suffix: string,
  ext: string
): string {
  const candidate = path.join(dir, `${baseName}${suffix}${ext}`);
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  let counter = 1;
  while (true) {
    const next = path.join(dir, `${baseName}${suffix} (${counter})${ext}`);
    if (!fs.existsSync(next)) return next;
    counter += 1;
  }
}

function getUniqueBackupPath(backupRoot: string, relativePath: string): string {
  const candidate = path.join(backupRoot, relativePath);
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  const parsed = path.parse(candidate);
  let counter = 1;
  while (true) {
    const next = path.join(parsed.dir, `${parsed.name} (${counter})${parsed.ext}`);
    if (!fs.existsSync(next)) return next;
    counter += 1;
  }
}

export async function restoreCreationTimeWindows(
  targetPath: string,
  birthtimeMs: number
): Promise<void> {
  if (process.platform !== 'win32' || !Number.isFinite(birthtimeMs) || birthtimeMs <= 0) {
    return;
  }
  const iso = new Date(birthtimeMs).toISOString();
  const script = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$p = [Console]::In.ReadLine()
if ($p -and (Test-Path -LiteralPath $p)) {
  (Get-Item -LiteralPath $p).CreationTimeUtc = [DateTimeOffset]::Parse('${iso}').UtcDateTime
}
`.trim();

  try {
    await new Promise<void>((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true }
      );
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.write(`${targetPath}\n`, 'utf8');
      child.stdin.end();
    });
  } catch {
    // Non-fatal
  }
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 4000,
        stdio: 'ignore'
      });
      return;
    } catch {
      // fallback below
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore already exited
  }
}

export function checkSufficientDiskSpace(
  targetDir: string,
  requiredBytes: number
): { ok: boolean; freeBytes: number; requiredBytes: number } {
  try {
    const checkTarget = fs.existsSync(targetDir)
      ? targetDir
      : path.parse(path.resolve(targetDir)).root || targetDir;
    const stat = fs.statfsSync(checkTarget);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return {
      ok: freeBytes >= requiredBytes,
      freeBytes,
      requiredBytes
    };
  } catch {
    return { ok: true, freeBytes: 0, requiredBytes };
  }
}

export async function transferBackupAsync(
  stagingPath: string,
  backupPath: string
): Promise<void> {
  const backupTmpPath = `${backupPath}.__vc_bak_tmp`;
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  const srcStat = await fs.promises.stat(stagingPath);

  try {
    await fs.promises.copyFile(stagingPath, backupTmpPath);
    const destStat = await fs.promises.stat(backupTmpPath);
    if (destStat.size !== srcStat.size) {
      throw new Error(
        `Backup size mismatch (${destStat.size} bytes vs ${srcStat.size} bytes)`
      );
    }
    await renameWithRetry(backupTmpPath, backupPath);
    await fs.promises.unlink(stagingPath);
  } catch (err) {
    try {
      if (fs.existsSync(backupTmpPath)) {
        await fs.promises.unlink(backupTmpPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export class CompressionEngine {
  private activeChild: ChildProcess | null = null;
  private activeTmpPath: string | null = null;
  private activeSettings: AppSettings | null = null;
  private stopRequested = false;
  private stopAfterCurrentRequested = false;
  private skipCurrentRequested = false;
  private running = false;
  private powerBlockerId: number | null = null;
  private postJobTimer: NodeJS.Timeout | null = null;
  private postJobCancelled = false;

  private backupQueue: Array<() => Promise<void>> = [];
  private backupWorkerPromise: Promise<void> | null = null;
  private pendingBackupCount = 0;
  private backupSlotResolvers: Array<() => void> = [];

  private state: CompressionProgressEvent = {
    runId: 0,
    running: false,
    state: 'idle',
    currentIndex: 0,
    totalFiles: 0,
    currentFileProgressPct: 0,
    fps: 0,
    speedMultiplier: 0,
    batchProgressPct: 0,
    completedFiles: 0,
    replacedCount: 0,
    keptOriginalCount: 0,
    failedCount: 0,
    skippedCount: 0,
    savedBytesSoFar: 0,
    originalBytesProcessed: 0,
    rollingEtaSec: null,
    elapsedSec: 0,
    pendingBackups: 0,
    postJobCountdownSec: null
  };

  private listeners = new Set<(event: CompressionProgressEvent) => void>();

  onProgress(cb: (event: CompressionProgressEvent) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(patch?: Partial<CompressionProgressEvent>): void {
    if (patch) {
      this.state = { ...this.state, ...patch };
    }
    const snapshot = { ...this.state };
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch {
        // ignore listener errors
      }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  getState(): CompressionProgressEvent {
    return { ...this.state };
  }

  updateLiveControls(patch: { quietMode?: boolean; postJobAction?: PostJobAction }): void {
    if (!this.running || !this.activeSettings) return;

    if (patch.quietMode !== undefined) {
      this.activeSettings.quietMode = patch.quietMode;
      if (this.activeChild?.pid) {
        try {
          os.setPriority(
            this.activeChild.pid,
            patch.quietMode
              ? os.constants.priority.PRIORITY_BELOW_NORMAL
              : os.constants.priority.PRIORITY_NORMAL
          );
        } catch {
          // non-fatal
        }
      }
    }

    if (patch.postJobAction !== undefined) {
      this.activeSettings.postJobAction = patch.postJobAction;
      this.emit({ postJobAction: patch.postJobAction });
    }
  }

  private notifyBackupSlot(): void {
    const resolvers = this.backupSlotResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  private waitForBackupSlot(): Promise<void> {
    if (this.pendingBackupCount < 2) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.backupSlotResolvers.push(resolve);
    });
  }

  private enqueueCrossDriveBackup(stagingPath: string, backupPath: string): void {
    this.pendingBackupCount += 1;
    this.emit({ pendingBackups: this.pendingBackupCount });

    this.backupQueue.push(async () => {
      try {
        await transferBackupAsync(stagingPath, backupPath);
      } catch {
        // Safeguard: stagingPath remains intact on source drive if copy fails
      } finally {
        this.pendingBackupCount = Math.max(0, this.pendingBackupCount - 1);
        this.emit({ pendingBackups: this.pendingBackupCount });
        this.notifyBackupSlot();
      }
    });

    if (!this.backupWorkerPromise) {
      this.backupWorkerPromise = this.runBackupWorker();
    }
  }

  private async runBackupWorker(): Promise<void> {
    try {
      while (this.backupQueue.length > 0) {
        const task = this.backupQueue.shift()!;
        await task();
      }
    } finally {
      this.backupWorkerPromise = null;
      this.notifyBackupSlot();
    }
  }

  private async drainBackupQueue(): Promise<void> {
    if (this.backupWorkerPromise) {
      await this.backupWorkerPromise;
    }
  }

  stopAfterCurrent(): void {
    if (!this.running) return;
    this.stopAfterCurrentRequested = true;
    this.emit({ state: 'stopping_after_current' });
  }

  skipCurrent(): void {
    if (!this.running) return;
    this.skipCurrentRequested = true;
    if (this.activeChild?.pid) {
      killProcessTree(this.activeChild.pid);
    }
  }

  async stopImmediately(): Promise<void> {
    this.cancelPostJobAction();
    if (!this.running) {
      return;
    }
    this.stopRequested = true;
    if (this.activeChild?.pid) {
      killProcessTree(this.activeChild.pid);
    }
    if (this.activeTmpPath) {
      await deleteFileWithRetry(this.activeTmpPath, 6, 100);
    }
  }

  cleanupOnQuitSync(): void {
    this.cancelPostJobAction();
    this.stopRequested = true;
    if (this.activeChild?.pid) {
      killProcessTree(this.activeChild.pid);
    }
    if (this.activeTmpPath) {
      deleteFileSyncBestEffort(this.activeTmpPath);
      this.activeTmpPath = null;
    }
    this.releasePowerBlocker();
  }

  cancelPostJobAction(): void {
    this.postJobCancelled = true;
    if (this.postJobTimer) {
      clearInterval(this.postJobTimer);
      this.postJobTimer = null;
    }
    if (this.state.postJobCountdownSec !== null && this.state.postJobCountdownSec !== undefined) {
      this.emit({ postJobCountdownSec: null });
    }
  }

  private releasePowerBlocker(): void {
    if (this.powerBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(this.powerBlockerId)) {
          powerSaveBlocker.stop(this.powerBlockerId);
        }
      } catch {
        // ignore
      }
      this.powerBlockerId = null;
    }
  }

  async runBatch(params: {
    items: ScannedFileItem[];
    settings: AppSettings;
    hardware: HardwareProfile;
    db: SafeShrinkDatabase;
  }): Promise<CompressionProgressEvent> {
    if (this.running) {
      throw new Error('Compression batch is already running');
    }

    const queuedItems = params.items.filter((i) => i.status === 'QUEUED' && i.probe);
    if (queuedItems.length === 0) {
      throw new Error('No queued videos to compress');
    }

    const binaries = getBinaryPaths();
    if (!binaries.ffmpegExists || !binaries.ffprobeExists) {
      throw new Error('FFmpeg or FFprobe executable not found');
    }

    this.running = true;
    this.stopRequested = false;
    this.stopAfterCurrentRequested = false;
    this.skipCurrentRequested = false;
    this.postJobCancelled = false;
    this.activeSettings = {
      ...params.settings,
      customOptions: { ...params.settings.customOptions }
    };

    const roots = Array.from(new Set(queuedItems.map((i) => i.rootPath)));
    const runId = params.db.createRun({
      roots,
      qualityProfile: this.activeSettings.qualityProfile,
      speedMode: this.activeSettings.speedMode,
      disposalMode: this.activeSettings.disposalMode,
      totalFiles: queuedItems.length
    });

    const batchStartMs = Date.now();
    const totalMediaDurationSec = queuedItems.reduce(
      (sum, item) => sum + (item.probe?.durationSec ?? 0),
      0
    );
    let completedMediaDurationSec = 0;

    if (this.activeSettings.preventSleep) {
      try {
        this.powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      } catch {
        this.powerBlockerId = null;
      }
    }

    this.emit({
      runId,
      running: true,
      state: 'running',
      currentIndex: 0,
      totalFiles: queuedItems.length,
      currentFileProgressPct: 0,
      fps: 0,
      speedMultiplier: 0,
      batchProgressPct: 0,
      completedFiles: 0,
      replacedCount: 0,
      keptOriginalCount: 0,
      failedCount: 0,
      skippedCount: 0,
      savedBytesSoFar: 0,
      originalBytesProcessed: 0,
      rollingEtaSec: null,
      elapsedSec: 0,
      pendingBackups: 0,
      errorMessage: undefined,
      lastEvent: undefined,
      postJobCountdownSec: null,
      postJobAction: this.activeSettings.postJobAction
    });

    let replacedCount = 0;
    let keptOriginalCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let savedBytesSoFar = 0;
    let originalBytesProcessed = 0;
    let completedFiles = 0;

    try {
      for (let i = 0; i < queuedItems.length; i++) {
        if (this.stopRequested || this.stopAfterCurrentRequested) {
          break;
        }

        while (!this.stopRequested && this.pendingBackupCount >= 2) {
          await this.waitForBackupSlot();
        }
        if (this.stopRequested || this.stopAfterCurrentRequested) {
          break;
        }

        const item = queuedItems[i];
        const srcProbe = item.probe!;
        const liveSettings = this.activeSettings!;
        this.skipCurrentRequested = false;

        const parsed = path.parse(item.filePath);
        const tmpPath = path.join(parsed.dir, `${parsed.name}.__vc_tmp.mp4`);
        const finalPath = path.join(parsed.dir, `${parsed.name}.mp4`);

        // Pre-encode low disk space guard
        const estSavedBytes = item.estimate?.estimatedSavedBytes ?? 0;
        const requiredOutputBytes = Math.max(
          300 * 1024 * 1024,
          Math.ceil((item.sizeBytes - estSavedBytes) * 1.25) + 150 * 1024 * 1024
        );
        let diskFailureReason: string | null = null;
        const outputDiskCheck = checkSufficientDiskSpace(parsed.dir, requiredOutputBytes);
        if (!outputDiskCheck.ok) {
          const needMb = Math.ceil(outputDiskCheck.requiredBytes / (1024 * 1024));
          const freeMb = Math.floor(outputDiskCheck.freeBytes / (1024 * 1024));
          diskFailureReason = `Not enough free space on drive (need ${needMb} MB, only ${freeMb} MB free) — empty Recycle Bin or free space`;
        } else if (
          liveSettings.disposalMode === 'backup_folder' &&
          liveSettings.backupFolderPath?.trim()
        ) {
          const customBackup = liveSettings.backupFolderPath.trim();
          const srcRoot = path.parse(path.resolve(item.filePath)).root.toLowerCase();
          const bakRoot = path.parse(path.resolve(customBackup)).root.toLowerCase();
          if (srcRoot !== bakRoot) {
            const bakCheck = checkSufficientDiskSpace(
              customBackup,
              item.sizeBytes + 150 * 1024 * 1024
            );
            if (!bakCheck.ok) {
              const needMb = Math.ceil(bakCheck.requiredBytes / (1024 * 1024));
              const freeMb = Math.floor(bakCheck.freeBytes / (1024 * 1024));
              diskFailureReason = `Not enough free space on backup drive (need ${needMb} MB, only ${freeMb} MB free) — empty Recycle Bin or free space`;
            }
          }
        }

        if (diskFailureReason) {
          failedCount += 1;
          completedFiles += 1;
          completedMediaDurationSec += srcProbe.durationSec;

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: item.sizeBytes,
            mtimeMs: item.mtimeMs,
            status: 'FAILED_ENCODE',
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            durationSec: srcProbe.durationSec,
            qualityProfile: liveSettings.qualityProfile,
            speedMode: liveSettings.speedMode,
            disposalMode: liveSettings.disposalMode,
            notes: diskFailureReason
          });

          this.emit({
            currentIndex: i + 1,
            currentFilePath: item.filePath,
            currentFileName: item.fileName,
            failedCount,
            completedFiles,
            batchProgressPct: Math.round((completedFiles / queuedItems.length) * 1000) / 10,
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status: 'FAILED_ENCODE',
              sizeBefore: item.sizeBytes,
              message: diskFailureReason
            },
            currentFileStatus: 'FAILED_ENCODE'
          });
          continue;
        }

        this.activeTmpPath = tmpPath;

        deleteFileSyncBestEffort(tmpPath);

        this.emit({
          currentIndex: i + 1,
          currentFilePath: item.filePath,
          currentFileName: item.fileName,
          currentFileStatus: 'ENCODING',
          currentFileProgressPct: 0,
          fps: 0,
          speedMultiplier: 0,
          elapsedSec: Math.round((Date.now() - batchStartMs) / 1000)
        });

        const fileStartMs = Date.now();
        const isGpuCandidate =
          liveSettings.speedMode !== 'max_cpu' &&
          params.hardware.availableEncoders.some(
            (e) => e.endsWith('_nvenc') || e.endsWith('_qsv') || e.endsWith('_amf')
          );

        let encodeResult = await this.runSingleEncode({
          ffmpegPath: binaries.ffmpeg,
          inputPath: item.filePath,
          outputPath: tmpPath,
          probe: srcProbe,
          settings: liveSettings,
          hardware: params.hardware,
          useHwDecode: isGpuCandidate,
          onTelemetry: (outTimeSec, fps, speedMult) => {
            const pct = Math.min(
              99.5,
              Math.max(0, (outTimeSec / Math.max(0.1, srcProbe.durationSec)) * 100)
            );
            const doneMediaSec = completedMediaDurationSec + outTimeSec;
            const elapsedSec = (Date.now() - batchStartMs) / 1000;
            let rollingEtaSec: number | null = null;
            if (doneMediaSec > 1 && elapsedSec > 0.5) {
              const rate = doneMediaSec / elapsedSec; // media sec per wall sec
              const remainingMedia = Math.max(0, totalMediaDurationSec - doneMediaSec);
              rollingEtaSec = Math.round(remainingMedia / Math.max(0.05, rate));
            }
            const batchProgressPct = Math.min(
              99.9,
              Math.round(
                ((completedFiles + pct / 100) / queuedItems.length) * 1000
              ) / 10
            );
            this.emit({
              currentFileProgressPct: Math.round(pct * 10) / 10,
              fps,
              speedMultiplier: speedMult,
              batchProgressPct,
              rollingEtaSec,
              elapsedSec: Math.round(elapsedSec)
            });
          }
        });

        // Hardware decode fallback -> retry once with CPU decode + GPU encode
        if (
          !this.stopRequested &&
          !this.skipCurrentRequested &&
          isGpuCandidate &&
          encodeResult.exitCode !== 0
        ) {
          await deleteFileWithRetry(tmpPath, 5, 100);
          encodeResult = await this.runSingleEncode({
            ffmpegPath: binaries.ffmpeg,
            inputPath: item.filePath,
            outputPath: tmpPath,
            probe: srcProbe,
            settings: this.activeSettings!,
            hardware: params.hardware,
            useHwDecode: false,
            onTelemetry: (outTimeSec, fps, speedMult) => {
              const pct = Math.min(
                99.5,
                Math.max(0, (outTimeSec / Math.max(0.1, srcProbe.durationSec)) * 100)
              );
              const doneMediaSec = completedMediaDurationSec + outTimeSec;
              const elapsedSec = (Date.now() - batchStartMs) / 1000;
              let rollingEtaSec: number | null = null;
              if (doneMediaSec > 1 && elapsedSec > 0.5) {
                const rate = doneMediaSec / elapsedSec;
                const remainingMedia = Math.max(0, totalMediaDurationSec - doneMediaSec);
                rollingEtaSec = Math.round(remainingMedia / Math.max(0.05, rate));
              }
              this.emit({
                currentFileProgressPct: Math.round(pct * 10) / 10,
                fps,
                speedMultiplier: speedMult,
                elapsedSec: Math.round(elapsedSec),
                rollingEtaSec
              });
            }
          });
        }

        const encodeSec = Math.round(((Date.now() - fileStartMs) / 1000) * 10) / 10;

        if (this.stopRequested || this.skipCurrentRequested) {
          await deleteFileWithRetry(tmpPath, 6, 100);
          this.activeTmpPath = null;

          const status: FileStatus = 'CANCELLED';
          const msg = this.stopRequested
            ? 'Stopped safely by user; original untouched'
            : 'Skipped current file; original untouched';

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: item.sizeBytes,
            mtimeMs: item.mtimeMs,
            status,
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            durationSec: srcProbe.durationSec,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: liveSettings.qualityProfile,
            speedMode: liveSettings.speedMode,
            disposalMode: liveSettings.disposalMode,
            notes: msg
          });

          if (this.skipCurrentRequested) {
            skippedCount += 1;
            completedFiles += 1;
            completedMediaDurationSec += srcProbe.durationSec;
          }

          const entry: RunLogEntry = {
            timestamp: new Date().toISOString(),
            filePath: item.filePath,
            fileName: item.fileName,
            status,
            sizeBefore: item.sizeBytes,
            message: msg
          };
          this.emit({
            skippedCount,
            completedFiles,
            lastEvent: entry,
            currentFileStatus: status
          });

          if (this.stopRequested) break;
          continue;
        }

        // 4-point Verification Gate
        this.emit({ currentFileStatus: 'VERIFYING', currentFileProgressPct: 100 });
        const verifySettings = this.activeSettings!;
        const minSavings = getEffectiveMinSavingsPercent(verifySettings);
        const verification = await verifyEncodedOutput({
          ffprobePath: binaries.ffprobe,
          tempPath: tmpPath,
          originalBytes: item.sizeBytes,
          srcProbe,
          minSavingsPercent: minSavings,
          exitCode: encodeResult.exitCode,
          cancelled: false
        });

        if (!verification.ok) {
          await deleteFileWithRetry(tmpPath, 6, 100);
          this.activeTmpPath = null;

          const status: FileStatus = verification.keptOriginal
            ? 'KEPT_ORIGINAL'
            : encodeResult.exitCode !== 0
              ? 'FAILED_ENCODE'
              : 'FAILED_VERIFY';

          if (verification.keptOriginal) {
            keptOriginalCount += 1;
          } else {
            failedCount += 1;
          }
          completedFiles += 1;
          completedMediaDurationSec += srcProbe.durationSec;
          originalBytesProcessed += item.sizeBytes;

          const note = verification.keptOriginal
            ? verification.reason
            : `${verification.reason ?? 'Encode failed'}${encodeResult.stderrTail ? ` — ${encodeResult.stderrTail}` : ''}`;

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: item.sizeBytes,
            mtimeMs: item.mtimeMs,
            fileSizeAfter: verification.outputBytes ?? null,
            savedBytes: verification.savedBytes ?? null,
            savedPct: verification.savedPct ?? null,
            status,
            codecBefore: srcProbe.codec,
            codecAfter: verification.outProbe?.codec ?? null,
            width: srcProbe.width,
            height: srcProbe.height,
            durationSec: srcProbe.durationSec,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: verifySettings.qualityProfile,
            speedMode: verifySettings.speedMode,
            disposalMode: verifySettings.disposalMode,
            notes: note
          });

          const entry: RunLogEntry = {
            timestamp: new Date().toISOString(),
            filePath: item.filePath,
            fileName: item.fileName,
            status,
            sizeBefore: item.sizeBytes,
            sizeAfter: verification.outputBytes,
            savedBytes: verification.savedBytes,
            savedPct: verification.savedPct,
            message: note
          };

          this.emit({
            keptOriginalCount,
            failedCount,
            completedFiles,
            originalBytesProcessed,
            batchProgressPct: Math.round((completedFiles / queuedItems.length) * 1000) / 10,
            lastEvent: entry,
            currentFileStatus: status
          });
          continue;
        }

        // Safe Replacement (Atomic Staging Swap) + Timestamp Preservation
        let replaceRes: { ok: true; backupPath?: string; notes?: string };
        const replaceSettings = this.activeSettings!;
        try {
          replaceRes = await safeReplaceWithOriginalDisposal({
            srcPath: item.filePath,
            tmpPath,
            finalPath,
            rootPath: item.rootPath,
            relativePath: item.relativePath,
            disposalMode: replaceSettings.disposalMode,
            backupFolderPath: replaceSettings.backupFolderPath,
            onCrossDriveBackup: (sPath, bPath) => this.enqueueCrossDriveBackup(sPath, bPath)
          });
        } catch (err) {
          // Critical guard: only delete tmpPath if the original is safely back on disk
          if (fs.existsSync(item.filePath)) {
            await deleteFileWithRetry(tmpPath, 5, 100);
          }
          this.activeTmpPath = null;
          const replaceErr = err instanceof Error ? err.message : String(err);

          failedCount += 1;
          completedFiles += 1;
          completedMediaDurationSec += srcProbe.durationSec;

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: item.sizeBytes,
            mtimeMs: item.mtimeMs,
            status: 'FAILED_REPLACE',
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            durationSec: srcProbe.durationSec,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: replaceSettings.qualityProfile,
            speedMode: replaceSettings.speedMode,
            disposalMode: replaceSettings.disposalMode,
            notes: replaceErr
          });

          this.emit({
            failedCount,
            completedFiles,
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status: 'FAILED_REPLACE',
              sizeBefore: item.sizeBytes,
              message: replaceErr
            },
            currentFileStatus: 'FAILED_REPLACE'
          });
          continue;
        }

        this.activeTmpPath = null;

        const finalStat = fs.statSync(finalPath);
        const outputBytes = verification.outputBytes!;
        const savedBytes = verification.savedBytes!;
        const savedPct = verification.savedPct!;

        replacedCount += 1;
        completedFiles += 1;
        completedMediaDurationSec += srcProbe.durationSec;
        savedBytesSoFar += savedBytes;
        originalBytesProcessed += item.sizeBytes;

        params.db.insertFileRecord({
          runId,
          filePath: finalPath,
          fileSizeBefore: item.sizeBytes,
          mtimeMs: finalStat.mtimeMs,
          fileSizeAfter: outputBytes,
          savedBytes,
          savedPct,
          status: 'REPLACED',
          codecBefore: srcProbe.codec,
          codecAfter: verification.outProbe?.codec ?? encodeResult.targetCodec,
          width: verification.outProbe?.width ?? srcProbe.width,
          height: verification.outProbe?.height ?? srcProbe.height,
          durationSec: verification.outProbe?.durationSec ?? srcProbe.durationSec,
          encodeSec,
          encoderUsed: encodeResult.encoder,
          qualityProfile: replaceSettings.qualityProfile,
          speedMode: replaceSettings.speedMode,
          disposalMode: replaceSettings.disposalMode,
          notes: replaceRes.notes ?? null,
          backupPath: replaceRes.backupPath ?? null
        });

        const entry: RunLogEntry = {
          timestamp: new Date().toISOString(),
          filePath: finalPath,
          fileName: path.basename(finalPath),
          status: 'REPLACED',
          sizeBefore: item.sizeBytes,
          sizeAfter: outputBytes,
          savedBytes,
          savedPct
        };

        this.emit({
          replacedCount,
          completedFiles,
          savedBytesSoFar,
          originalBytesProcessed,
          batchProgressPct: Math.round((completedFiles / queuedItems.length) * 1000) / 10,
          elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
          lastEvent: entry,
          currentFileStatus: 'REPLACED'
        });
      }

      await this.drainBackupQueue();

      const wasManualStop = this.stopRequested || this.stopAfterCurrentRequested;
      const finalRunStatus = wasManualStop ? 'stopped' : 'completed';

      params.db.finishRun(runId, {
        replacedCount,
        savedBytes: savedBytesSoFar,
        status: finalRunStatus
      });

      const finalPostJobAction = this.activeSettings?.postJobAction ?? params.settings.postJobAction;

      this.running = false;
      this.activeSettings = null;
      this.releasePowerBlocker();

      this.emit({
        running: false,
        pendingBackups: 0,
        state: finalRunStatus,
        rollingEtaSec: 0,
        elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
        postJobAction: finalPostJobAction
      });

      // Trigger post-job action ONLY on normal completion
      if (!wasManualStop && finalPostJobAction !== 'none') {
        this.startPostJobCountdown(finalPostJobAction);
      }

      return this.getState();
    } catch (err) {
      await this.drainBackupQueue();
      const msg = err instanceof Error ? err.message : String(err);
      params.db.finishRun(runId, {
        replacedCount,
        savedBytes: savedBytesSoFar,
        status: 'error'
      });
      this.running = false;
      this.activeSettings = null;
      this.releasePowerBlocker();
      this.emit({
        running: false,
        pendingBackups: 0,
        state: 'error',
        errorMessage: msg
      });
      return this.getState();
    } finally {
      this.activeChild = null;
      this.activeTmpPath = null;
      this.activeSettings = null;
      this.running = false;
      this.releasePowerBlocker();
    }
  }

  private runSingleEncode(params: {
    ffmpegPath: string;
    inputPath: string;
    outputPath: string;
    probe: NonNullable<ScannedFileItem['probe']>;
    settings: AppSettings;
    hardware: HardwareProfile;
    useHwDecode: boolean;
    onTelemetry: (outTimeSec: number, fps: number, speedMult: number) => void;
  }): Promise<{
    exitCode: number | null;
    encoder: string;
    targetCodec: string;
    stderrTail: string;
  }> {
    const encodeSettings = this.activeSettings ?? params.settings;
    const { args, encoder, targetCodec } = buildFfmpegArgs({
      inputPath: params.inputPath,
      outputPath: params.outputPath,
      probe: params.probe,
      settings: encodeSettings,
      availableEncoders: params.hardware.availableEncoders,
      logicalCores: params.hardware.logicalCores,
      useHwDecode: params.useHwDecode,
      includeProgressPipe: true
    });

    return new Promise((resolve) => {
      const child = spawn(params.ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.activeChild = child;

      if (encodeSettings.quietMode && child.pid) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // ignore if unsupported
        }
      }

      let stdoutBuf = '';
      let stderrTail = '';
      let latestOutTimeSec = 0;
      let latestFps = 0;
      let latestSpeed = 0;
      let lastEmitMs = 0;

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          const eqIdx = line.indexOf('=');
          if (eqIdx === -1) continue;
          const k = line.slice(0, eqIdx);
          const v = line.slice(eqIdx + 1).trim();

          if (k === 'out_time_us') {
            const us = Number(v);
            if (Number.isFinite(us) && us >= 0) {
              latestOutTimeSec = us / 1_000_000;
            }
          } else if (k === 'fps') {
            const f = Number(v);
            if (Number.isFinite(f)) latestFps = Math.round(f * 10) / 10;
          } else if (k === 'speed') {
            const s = Number(v.replace(/x$/i, ''));
            if (Number.isFinite(s)) latestSpeed = Math.round(s * 100) / 100;
          } else if (k === 'progress') {
            const now = Date.now();
            if (now - lastEmitMs >= 250 || v === 'end') {
              lastEmitMs = now;
              params.onTelemetry(latestOutTimeSec, latestFps, latestSpeed);
            }
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600);
      });

      child.on('close', (code) => {
        if (this.activeChild === child) {
          this.activeChild = null;
        }
        resolve({
          exitCode: code,
          encoder,
          targetCodec,
          stderrTail: stderrTail.trim()
        });
      });

      child.on('error', (err) => {
        if (this.activeChild === child) {
          this.activeChild = null;
        }
        resolve({
          exitCode: 1,
          encoder,
          targetCodec,
          stderrTail: err.message
        });
      });
    });
  }

  private startPostJobCountdown(action: Exclude<PostJobAction, 'none'>): void {
    this.cancelPostJobAction();
    this.postJobCancelled = false;
    let remaining = 30;
    this.emit({ postJobCountdownSec: remaining, postJobAction: action });

    this.postJobTimer = setInterval(() => {
      if (this.postJobCancelled) {
        if (this.postJobTimer) clearInterval(this.postJobTimer);
        this.postJobTimer = null;
        return;
      }
      remaining -= 1;
      if (remaining > 0) {
        this.emit({ postJobCountdownSec: remaining, postJobAction: action });
      } else {
        if (this.postJobTimer) clearInterval(this.postJobTimer);
        this.postJobTimer = null;
        this.emit({ postJobCountdownSec: null });
        void this.executePostJobPowerAction(action);
      }
    }, 1000);
  }

  private async executePostJobPowerAction(action: Exclude<PostJobAction, 'none'>): Promise<void> {
    if (process.platform !== 'win32') return;
    try {
      if (action === 'shutdown') {
        await execFileAsync('shutdown.exe', ['/s', '/t', '0'], { windowsHide: true });
      } else if (action === 'sleep') {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"
          ],
          { windowsHide: true }
        );
      }
    } catch {
      // ignore power command failure
    }
  }
}

export async function safeReplaceWithOriginalDisposal(params: {
  srcPath: string;
  tmpPath: string;
  finalPath: string;
  rootPath: string;
  relativePath: string;
  disposalMode: DisposalMode;
  backupFolderPath?: string | null;
  onCrossDriveBackup?: (stagingPath: string, backupPath: string) => void;
  beforePlaceHook?: () => void;
}): Promise<{ ok: true; backupPath?: string; notes?: string }> {
  const origStat = fs.statSync(params.srcPath);
  const parsedSrc = path.parse(params.srcPath);

  // Step 1: Stage original on the same drive to verify it is not locked before swapping
  const stagingPath = getUniqueSiblingPath(
    parsedSrc.dir,
    parsedSrc.name,
    '.__vc_orig_tmp',
    parsedSrc.ext
  );
  await renameWithRetry(params.srcPath, stagingPath);

  // Step 2: Place compressed output into finalPath; rollback immediately on any error
  try {
    params.beforePlaceHook?.();
    await renameWithRetry(params.tmpPath, params.finalPath);
  } catch (err) {
    try {
      await renameWithRetry(stagingPath, params.srcPath);
    } catch {
      // best effort rollback
    }
    throw err;
  }

  // Step 3: Restore original timestamps on finalPath (non-fatal)
  try {
    fs.utimesSync(params.finalPath, origStat.atime, origStat.mtime);
  } catch {
    // non-fatal
  }
  await restoreCreationTimeWindows(params.finalPath, origStat.birthtimeMs);

  // Verify finalPath is confirmed on disk with size > 0 before disposing staged original
  const finalStat = fs.statSync(params.finalPath);
  if (finalStat.size <= 0) {
    throw new Error('Final output is missing or empty after placement');
  }

  // Step 4: Dispose staged original safely
  let backupPath: string | undefined;
  let notes: string | undefined;

  if (params.disposalMode === 'recycle_bin') {
    const readablePath = getUniqueSiblingPath(
      parsedSrc.dir,
      parsedSrc.name,
      ' (original)',
      parsedSrc.ext
    );
    await renameWithRetry(stagingPath, readablePath);
    try {
      await shell.trashItem(readablePath);
    } catch (err) {
      notes = `Replaced cleanly, but Recycle Bin move failed (${err instanceof Error ? err.message : String(err)}); original kept at ${path.basename(readablePath)}`;
    }
  } else if (params.disposalMode === 'backup_folder') {
    const customDir = params.backupFolderPath?.trim();
    const driveTag = parsedSrc.root
      ? `${parsedSrc.root.replace(/[:\\/]+/g, '') || 'Root'}_Drive`
      : 'Local_Drive';
    const backupRoot = customDir
      ? path.join(customDir, driveTag)
      : path.join(params.rootPath, '_SafeShrink_Backups');
    backupPath = getUniqueBackupPath(backupRoot, params.relativePath);
    const srcDriveRoot = path.parse(path.resolve(stagingPath)).root.toLowerCase();
    const dstDriveRoot = path.parse(path.resolve(backupPath)).root.toLowerCase();
    const isCrossDrive = srcDriveRoot !== dstDriveRoot;

    if (isCrossDrive && params.onCrossDriveBackup) {
      params.onCrossDriveBackup(stagingPath, backupPath);
    } else if (isCrossDrive) {
      await transferBackupAsync(stagingPath, backupPath);
    } else {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      try {
        await renameWithRetry(stagingPath, backupPath);
      } catch {
        await transferBackupAsync(stagingPath, backupPath);
      }
    }
  } else {
    fs.unlinkSync(stagingPath);
  }

  return { ok: true, backupPath, notes };
}

export function getBackupStatsForRoots(
  db: SafeShrinkDatabase,
  customBackupFolder?: string | null
): BackupStats {
  const history = db.queryHistory({ limit: 500 });
  const backupRoots = new Set<string>();
  const customTrimmed = customBackupFolder?.trim();
  const customNorm = customTrimmed ? normalizeMediaPath(customTrimmed) : null;
  let totalBackupBytes = 0;
  let backupCount = 0;

  for (const row of history.rows) {
    if (row.backup_path && fs.existsSync(row.backup_path)) {
      backupCount += 1;
      try {
        totalBackupBytes += fs.statSync(row.backup_path).size;
      } catch {
        // ignore
      }
      const marker = `${path.sep}_SafeShrink_Backups${path.sep}`;
      const idx = row.backup_path.indexOf(marker);
      if (idx !== -1) {
        backupRoots.add(row.backup_path.slice(0, idx + `_SafeShrink_Backups`.length + 1));
      } else if (
        customTrimmed &&
        customNorm &&
        normalizeMediaPath(row.backup_path).startsWith(`${customNorm}${path.sep}`)
      ) {
        backupRoots.add(customTrimmed);
      } else {
        backupRoots.add(path.dirname(row.backup_path));
      }
    }
  }

  if (customTrimmed && fs.existsSync(customTrimmed) && backupRoots.size === 0) {
    backupRoots.add(customTrimmed);
  }

  return {
    backupCount,
    backupRoots: Array.from(backupRoots),
    totalBackupBytes
  };
}

export function clearBackupsFromRoots(
  db: SafeShrinkDatabase,
  customBackupFolder?: string | null
): {
  deletedCount: number;
  freedBytes: number;
} {
  const stats = getBackupStatsForRoots(db, customBackupFolder);
  const seen = new Set<string>();
  let deletedCount = 0;
  let freedBytes = 0;

  const walkDelete = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDelete(full);
        try {
          fs.rmdirSync(full);
        } catch {
          // ignore non-empty
        }
      } else if (entry.isFile()) {
        try {
          const s = fs.statSync(full);
          fs.unlinkSync(full);
          deletedCount += 1;
          freedBytes += s.size;
        } catch {
          // ignore
        }
      }
    }
  };

  for (const root of stats.backupRoots) {
    const norm = normalizeMediaPath(root);
    if (seen.has(norm)) continue;
    seen.add(norm);
    walkDelete(root);
    if (!customBackupFolder || normalizeMediaPath(customBackupFolder) !== norm) {
      try {
        fs.rmdirSync(root);
      } catch {
        // ignore
      }
    }
  }

  return { deletedCount, freedBytes };
}
