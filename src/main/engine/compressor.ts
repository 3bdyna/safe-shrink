import { powerSaveBlocker, shell } from 'electron';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildHardwareSignature,
  getEffectiveMinSavingsPercent,
  getEffectiveQualityValue,
  isGpuEncoder,
  selectEncoderForSettings
} from '../../shared/presets';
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
import { estimateFileCompression } from '../scanner/estimator';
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

const TRANSIENT_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'UNKNOWN']);

async function renameWithRetry(src: string, dest: string, retries = 10): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (i === retries - 1 || (code && !TRANSIENT_RENAME_CODES.has(code))) {
        throw err;
      }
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

interface TimestampWorkerRequest {
  payload: string;
  resolve: () => void;
}

class WindowsTimestampWorker {
  private child: ChildProcess | null = null;
  private queue: TimestampWorkerRequest[] = [];
  private active: TimestampWorkerRequest | null = null;
  private activeTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private stdoutBuf = '';

  private ensureProcess(): ChildProcess | null {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const script = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq '__EXIT__') { break }
  try {
    $req = $line | ConvertFrom-Json
    if ($req.path -and (Test-Path -LiteralPath $req.path)) {
      (Get-Item -LiteralPath $req.path -Force).CreationTimeUtc = [DateTimeOffset]::Parse($req.iso).UtcDateTime
    }
  } catch {}
  [Console]::Out.WriteLine('OK')
}
`.trim();

    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
      );
      this.child = child;
      this.stdoutBuf = '';

      child.stdout?.on('data', (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString('utf8');
        const lines = this.stdoutBuf.split(/\r?\n/);
        this.stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim() === 'OK' && this.active) {
            if (this.activeTimer) clearTimeout(this.activeTimer);
            this.activeTimer = null;
            const done = this.active;
            this.active = null;
            done.resolve();
            this.pump();
          }
        }
      });

      const handleExit = (): void => {
        if (this.child === child) {
          this.child = null;
        }
        if (this.activeTimer) {
          clearTimeout(this.activeTimer);
          this.activeTimer = null;
        }
        if (this.active) {
          const done = this.active;
          this.active = null;
          done.resolve();
        }
        while (this.queue.length > 0) {
          this.queue.shift()?.resolve();
        }
      };

      child.on('close', handleExit);
      child.on('error', handleExit);
      return child;
    } catch {
      return null;
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0) {
        this.shutdown();
      }
    }, 15000);
    this.idleTimer.unref?.();
  }

  private pump(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) {
      this.scheduleIdleShutdown();
      return;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.ensureProcess();
    if (!child || !child.stdin || child.stdin.destroyed) {
      next.resolve();
      this.pump();
      return;
    }

    this.active = next;
    this.activeTimer = setTimeout(() => {
      if (this.active === next) {
        this.active = null;
        this.shutdown();
        next.resolve();
      }
    }, 3500);

    try {
      child.stdin.write(`${next.payload}\n`, 'utf8');
    } catch {
      if (this.activeTimer) clearTimeout(this.activeTimer);
      this.activeTimer = null;
      this.active = null;
      next.resolve();
      this.pump();
    }
  }

  setCreationTime(targetPath: string, iso: string): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({
        payload: JSON.stringify({ path: targetPath, iso }),
        resolve
      });
      this.pump();
    });
  }

  shutdown(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin?.write('__EXIT__\n');
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

const windowsTimestampWorker = new WindowsTimestampWorker();

export function shutdownTimestampHelper(): void {
  windowsTimestampWorker.shutdown();
}

export async function restoreCreationTimeWindows(
  targetPath: string,
  birthtimeMs: number
): Promise<void> {
  if (process.platform !== 'win32' || !Number.isFinite(birthtimeMs) || birthtimeMs <= 0) {
    return;
  }
  const iso = new Date(birthtimeMs).toISOString();
  try {
    await windowsTimestampWorker.setCreationTime(targetPath, iso);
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
    if (!fs.existsSync(checkTarget)) {
      return { ok: false, freeBytes: 0, requiredBytes };
    }
    const stat = fs.statfsSync(checkTarget);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return {
      ok: freeBytes >= requiredBytes,
      freeBytes,
      requiredBytes
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENODEV' || code === 'EIO') {
      return { ok: false, freeBytes: 0, requiredBytes };
    }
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
    try {
      await fs.promises.utimes(backupTmpPath, srcStat.atime, srcStat.mtime);
    } catch {
      // non-fatal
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
    currentFileEtaSec: null,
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
    return this.running || this.pendingBackupCount > 0;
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

  private enqueueCrossDriveBackup(
    stagingPath: string,
    backupPath: string,
    db: SafeShrinkDatabase,
    recordId: number,
    fileName: string,
    sizeBefore: number
  ): void {
    this.pendingBackupCount += 1;
    this.emit({ pendingBackups: this.pendingBackupCount });

    this.backupQueue.push(async () => {
      try {
        await transferBackupAsync(stagingPath, backupPath);
      } catch (err) {
        const msg = `Cross-drive backup failed (${err instanceof Error ? err.message : String(err)}); original kept safely at ${path.basename(stagingPath)}`;
        try {
          db.updateFileRecordBackupFailure(recordId, msg);
        } catch {
          // ignore if DB already closing
        }
        this.emit({
          lastEvent: {
            timestamp: new Date().toISOString(),
            filePath: stagingPath,
            fileName,
            status: 'REPLACED',
            sizeBefore,
            message: msg
          }
        });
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
    const nextEta =
      this.state.currentFileEtaSec !== undefined && this.state.currentFileEtaSec !== null
        ? this.state.currentFileEtaSec
        : this.state.rollingEtaSec;
    this.emit({ state: 'stopping_after_current', rollingEtaSec: nextEta });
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
    const tmpToClean = this.activeTmpPath;
    if (tmpToClean) {
      await deleteFileWithRetry(tmpToClean, 6, 100);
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
    shutdownTimestampHelper();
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
    const hwSignature = buildHardwareSignature(params.hardware);

    // Pre-calculate per-file work weights (encode seconds + overhead seconds)
    const estEncodeSecs: number[] = [];
    const estOverheadSecs: number[] = [];
    for (const qItem of queuedItems) {
      const est =
        qItem.estimate && qItem.estimate.estimatedEncodeSec !== undefined
          ? qItem.estimate
          : estimateFileCompression(
              qItem.sizeBytes,
              qItem.probe!,
              this.activeSettings,
              params.hardware
            );
      estEncodeSecs.push(Math.max(0.5, est.estimatedEncodeSec ?? Math.max(0.5, est.estimatedDurationSec - 1)));
      estOverheadSecs.push(Math.max(0.3, est.estimatedOverheadSec ?? 1.2));
    }

    const totalWorkSec = Math.max(
      1,
      estEncodeSecs.reduce((acc, v, idx) => acc + v + estOverheadSecs[idx], 0)
    );
    let completedWorkSec = 0;

    // Empirical live calibration across completed files in this batch (never poisoned by skip/fail)
    let batchRatioEma = 1.0;
    let calibratedCompletions = 0;
    let overheadEmaSec =
      estOverheadSecs.reduce((a, b) => a + b, 0) / Math.max(1, estOverheadSecs.length);

    let lastDisplayedRollingEta: number | null = Math.round(totalWorkSec);

    const remainingWorkAfterIndex = (idx: number, liveRatio: number): number => {
      if (this.stopAfterCurrentRequested) return 0;
      let rem = 0;
      for (let j = idx + 1; j < queuedItems.length; j++) {
        rem += estEncodeSecs[j] * liveRatio + overheadEmaSec;
      }
      return rem;
    };

    const computeBatchPct = (activeIndex: number, activeFrac: number): number => {
      const activeWork =
        activeIndex >= 0 && activeIndex < queuedItems.length
          ? (estEncodeSecs[activeIndex] + estOverheadSecs[activeIndex]) *
            Math.max(0, Math.min(1, activeFrac))
          : 0;
      return Math.min(99.9, Math.round(((completedWorkSec + activeWork) / totalWorkSec) * 1000) / 10);
    };

    const smoothRollingEta = (rawSec: number, force = false): number => {
      const clamped = Math.max(0, Math.round(rawSec));
      if (force || lastDisplayedRollingEta === null) {
        lastDisplayedRollingEta = clamped;
        return clamped;
      }
      // Dampen sudden upward/downward jitter while staying responsive
      const diff = clamped - lastDisplayedRollingEta;
      const step = Math.abs(diff) <= 2 ? diff : Math.round(diff * 0.45);
      lastDisplayedRollingEta = Math.max(0, lastDisplayedRollingEta + step);
      return lastDisplayedRollingEta;
    };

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
      currentFileEtaSec: Math.round(estEncodeSecs[0] + estOverheadSecs[0]),
      rollingEtaSec: Math.round(totalWorkSec),
      elapsedSec: 0,
      pendingBackups: 0,
      errorMessage: undefined,
      lastEvent: undefined,
      postJobCountdownSec: null,
      postJobAction: this.activeSettings.postJobAction
    });

    // 1s heartbeat keeps elapsedSec & countdown smooth during lookahead / VERIFYING / backup drain
    let lastTelemetryEmitMs = Date.now();
    const heartbeatTimer = setInterval(() => {
      if (!this.running) return;
      const now = Date.now();
      if (now - lastTelemetryEmitMs >= 950) {
        const nextFileEta =
          this.state.currentFileEtaSec !== undefined &&
          this.state.currentFileEtaSec !== null &&
          this.state.currentFileEtaSec > 1
            ? this.state.currentFileEtaSec - 1
            : this.state.currentFileEtaSec;
        const nextBatchEta =
          this.state.rollingEtaSec !== null && this.state.rollingEtaSec > 1
            ? this.state.rollingEtaSec - 1
            : this.state.rollingEtaSec;
        if (nextBatchEta !== null) {
          lastDisplayedRollingEta = nextBatchEta;
        }
        this.emit({
          elapsedSec: Math.round((now - batchStartMs) / 1000),
          currentFileEtaSec: nextFileEta,
          rollingEtaSec: nextBatchEta
        });
      }
    }, 1000);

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

        // Re-stat source file in case it was moved/deleted/modified after scan
        let liveSizeBytes = item.sizeBytes;
        let liveMtimeMs = item.mtimeMs;
        try {
          const freshStat = fs.statSync(item.filePath);
          if (freshStat.size <= 0) {
            throw new Error('Source video is empty (0 bytes)');
          }
          liveSizeBytes = freshStat.size;
          liveMtimeMs = freshStat.mtimeMs;
        } catch (err) {
          const missingReason = `Source file unavailable: ${err instanceof Error ? err.message : String(err)}`;
          failedCount += 1;
          completedFiles += 1;
          completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            status: 'FAILED_ENCODE',
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            qualityProfile: liveSettings.qualityProfile,
            speedMode: liveSettings.speedMode,
            disposalMode: liveSettings.disposalMode,
            quietMode: liveSettings.quietMode,
            hwSignature,
            notes: missingReason
          });

          const remEta = smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          this.emit({
            currentIndex: i + 1,
            currentFilePath: item.filePath,
            currentFileName: item.fileName,
            failedCount,
            completedFiles,
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status: 'FAILED_ENCODE',
              sizeBefore: liveSizeBytes,
              message: missingReason
            },
            currentFileStatus: 'FAILED_ENCODE'
          });
          continue;
        }

        const parsed = path.parse(item.filePath);
        const tmpPath = path.join(parsed.dir, `${parsed.name}.__vc_tmp.mp4`);
        const finalPath = path.join(parsed.dir, `${parsed.name}.mp4`);

        // Pre-encode low disk space guard using realistic predictedOutputBytes
        const predictedOut =
          item.estimate?.predictedOutputBytes ??
          Math.max(1024, liveSizeBytes - (item.estimate?.estimatedSavedBytes ?? 0));
        const requiredOutputBytes = Math.max(
          300 * 1024 * 1024,
          Math.ceil(predictedOut * 1.25) + 150 * 1024 * 1024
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
              liveSizeBytes + 150 * 1024 * 1024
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
          completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            status: 'FAILED_ENCODE',
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            qualityProfile: liveSettings.qualityProfile,
            speedMode: liveSettings.speedMode,
            disposalMode: liveSettings.disposalMode,
            quietMode: liveSettings.quietMode,
            hwSignature,
            notes: diskFailureReason
          });

          const remEta = smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          this.emit({
            currentIndex: i + 1,
            currentFilePath: item.filePath,
            currentFileName: item.fileName,
            failedCount,
            completedFiles,
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status: 'FAILED_ENCODE',
              sizeBefore: liveSizeBytes,
              message: diskFailureReason
            },
            currentFileStatus: 'FAILED_ENCODE'
          });
          continue;
        }

        this.activeTmpPath = tmpPath;
        deleteFileSyncBestEffort(tmpPath);

        const priorFileEncodeSec = estEncodeSecs[i] * batchRatioEma;
        const priorFileMediaRate = srcProbe.durationSec / Math.max(0.5, priorFileEncodeSec);
        const initFileEta = Math.max(1, Math.round(priorFileEncodeSec + overheadEmaSec));
        const initBatchEta = smoothRollingEta(
          initFileEta + remainingWorkAfterIndex(i, batchRatioEma),
          i === 0
        );

        lastTelemetryEmitMs = Date.now();
        this.emit({
          currentIndex: i + 1,
          currentFilePath: item.filePath,
          currentFileName: item.fileName,
          currentFileStatus: 'ENCODING',
          currentFileProgressPct: 0,
          fps: 0,
          speedMultiplier: 0,
          currentFileEtaSec: initFileEta,
          rollingEtaSec: initBatchEta,
          elapsedSec: Math.round((Date.now() - batchStartMs) / 1000)
        });

        const selectedEncoder = selectEncoderForSettings(
          liveSettings,
          params.hardware.availableEncoders
        );
        const isGpuCandidate = isGpuEncoder(selectedEncoder);

        let fileStartMs = Date.now();
        let prevSampleMs = fileStartMs;
        let prevOutTimeSec = 0;
        let instRateEma: number | null = null;

        const resetFileEtaTracker = (): void => {
          fileStartMs = Date.now();
          prevSampleMs = fileStartMs;
          prevOutTimeSec = 0;
          instRateEma = null;
        };

        const handleTelemetry = (outTimeSec: number, fps: number, speedMult: number): void => {
          const now = Date.now();
          lastTelemetryEmitMs = now;

          const clampedOutTime = Math.min(srcProbe.durationSec, Math.max(0, outTimeSec));
          const pct = Math.min(
            99.5,
            Math.max(0, (clampedOutTime / Math.max(0.1, srcProbe.durationSec)) * 100)
          );
          const fileElapsedSec = (now - fileStartMs) / 1000;
          const dt = (now - prevSampleMs) / 1000;
          const dOut = clampedOutTime - prevOutTimeSec;

          // Update instantaneous rate EMA (tau = 4s) after 1.2s warmup
          if (dt >= 0.2 && dOut > 0 && fileElapsedSec >= 1.2) {
            const instRate = dOut / dt;
            if (Number.isFinite(instRate) && instRate > 0.02 && instRate < 500) {
              if (instRateEma === null) {
                instRateEma = instRate;
              } else {
                const alpha = 1 - Math.exp(-dt / 4.0);
                instRateEma = instRateEma * (1 - alpha) + instRate * alpha;
              }
            }
          }
          if (dt >= 0.2) {
            prevSampleMs = now;
            prevOutTimeSec = clampedOutTime;
          }

          // Blend live rate (EMA + FFmpeg reported speedMult) smoothly with prior over first 6s
          const measuredRate =
            instRateEma !== null
              ? instRateEma
              : speedMult > 0.05
                ? speedMult
                : clampedOutTime > 0.5 && fileElapsedSec > 0.5
                  ? clampedOutTime / fileElapsedSec
                  : priorFileMediaRate;

          const ramp = Math.min(1, Math.max(0, fileElapsedSec / 6.0));
          const effRate = Math.max(0.05, priorFileMediaRate * (1 - ramp) + measuredRate * ramp);

          const remainingMedia = Math.max(0, srcProbe.durationSec - clampedOutTime);
          const remEncodeSec = remainingMedia / effRate;
          const fileEtaSec = Math.max(0, Math.round(remEncodeSec + overheadEmaSec));

          // Blend batch ratio with current file's observed ratio once stabilized
          const liveFileRatio = Math.max(
            0.2,
            Math.min(5.0, (fileElapsedSec + remEncodeSec) / Math.max(0.5, estEncodeSecs[i]))
          );
          const liveWeight =
            fileElapsedSec >= 4 ? (calibratedCompletions === 0 ? 0.65 : 0.25) : 0;
          const effBatchRatio = batchRatioEma * (1 - liveWeight) + liveFileRatio * liveWeight;

          const totalRemainingSec = fileEtaSec + remainingWorkAfterIndex(i, effBatchRatio);
          const rollingEtaSec = smoothRollingEta(totalRemainingSec);
          const batchProgressPct = computeBatchPct(i, pct / 100);

          this.emit({
            currentFileProgressPct: Math.round(pct * 10) / 10,
            fps,
            speedMultiplier: speedMult,
            batchProgressPct,
            currentFileEtaSec: fileEtaSec,
            rollingEtaSec,
            elapsedSec: Math.round((now - batchStartMs) / 1000)
          });
        };

        let encodeResult = await this.runSingleEncode({
          ffmpegPath: binaries.ffmpeg,
          inputPath: item.filePath,
          outputPath: tmpPath,
          probe: srcProbe,
          settings: liveSettings,
          hardware: params.hardware,
          useHwDecode: isGpuCandidate,
          compatibilityFallback: false,
          onTelemetry: handleTelemetry
        });

        // Hardware decode / feature fallback -> retry once with CPU decode + safe GPU flags
        if (
          !this.stopRequested &&
          !this.skipCurrentRequested &&
          isGpuCandidate &&
          encodeResult.exitCode !== 0
        ) {
          await deleteFileWithRetry(tmpPath, 5, 100);
          resetFileEtaTracker();
          encodeResult = await this.runSingleEncode({
            ffmpegPath: binaries.ffmpeg,
            inputPath: item.filePath,
            outputPath: tmpPath,
            probe: srcProbe,
            settings: this.activeSettings!,
            hardware: params.hardware,
            useHwDecode: false,
            compatibilityFallback: true,
            onTelemetry: handleTelemetry
          });
        }

        const encodeSec = Math.round(((Date.now() - fileStartMs) / 1000) * 10) / 10;
        const qualityValue = getEffectiveQualityValue(liveSettings, encodeResult.encoder as never);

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
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            status,
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: liveSettings.qualityProfile,
            qualityValue,
            speedMode: liveSettings.speedMode,
            disposalMode: liveSettings.disposalMode,
            quietMode: liveSettings.quietMode,
            audioBitrateBps: srcProbe.audioBitrateBps ?? null,
            hwSignature,
            notes: msg
          });

          if (this.skipCurrentRequested) {
            skippedCount += 1;
            completedFiles += 1;
            completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];
          }

          const remEta = this.stopRequested
            ? 0
            : smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          const entry: RunLogEntry = {
            timestamp: new Date().toISOString(),
            filePath: item.filePath,
            fileName: item.fileName,
            status,
            sizeBefore: liveSizeBytes,
            message: msg
          };
          this.emit({
            skippedCount,
            completedFiles,
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: entry,
            currentFileStatus: status
          });

          if (this.stopRequested) break;
          continue;
        }

        // 4-point Verification Gate
        const postEncodeStartMs = Date.now();
        lastTelemetryEmitMs = postEncodeStartMs;
        this.emit({
          currentFileStatus: 'VERIFYING',
          currentFileProgressPct: 100,
          currentFileEtaSec: Math.max(1, Math.round(overheadEmaSec))
        });

        const verifySettings = this.activeSettings!;
        const minSavings = getEffectiveMinSavingsPercent(verifySettings);
        const verification = await verifyEncodedOutput({
          ffprobePath: binaries.ffprobe,
          tempPath: tmpPath,
          originalBytes: liveSizeBytes,
          srcProbe,
          minSavingsPercent: minSavings,
          exitCode: encodeResult.exitCode,
          cancelled: false
        });

        // Re-check stop/skip after verification before committing replacement!
        if (this.stopRequested || this.skipCurrentRequested) {
          await deleteFileWithRetry(tmpPath, 6, 100);
          this.activeTmpPath = null;

          const status: FileStatus = 'CANCELLED';
          const msg = this.stopRequested
            ? 'Stopped safely by user before replacement; original untouched'
            : 'Skipped current file before replacement; original untouched';

          if (this.skipCurrentRequested) {
            skippedCount += 1;
            completedFiles += 1;
            completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];
          }

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            status,
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: verifySettings.qualityProfile,
            qualityValue,
            speedMode: verifySettings.speedMode,
            disposalMode: verifySettings.disposalMode,
            quietMode: verifySettings.quietMode,
            audioBitrateBps: srcProbe.audioBitrateBps ?? null,
            hwSignature,
            notes: msg
          });

          const remEta = this.stopRequested
            ? 0
            : smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          this.emit({
            skippedCount,
            completedFiles,
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status,
              sizeBefore: liveSizeBytes,
              message: msg
            },
            currentFileStatus: status
          });

          if (this.stopRequested) break;
          continue;
        }

        if (!verification.ok) {
          await deleteFileWithRetry(tmpPath, 6, 100);
          this.activeTmpPath = null;

          const postEncodeSec = Math.round(((Date.now() - postEncodeStartMs) / 1000) * 10) / 10;
          const status: FileStatus = verification.keptOriginal
            ? 'KEPT_ORIGINAL'
            : encodeResult.exitCode !== 0
              ? 'FAILED_ENCODE'
              : 'FAILED_VERIFY';

          if (verification.keptOriginal) {
            keptOriginalCount += 1;
            // Normal encode completion: update batch speed EMA!
            if (encodeSec >= 0.4 && estEncodeSecs[i] >= 0.4) {
              const observedRatio = Math.max(0.2, Math.min(5.0, encodeSec / estEncodeSecs[i]));
              batchRatioEma =
                calibratedCompletions === 0
                  ? batchRatioEma * 0.4 + observedRatio * 0.6
                  : batchRatioEma * 0.65 + observedRatio * 0.35;
              calibratedCompletions += 1;
            }
          } else {
            failedCount += 1;
          }
          completedFiles += 1;
          completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];
          originalBytesProcessed += liveSizeBytes;

          const note = verification.keptOriginal
            ? verification.reason
            : `${verification.reason ?? 'Encode failed'}${encodeResult.stderrTail ? ` — ${encodeResult.stderrTail}` : ''}`;

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            fileSizeAfter: verification.outputBytes ?? null,
            savedBytes: verification.savedBytes ?? null,
            savedPct: verification.savedPct ?? null,
            status,
            codecBefore: srcProbe.codec,
            codecAfter: verification.outProbe?.codec ?? null,
            width: verification.outProbe?.width ?? srcProbe.width,
            height: verification.outProbe?.height ?? srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            encodeSec,
            postEncodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: verifySettings.qualityProfile,
            qualityValue,
            speedMode: verifySettings.speedMode,
            disposalMode: verifySettings.disposalMode,
            quietMode: verifySettings.quietMode,
            audioBitrateBps: srcProbe.audioBitrateBps ?? null,
            hwSignature,
            notes: note
          });

          const remEta = smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          const entry: RunLogEntry = {
            timestamp: new Date().toISOString(),
            filePath: item.filePath,
            fileName: item.fileName,
            status,
            sizeBefore: liveSizeBytes,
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
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: entry,
            currentFileStatus: status
          });
          continue;
        }

        // Clear activeTmpPath before entering atomic swap so stopImmediately cannot delete tmpPath mid-swap
        this.activeTmpPath = null;

        // Safe Replacement (Atomic Staging Swap) + Timestamp Preservation
        let replaceRes: {
          ok: true;
          backupPath?: string;
          notes?: string;
          pendingCrossDrive?: { stagingPath: string; backupPath: string };
        };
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
            deferCrossDriveBackup: true
          });
        } catch (err) {
          // Critical guard: only delete tmpPath if the original is safely back on disk
          if (fs.existsSync(item.filePath)) {
            await deleteFileWithRetry(tmpPath, 5, 100);
          }
          const replaceErr = err instanceof Error ? err.message : String(err);

          failedCount += 1;
          completedFiles += 1;
          completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];

          params.db.insertFileRecord({
            runId,
            filePath: item.filePath,
            fileSizeBefore: liveSizeBytes,
            mtimeMs: liveMtimeMs,
            status: 'FAILED_REPLACE',
            codecBefore: srcProbe.codec,
            width: srcProbe.width,
            height: srcProbe.height,
            sourceWidth: srcProbe.width,
            sourceHeight: srcProbe.height,
            durationSec: srcProbe.durationSec,
            sourceFps: srcProbe.fps || 30,
            encodeSec,
            encoderUsed: encodeResult.encoder,
            qualityProfile: replaceSettings.qualityProfile,
            qualityValue,
            speedMode: replaceSettings.speedMode,
            disposalMode: replaceSettings.disposalMode,
            quietMode: replaceSettings.quietMode,
            audioBitrateBps: srcProbe.audioBitrateBps ?? null,
            hwSignature,
            notes: replaceErr
          });

          const remEta = smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
          this.emit({
            failedCount,
            completedFiles,
            batchProgressPct: computeBatchPct(-1, 0),
            currentFileEtaSec: 0,
            rollingEtaSec: remEta,
            elapsedSec: Math.round((Date.now() - batchStartMs) / 1000),
            lastEvent: {
              timestamp: new Date().toISOString(),
              filePath: item.filePath,
              fileName: item.fileName,
              status: 'FAILED_REPLACE',
              sizeBefore: liveSizeBytes,
              message: replaceErr
            },
            currentFileStatus: 'FAILED_REPLACE'
          });
          continue;
        }

        const postEncodeSec = Math.round(((Date.now() - postEncodeStartMs) / 1000) * 10) / 10;
        const finalStat = fs.statSync(finalPath);
        const outputBytes = verification.outputBytes!;
        const savedBytes = verification.savedBytes!;
        const savedPct = verification.savedPct!;

        // Update live calibration EMAs from successful completion
        if (encodeSec >= 0.4 && estEncodeSecs[i] >= 0.4) {
          const observedRatio = Math.max(0.2, Math.min(5.0, encodeSec / estEncodeSecs[i]));
          batchRatioEma =
            calibratedCompletions === 0
              ? batchRatioEma * 0.4 + observedRatio * 0.6
              : batchRatioEma * 0.65 + observedRatio * 0.35;
          calibratedCompletions += 1;
        }
        if (postEncodeSec >= 0.1 && postEncodeSec <= 25) {
          overheadEmaSec = overheadEmaSec * 0.65 + postEncodeSec * 0.35;
        }

        replacedCount += 1;
        completedFiles += 1;
        completedWorkSec += estEncodeSecs[i] + estOverheadSecs[i];
        savedBytesSoFar += savedBytes;
        originalBytesProcessed += liveSizeBytes;

        const insertedId = params.db.insertFileRecord({
          runId,
          filePath: finalPath,
          fileSizeBefore: liveSizeBytes,
          mtimeMs: finalStat.mtimeMs,
          fileSizeAfter: outputBytes,
          savedBytes,
          savedPct,
          status: 'REPLACED',
          codecBefore: srcProbe.codec,
          codecAfter: verification.outProbe?.codec ?? encodeResult.targetCodec,
          width: verification.outProbe?.width ?? srcProbe.width,
          height: verification.outProbe?.height ?? srcProbe.height,
          sourceWidth: srcProbe.width,
          sourceHeight: srcProbe.height,
          durationSec: verification.outProbe?.durationSec ?? srcProbe.durationSec,
          sourceFps: srcProbe.fps || 30,
          encodeSec,
          postEncodeSec,
          encoderUsed: encodeResult.encoder,
          qualityProfile: replaceSettings.qualityProfile,
          qualityValue,
          speedMode: replaceSettings.speedMode,
          disposalMode: replaceSettings.disposalMode,
          quietMode: replaceSettings.quietMode,
          audioBitrateBps: srcProbe.audioBitrateBps ?? null,
          hwSignature,
          notes: replaceRes.notes ?? null,
          backupPath: replaceRes.backupPath ?? null
        });

        if (replaceRes.pendingCrossDrive) {
          this.enqueueCrossDriveBackup(
            replaceRes.pendingCrossDrive.stagingPath,
            replaceRes.pendingCrossDrive.backupPath,
            params.db,
            insertedId,
            path.basename(finalPath),
            liveSizeBytes
          );
        }

        const remEta = smoothRollingEta(remainingWorkAfterIndex(i, batchRatioEma), true);
        const entry: RunLogEntry = {
          timestamp: new Date().toISOString(),
          filePath: finalPath,
          fileName: path.basename(finalPath),
          status: 'REPLACED',
          sizeBefore: liveSizeBytes,
          sizeAfter: outputBytes,
          savedBytes,
          savedPct,
          message: replaceRes.notes
        };

        this.emit({
          replacedCount,
          completedFiles,
          savedBytesSoFar,
          originalBytesProcessed,
          batchProgressPct: computeBatchPct(-1, 0),
          currentFileEtaSec: 0,
          rollingEtaSec: remEta,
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
        currentFileEtaSec: 0,
        rollingEtaSec: 0,
        batchProgressPct: wasManualStop ? this.state.batchProgressPct : 100,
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
        currentFileEtaSec: null,
        rollingEtaSec: null,
        errorMessage: msg
      });
      return this.getState();
    } finally {
      clearInterval(heartbeatTimer);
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
    compatibilityFallback?: boolean;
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
      compatibilityFallback: params.compatibilityFallback,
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
  deferCrossDriveBackup?: boolean;
  beforePlaceHook?: () => void;
}): Promise<{
  ok: true;
  backupPath?: string;
  notes?: string;
  pendingCrossDrive?: { stagingPath: string; backupPath: string };
}> {
  // Hard guard: refuse to overwrite an existing different target file (e.g., same-stem conflict)
  if (
    normalizeMediaPath(params.finalPath) !== normalizeMediaPath(params.srcPath) &&
    fs.existsSync(params.finalPath)
  ) {
    throw new Error(
      `Refusing to overwrite existing target file: ${path.basename(params.finalPath)}`
    );
  }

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

  // Verify finalPath is confirmed on disk with size > 0; rollback if unexpectedly empty
  let finalStat: fs.Stats;
  try {
    finalStat = fs.statSync(params.finalPath);
    if (finalStat.size <= 0) {
      throw new Error('Final output is missing or empty after placement');
    }
  } catch (err) {
    try {
      deleteFileSyncBestEffort(params.finalPath);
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

  // Step 4: Dispose staged original safely (non-fatal so already-replaced files never falsely report FAILED_REPLACE)
  let backupPath: string | undefined;
  let notes: string | undefined;
  let pendingCrossDrive: { stagingPath: string; backupPath: string } | undefined;

  if (params.disposalMode === 'recycle_bin') {
    try {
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
    } catch (err) {
      notes = `Replaced cleanly, but original disposal failed (${err instanceof Error ? err.message : String(err)}); original kept at ${path.basename(stagingPath)}`;
    }
  } else if (params.disposalMode === 'backup_folder') {
    const customDir = params.backupFolderPath?.trim();
    const driveTag = parsedSrc.root
      ? `${parsedSrc.root.replace(/[:\\/]+/g, '') || 'Root'}_Drive`
      : 'Local_Drive';
    const backupRoot = customDir
      ? path.join(customDir, '_SafeShrink_Backups', driveTag)
      : path.join(params.rootPath, '_SafeShrink_Backups');
    backupPath = getUniqueBackupPath(backupRoot, params.relativePath);
    const srcDriveRoot = path.parse(path.resolve(stagingPath)).root.toLowerCase();
    const dstDriveRoot = path.parse(path.resolve(backupPath)).root.toLowerCase();
    const isCrossDrive = srcDriveRoot !== dstDriveRoot;

    try {
      if (isCrossDrive && params.deferCrossDriveBackup) {
        pendingCrossDrive = { stagingPath, backupPath };
      } else if (isCrossDrive && params.onCrossDriveBackup) {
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
    } catch (err) {
      backupPath = undefined;
      notes = `Replaced cleanly, but backup move failed (${err instanceof Error ? err.message : String(err)}); original kept at ${path.basename(stagingPath)}`;
    }
  } else {
    try {
      fs.unlinkSync(stagingPath);
    } catch (err) {
      notes = `Replaced cleanly, but deleting staged original failed (${err instanceof Error ? err.message : String(err)}); original kept at ${path.basename(stagingPath)}`;
    }
  }

  return { ok: true, backupPath, notes, pendingCrossDrive };
}

function extractSentinelBackupRoot(filePath: string): string | null {
  const marker = `${path.sep}_SafeShrink_Backups${path.sep}`;
  const lowerPath = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  const lowerMarker = process.platform === 'win32' ? marker.toLowerCase() : marker;
  const idx = lowerPath.indexOf(lowerMarker);
  if (idx !== -1) {
    return filePath.slice(0, idx + `_SafeShrink_Backups`.length + 1);
  }
  return null;
}

export function getBackupStatsForRoots(
  db: SafeShrinkDatabase,
  customBackupFolder?: string | null
): BackupStats {
  const trackedPaths = db.getTrackedBackupPaths();
  const backupRoots = new Set<string>();
  const customTrimmed = customBackupFolder?.trim();
  let totalBackupBytes = 0;
  let backupCount = 0;

  for (const backupPath of trackedPaths) {
    if (!fs.existsSync(backupPath)) continue;
    backupCount += 1;
    try {
      totalBackupBytes += fs.statSync(backupPath).size;
    } catch {
      // ignore
    }
    const sentinelRoot = extractSentinelBackupRoot(backupPath);
    if (sentinelRoot) {
      backupRoots.add(sentinelRoot);
    } else if (customTrimmed) {
      backupRoots.add(customTrimmed);
    }
  }

  if (customTrimmed && fs.existsSync(customTrimmed) && backupRoots.size === 0) {
    const sentinel = path.join(customTrimmed, '_SafeShrink_Backups');
    backupRoots.add(fs.existsSync(sentinel) ? sentinel : customTrimmed);
  }

  return {
    backupCount,
    backupRoots: Array.from(backupRoots),
    totalBackupBytes
  };
}

function pruneEmptyDirsUpTo(startDir: string, stopAtDir: string | null): void {
  let current = path.resolve(startDir);
  const stopNorm = stopAtDir ? normalizeMediaPath(stopAtDir) : null;

  for (let depth = 0; depth < 16; depth++) {
    try {
      const entries = fs.readdirSync(current);
      if (entries.length > 0) break;
      fs.rmdirSync(current);
    } catch {
      break;
    }
    if (stopNorm && normalizeMediaPath(current) === stopNorm) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function clearBackupsFromRoots(
  db: SafeShrinkDatabase,
  customBackupFolder?: string | null
): {
  deletedCount: number;
  freedBytes: number;
} {
  const trackedPaths = db.getTrackedBackupPaths();
  const deletedNorms = new Set<string>();
  const sentinelDirs = new Set<string>();
  let deletedCount = 0;
  let freedBytes = 0;

  // 1. Delete every explicitly tracked SafeShrink backup file from SQLite (safe even for legacy custom dirs)
  for (const backupPath of trackedPaths) {
    const norm = normalizeMediaPath(backupPath);
    if (deletedNorms.has(norm)) continue;
    const sentinelRoot = extractSentinelBackupRoot(backupPath);
    if (sentinelRoot) {
      sentinelDirs.add(sentinelRoot);
    }
    if (!fs.existsSync(backupPath)) continue;
    try {
      const s = fs.statSync(backupPath);
      if (!s.isFile()) continue;
      fs.unlinkSync(backupPath);
      deletedNorms.add(norm);
      deletedCount += 1;
      freedBytes += s.size;
      pruneEmptyDirsUpTo(path.dirname(backupPath), sentinelRoot);
    } catch {
      // ignore locked/inaccessible file
    }
  }

  // 2. Also clean any remaining files strictly inside verified `_SafeShrink_Backups` sentinel directories
  const customTrimmed = customBackupFolder?.trim();
  if (customTrimmed) {
    const customSentinel = path.join(customTrimmed, '_SafeShrink_Backups');
    if (fs.existsSync(customSentinel)) {
      sentinelDirs.add(customSentinel);
    }
  }

  const walkDeleteSentinel = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDeleteSentinel(full);
        try {
          fs.rmdirSync(full);
        } catch {
          // ignore non-empty
        }
      } else if (entry.isFile()) {
        const norm = normalizeMediaPath(full);
        if (deletedNorms.has(norm)) continue;
        try {
          const s = fs.statSync(full);
          fs.unlinkSync(full);
          deletedNorms.add(norm);
          deletedCount += 1;
          freedBytes += s.size;
        } catch {
          // ignore
        }
      }
    }
  };

  const seenSentinel = new Set<string>();
  for (const sDir of sentinelDirs) {
    // Double-check sentinel invariant: NEVER wipe a folder not named _SafeShrink_Backups
    if (path.basename(path.resolve(sDir)).toLowerCase() !== '_safeshrink_backups') {
      continue;
    }
    const norm = normalizeMediaPath(sDir);
    if (seenSentinel.has(norm)) continue;
    seenSentinel.add(norm);
    walkDeleteSentinel(sDir);
    try {
      fs.rmdirSync(sDir);
    } catch {
      // ignore
    }
  }

  return { deletedCount, freedBytes };
}
