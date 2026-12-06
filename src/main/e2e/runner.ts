import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_SETTINGS } from '../../shared/presets';
import type { AppSettings } from '../../shared/types';
import { SafeShrinkDatabase } from '../db/database';
import {
  CompressionEngine,
  checkSufficientDiskSpace,
  clearBackupsFromRoots,
  restoreCreationTimeWindows,
  safeReplaceWithOriginalDisposal,
  shutdownTimestampHelper,
  transferBackupAsync
} from '../engine/compressor';
import { buildFfmpegArgs } from '../engine/ffmpegArgs';
import { cleanupPreviewTempDir, generateTenSecondPreview } from '../engine/preview';
import { probeMediaFile } from '../engine/verifier';
import { getBinaryPaths } from '../ffmpeg/binaries';
import { profileHardware } from '../hardware/profiler';
import { computeCalibrationFactors, estimateFileCompression } from '../scanner/estimator';
import { SafeScanner, isPathHardBlocked } from '../scanner/scanner';
import { getTranslations } from '../../renderer/src/i18n';
import { formatDuration, formatShortDate } from '../../renderer/src/utils/format';

const execFileAsync = promisify(execFile);

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function generateSyntheticVideo(
  ffmpegPath: string,
  outputPath: string,
  opts: {
    durationSec: number;
    width: number;
    height: number;
    bitrate: string;
    withAudio?: boolean;
    pixFmt?: string;
  }
): Promise<void> {
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${opts.width}x${opts.height}:rate=30:duration=${opts.durationSec}`
  ];

  if (opts.withAudio !== false) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${opts.durationSec}`);
  }

  // Add slight noise so H.264 bitrate stays high and HEVC compresses meaningfully
  args.push(
    '-vf',
    'noise=alls=18:allf=t+u',
    '-pix_fmt',
    opts.pixFmt ?? 'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-b:v',
    opts.bitrate
  );

  if (opts.withAudio !== false) {
    args.push('-c:a', 'aac', '-b:a', '128k');
  }

  args.push(outputPath);

  await execFileAsync(ffmpegPath, args, {
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  });
}

async function countChildFfmpegProcesses(): Promise<number> {
  if (process.platform !== 'win32') return 0;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `@(Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe' AND ParentProcessId=${process.pid}").Count`
      ],
      { timeout: 5000, windowsHide: true }
    );
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

export async function runE2eSuite(): Promise<void> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safeshrink-e2e-'));
  const dbPath = path.join(workDir, 'test.db');
  const db = new SafeShrinkDatabase(dbPath);
  const results: Array<{ check: number; name: string; status: 'PASS'; details: string }> = [];

  try {
    const binaries = getBinaryPaths(true);
    assert(binaries.ffmpegExists && binaries.ffprobeExists, 'Bundled ffmpeg/ffprobe must exist');

    // CHECK 1: Hardware Profiler
    const hardware = await profileHardware(true);
    assert(hardware.availableEncoders.length >= 1, 'At least one encoder must pass self-test');
    assert(hardware.availableEncoders.includes('libx265'), 'libx265 must pass self-test');
    results.push({
      check: 1,
      name: 'Hardware Profiler',
      status: 'PASS',
      details: `CPU=${hardware.cpuModel}; GPUs=${hardware.gpus.join(', ')}; Encoders=${hardware.availableEncoders.join(',')}`
    });

    // CHECK 2: Scanner Safety
    assert(isPathHardBlocked('C:\\Windows'), 'C:\\Windows must be hard-blocked');
    const scanner = new SafeScanner();
    const blockedScan = await scanner.scan(
      ['C:\\Windows'],
      { ...DEFAULT_SETTINGS, minFileSizeMb: 0 },
      hardware,
      db
    );
    assert(blockedScan.items.length === 0, 'C:\\Windows scan must return 0 items');

    const scanDir = path.join(workDir, 'scan-safety');
    fs.mkdirSync(scanDir, { recursive: true });
    const dupMp4 = path.join(scanDir, 'dup.mp4');
    const dupMkv = path.join(scanDir, 'dup.mkv');
    const corruptMp4 = path.join(scanDir, 'corrupt.mp4');
    const staleTmp = path.join(scanDir, 'stale.__vc_tmp.mp4');
    const readyMp4 = path.join(scanDir, 'ready.mp4');

    await Promise.all([
      generateSyntheticVideo(binaries.ffmpeg, dupMp4, {
        durationSec: 2,
        width: 640,
        height: 360,
        bitrate: '1500k'
      }),
      generateSyntheticVideo(binaries.ffmpeg, dupMkv, {
        durationSec: 2,
        width: 640,
        height: 360,
        bitrate: '1500k'
      }),
      generateSyntheticVideo(binaries.ffmpeg, readyMp4, {
        durationSec: 5,
        width: 1280,
        height: 720,
        bitrate: '9000k'
      })
    ]);
    fs.writeFileSync(corruptMp4, Buffer.alloc(0));
    fs.writeFileSync(staleTmp, Buffer.from('stale'));

    const scanSummary = await scanner.scan(
      [scanDir],
      { ...DEFAULT_SETTINGS, minFileSizeMb: 0.1 },
      hardware,
      db
    );

    assert(!fs.existsSync(staleTmp), 'Stale __vc_tmp.mp4 must be cleaned');
    assert(scanSummary.cleanedTempCount >= 1, 'cleanedTempCount >= 1');
    const byName = new Map(scanSummary.items.map((i) => [i.fileName, i]));
    assert(byName.get('dup.mkv')?.status === 'SKIP_CONFLICT', 'dup.mkv must be SKIP_CONFLICT');
    assert(byName.get('corrupt.mp4')?.status === 'SKIP_CORRUPT', 'corrupt.mp4 must be SKIP_CORRUPT');
    const readyItem = byName.get('ready.mp4');
    assert(readyItem?.status === 'QUEUED', 'ready.mp4 must be QUEUED');
    assert((readyItem?.estimate?.estimatedSavedBytes ?? 0) > 0, 'Estimator saved bytes > 0');
    assert((readyItem?.estimate?.estimatedDurationSec ?? 0) > 0, 'Estimator duration > 0');

    results.push({
      check: 2,
      name: 'Scanner Safety & Estimator',
      status: 'PASS',
      details: `Blocked C:\\Windows; cleaned=${scanSummary.cleanedTempCount}; queued=${scanSummary.queuedCount}; estSaved=${readyItem?.estimate?.estimatedSavedBytes}B`
    });

    // CHECK 3: Full Compression + Backup Folder Disposal + Timestamp Preservation + SQLite
    const compDir = path.join(workDir, 'compress-backup');
    fs.mkdirSync(compDir, { recursive: true });
    const compVideo = path.join(compDir, 'sample-720p.mp4');
    await generateSyntheticVideo(binaries.ffmpeg, compVideo, {
      durationSec: 6,
      width: 1280,
      height: 720,
      bitrate: '10000k'
    });
    const customPastDate = new Date('2022-06-15T12:00:00.000Z');
    fs.utimesSync(compVideo, customPastDate, customPastDate);
    const origSizeBefore = fs.statSync(compVideo).size;

    const compSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      qualityProfile: 'balanced',
      speedMode: 'balanced_gpu',
      disposalMode: 'backup_folder',
      minSavingsPercent: 10,
      minFileSizeMb: 0.1,
      preventSleep: false
    };

    const compScan = await scanner.scan([compDir], compSettings, hardware, db);
    assert(compScan.queuedCount === 1, 'Check 3 scan queuedCount must be 1');

    const engine = new CompressionEngine();
    const runRes = await engine.runBatch({
      items: compScan.items,
      settings: compSettings,
      hardware,
      db
    });
    assert(runRes.replacedCount === 1, 'Check 3 replacedCount must be 1');
    assert(fs.existsSync(compVideo), 'Compressed output file must exist');
    const newStat = fs.statSync(compVideo);
    assert(newStat.size < origSizeBefore, `Output (${newStat.size}) must be smaller than original (${origSizeBefore})`);
    assert(
      Math.abs(newStat.mtimeMs - customPastDate.getTime()) <= 2000,
      `mtime must be preserved within 2s (diff=${Math.abs(newStat.mtimeMs - customPastDate.getTime())}ms)`
    );
    const outProbe = await probeMediaFile(binaries.ffprobe, compVideo);
    assert(outProbe !== null && outProbe.codec === 'hevc', 'Compressed codec must be hevc');
    const backupExpected = path.join(compDir, '_SafeShrink_Backups', 'sample-720p.mp4');
    assert(fs.existsSync(backupExpected), 'Original must exist in _SafeShrink_Backups');

    const histCheck3 = db.queryHistory({ search: 'sample-720p.mp4' });
    assert(histCheck3.rows.length >= 1, 'SQLite must have record for sample-720p.mp4');
    assert(histCheck3.rows[0].status === 'REPLACED', 'DB status must be REPLACED');
    assert(histCheck3.rows[0].file_size_before === origSizeBefore, 'DB file_size_before exact');
    assert(histCheck3.rows[0].file_size_after === newStat.size, 'DB file_size_after exact');

    results.push({
      check: 3,
      name: 'Compression + Backup + Timestamps + SQLite',
      status: 'PASS',
      details: `${origSizeBefore}B -> ${newStat.size}B (${histCheck3.rows[0].saved_pct}% saved); mtime preserved; backup exists`
    });

    // CHECK 4: Savings Gate KEPT_ORIGINAL
    const keptDir = path.join(workDir, 'kept-original');
    fs.mkdirSync(keptDir, { recursive: true });
    const keptVideo = path.join(keptDir, 'kept-test.mp4');
    await generateSyntheticVideo(binaries.ffmpeg, keptVideo, {
      durationSec: 4,
      width: 640,
      height: 360,
      bitrate: '1200k'
    });
    const keptShaBefore = sha256File(keptVideo);

    const keptSettings: AppSettings = {
      ...compSettings,
      minSavingsPercent: 99,
      reprocessCompleted: true
    };
    const keptScan = await scanner.scan([keptDir], keptSettings, hardware, db);
    const keptRun = await engine.runBatch({
      items: keptScan.items,
      settings: keptSettings,
      hardware,
      db
    });
    assert(keptRun.keptOriginalCount === 1, 'keptOriginalCount must be 1');
    assert(!fs.existsSync(path.join(keptDir, 'kept-test.__vc_tmp.mp4')), 'Temp file must be deleted');
    assert(sha256File(keptVideo) === keptShaBefore, 'Original SHA-256 must be unchanged');
    const keptHist = db.queryHistory({ search: 'kept-test.mp4' });
    assert(keptHist.rows[0]?.status === 'KEPT_ORIGINAL', 'DB must log KEPT_ORIGINAL');

    results.push({
      check: 4,
      name: 'Savings Gate KEPT_ORIGINAL',
      status: 'PASS',
      details: 'Temp deleted; SHA-256 unchanged; DB logged KEPT_ORIGINAL'
    });

    // CHECK 5: Abrupt Stop Safety
    const stopDir = path.join(workDir, 'abrupt-stop');
    fs.mkdirSync(stopDir, { recursive: true });
    const stopVideo = path.join(stopDir, 'stop-test.mp4');
    await generateSyntheticVideo(binaries.ffmpeg, stopVideo, {
      durationSec: 16,
      width: 1920,
      height: 1080,
      bitrate: '8000k'
    });
    const stopShaBefore = sha256File(stopVideo);

    const stopSettings: AppSettings = {
      ...compSettings,
      speedMode: 'max_cpu',
      minSavingsPercent: 10
    };
    const stopScan = await scanner.scan([stopDir], stopSettings, hardware, db);
    assert(stopScan.queuedCount === 1, 'Stop test scan queuedCount === 1');

    let triggeredStop = false;
    const unsubStop = engine.onProgress((ev) => {
      if (!triggeredStop && ev.state === 'running' && ev.currentFileStatus === 'ENCODING') {
        triggeredStop = true;
        setTimeout(() => {
          void engine.stopImmediately();
        }, 700);
      }
    });

    const stopRun = await engine.runBatch({
      items: stopScan.items,
      settings: stopSettings,
      hardware,
      db
    });
    unsubStop();

    assert(stopRun.state === 'stopped', `Run state must be stopped (got ${stopRun.state})`);
    const lingeringFfmpeg = await countChildFfmpegProcesses();
    assert(lingeringFfmpeg === 0, `Zero lingering ffmpeg.exe processes expected, got ${lingeringFfmpeg}`);
    assert(!fs.existsSync(path.join(stopDir, 'stop-test.__vc_tmp.mp4')), 'Temp __vc_tmp.mp4 must be deleted');
    assert(sha256File(stopVideo) === stopShaBefore, 'Original SHA-256 must be 100% identical');
    const stopHist = db.queryHistory({ search: 'stop-test.mp4' });
    assert(stopHist.rows[0]?.status === 'CANCELLED', 'DB must log CANCELLED');

    results.push({
      check: 5,
      name: 'Abrupt Stop Safety',
      status: 'PASS',
      details: '0 orphan ffmpeg.exe; temp deleted; original SHA-256 intact; DB logged CANCELLED'
    });

    // CHECK 6: 10s Visual Preview
    const previewRes = await generateTenSecondPreview(stopVideo, compSettings, hardware);
    assert(fs.existsSync(previewRes.previewPath), 'Preview file must exist');
    const previewProbe = await probeMediaFile(binaries.ffprobe, previewRes.previewPath);
    assert(previewProbe !== null && previewProbe.durationSec > 0, 'Preview must pass ffprobe');
    cleanupPreviewTempDir();
    assert(!fs.existsSync(previewRes.previewPath), 'Preview temp dir must clean up');

    results.push({
      check: 6,
      name: '10s Visual Preview',
      status: 'PASS',
      details: `Generated ${previewRes.durationSec}s preview (${previewRes.previewBytes}B) via ${previewRes.encoderUsed} & cleaned up`
    });

    // CHECK 7: Legacy Importer (self-contained fallback if repo file absent)
    const repoLegacyPath = path.resolve(process.cwd(), 'legacy', 'logs', 'completed.txt');
    const legacyCompletedPath = fs.existsSync(repoLegacyPath)
      ? repoLegacyPath
      : (() => {
          const synth = path.join(workDir, 'completed.txt');
          fs.writeFileSync(
            synth,
            'C:\\Videos\\legacy-a.mp4\nC:\\Videos\\legacy-b.mkv\nC:\\Videos\\legacy-a.mp4\n',
            'utf8'
          );
          return synth;
        })();
    const firstImport = db.importLegacyCompleted(legacyCompletedPath);
    assert(firstImport.total > 0 && firstImport.imported === firstImport.total, 'First legacy import must import all unique lines');
    const secondImport = db.importLegacyCompleted(legacyCompletedPath);
    assert(secondImport.imported === 0 && secondImport.skippedExisting === firstImport.total, 'Second legacy import must import 0 duplicates');

    results.push({
      check: 7,
      name: 'Legacy completed.txt Importer',
      status: 'PASS',
      details: `Imported ${firstImport.imported}/${firstImport.total} unique paths; re-import imported 0 duplicates`
    });

    // CHECK 8: CSV Export & Dedup
    const csvPath = path.join(workDir, 'history-export.csv');
    const csvRes = db.exportHistoryCsv(csvPath);
    assert(fs.existsSync(csvPath), 'CSV file must exist');
    const csvText = fs.readFileSync(csvPath, 'utf8');
    const csvLines = csvText.trim().split(/\r?\n/);
    assert(csvLines[0].includes('file_path') && csvLines.length === csvRes.rowCount + 1, 'CSV header + rows valid');

    assert(
      db.isAlreadyHandled(compVideo, newStat.size, newStat.mtimeMs),
      'isAlreadyHandled must return true for replaced file'
    );
    const rescanComp = await scanner.scan([compDir], compSettings, hardware, db);
    const rescanItem = rescanComp.items.find((i) => i.fileName === 'sample-720p.mp4');
    assert(rescanItem?.status === 'SKIP_PROCESSED', 'Rescan must classify replaced file as SKIP_PROCESSED');

    results.push({
      check: 8,
      name: 'CSV Export & Dedup',
      status: 'PASS',
      details: `Exported ${csvRes.rowCount} CSV rows; rescan flagged SKIP_PROCESSED`
    });

    // CHECK 9: Arabic + Special Chars + Odd Dimensions (853x481 -> 852x480) + CreationTime
    const oddDir = path.join(workDir, 'odd-arabic');
    fs.mkdirSync(oddDir, { recursive: true });
    const oddName = "اختبار فيديو 'مهم' [1].mp4";
    const oddVideo = path.join(oddDir, oddName);
    await generateSyntheticVideo(binaries.ffmpeg, oddVideo, {
      durationSec: 4,
      width: 853,
      height: 481,
      bitrate: '8000k',
      pixFmt: 'yuv444p'
    });
    const oddPastDate = new Date('2023-05-15T10:30:00.000Z');
    await restoreCreationTimeWindows(oddVideo, oddPastDate.getTime());
    fs.utimesSync(oddVideo, oddPastDate, oddPastDate);

    const oddScan = await scanner.scan([oddDir], compSettings, hardware, db);
    assert(oddScan.queuedCount === 1, 'Check 9 odd/Arabic file must be queued');
    const oddRun = await engine.runBatch({
      items: oddScan.items,
      settings: compSettings,
      hardware,
      db
    });
    assert(oddRun.replacedCount === 1, 'Check 9 odd/Arabic file must replace cleanly');
    const oddOutProbe = await probeMediaFile(binaries.ffprobe, oddVideo);
    assert(
      oddOutProbe !== null && oddOutProbe.width === 852 && oddOutProbe.height === 480,
      `Odd dimensions must scale to 852x480 (got ${oddOutProbe?.width}x${oddOutProbe?.height})`
    );
    const oddStat = fs.statSync(oddVideo);
    assert(
      Math.abs(oddStat.mtimeMs - oddPastDate.getTime()) <= 5000,
      `mtime must be preserved within 5s (diff=${Math.abs(oddStat.mtimeMs - oddPastDate.getTime())}ms)`
    );
    assert(
      Math.abs(oddStat.birthtimeMs - oddPastDate.getTime()) <= 5000,
      `Windows CreationTime must be preserved within 5s (diff=${Math.abs(oddStat.birthtimeMs - oddPastDate.getTime())}ms)`
    );

    results.push({
      check: 9,
      name: 'Arabic/Special Chars + Odd Dimensions + CreationTime',
      status: 'PASS',
      details: `853x481 -> ${oddOutProbe?.width}x${oddOutProbe?.height}; mtime & CreationTime preserved`
    });

    // CHECK 10: Zero-Loss Rollback Under permanent_delete
    const rollbackDir = path.join(workDir, 'rollback-test');
    fs.mkdirSync(rollbackDir, { recursive: true });
    const rbSrc = path.join(rollbackDir, 'orig.mp4');
    const rbTmp = path.join(rollbackDir, 'orig.__vc_tmp.mp4');
    fs.writeFileSync(rbSrc, Buffer.from('original-video-bytes-intact-1234567890'));
    fs.writeFileSync(rbTmp, Buffer.from('compressed-temp-bytes'));
    const rbShaBefore = sha256File(rbSrc);

    let rollbackRejected = false;
    try {
      await safeReplaceWithOriginalDisposal({
        srcPath: rbSrc,
        tmpPath: rbTmp,
        finalPath: rbSrc,
        rootPath: rollbackDir,
        relativePath: 'orig.mp4',
        disposalMode: 'permanent_delete',
        beforePlaceHook: () => {
          const err = new Error('EBUSY: simulated lock') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
      });
    } catch {
      rollbackRejected = true;
    }

    assert(rollbackRejected, 'safeReplaceWithOriginalDisposal must reject when Step 2 fails');
    assert(fs.existsSync(rbSrc), 'Original file must be rolled back to srcPath');
    assert(sha256File(rbSrc) === rbShaBefore, 'Rolled-back original SHA-256 must match');
    assert(
      !fs.readdirSync(rollbackDir).some((f) => f.includes('.__vc_orig_tmp')),
      'Zero .__vc_orig_tmp files must remain after rollback'
    );

    results.push({
      check: 10,
      name: 'Zero-Loss Rollback (permanent_delete)',
      status: 'PASS',
      details: 'Simulated EBUSY rolled back original with identical SHA-256; 0 staging files left'
    });

    // CHECK 11: Custom Backup Dir + Smart KEPT_ORIGINAL Retry + Default quietMode: false
    assert(DEFAULT_SETTINGS.quietMode === false, 'DEFAULT_SETTINGS.quietMode must be false');
    assert(DEFAULT_SETTINGS.backupFolderPath === null, 'DEFAULT_SETTINGS.backupFolderPath must default to null');

    const check11Dir = path.join(workDir, 'smart-retry-custom-backup');
    const customBackupDir = path.join(workDir, 'my-custom-backups');
    fs.mkdirSync(check11Dir, { recursive: true });
    fs.mkdirSync(customBackupDir, { recursive: true });

    const retryVideo = path.join(check11Dir, 'retry-custom-backup.mp4');
    await generateSyntheticVideo(binaries.ffmpeg, retryVideo, {
      durationSec: 5,
      width: 1280,
      height: 720,
      bitrate: '10000k'
    });

    const archiveHighMinSettings: AppSettings = {
      ...compSettings,
      qualityProfile: 'archive',
      speedMode: 'balanced_gpu',
      minSavingsPercent: 99,
      reprocessCompleted: false
    };

    const scan11Archive = await scanner.scan([check11Dir], archiveHighMinSettings, hardware, db);
    assert(scan11Archive.queuedCount === 1, 'Check 11 initial scan must queue 1 file');
    const run11Kept = await engine.runBatch({
      items: scan11Archive.items,
      settings: archiveHighMinSettings,
      hardware,
      db
    });
    assert(run11Kept.keptOriginalCount === 1, 'Check 11 must log KEPT_ORIGINAL at 99% threshold');

    // Rescan under same (archive, balanced_gpu) -> SKIP_PROCESSED
    const rescanSame = await scanner.scan([check11Dir], archiveHighMinSettings, hardware, db);
    assert(
      rescanSame.items[0]?.status === 'SKIP_PROCESSED',
      'Rescan under identical (archive, balanced_gpu) must skip KEPT_ORIGINAL'
    );

    // Rescan under balanced -> automatically QUEUED
    const balancedRetrySettings: AppSettings = {
      ...compSettings,
      qualityProfile: 'balanced',
      speedMode: 'balanced_gpu',
      minSavingsPercent: 10,
      reprocessCompleted: false,
      disposalMode: 'backup_folder',
      backupFolderPath: customBackupDir
    };
    const rescanBalanced = await scanner.scan([check11Dir], balancedRetrySettings, hardware, db);
    assert(
      rescanBalanced.items[0]?.status === 'QUEUED',
      `Rescan after switching to balanced must auto-queue (got ${rescanBalanced.items[0]?.status})`
    );

    const run11Replaced = await engine.runBatch({
      items: rescanBalanced.items,
      settings: balancedRetrySettings,
      hardware,
      db
    });
    assert(run11Replaced.replacedCount === 1, 'Check 11 retry under balanced must replace');

    const check11Hist = db.queryHistory({ search: 'retry-custom-backup.mp4' });
    const latest11 = check11Hist.rows[0];
    assert(latest11?.status === 'REPLACED', 'Latest DB row must be REPLACED');
    assert(
      Boolean(latest11?.backup_path && latest11.backup_path.startsWith(customBackupDir) && fs.existsSync(latest11.backup_path)),
      `Original must be backed up inside customBackupDir (got ${latest11?.backup_path})`
    );

    results.push({
      check: 11,
      name: 'Custom Backup Dir + Smart KEPT_ORIGINAL Retry + quietMode=false',
      status: 'PASS',
      details: `quietMode=false; archive KEPT_ORIGINAL auto-queued on balanced; backup saved to ${path.basename(customBackupDir)}`
    });

    // CHECK 12: VFR passthrough + 144fps estimation + Disk Guard + Live Controls + Async Backup Transfer
    const fakeProbe30 = {
      codec: 'h264',
      width: 1920,
      height: 1080,
      durationSec: 120,
      bitrateBps: 15_000_000,
      fps: 30,
      audioCodecs: ['aac'],
      hasAudio: true,
      subtitleCodecs: []
    };
    const fakeProbe144 = { ...fakeProbe30, fps: 144 };

    const builtArgs = buildFfmpegArgs({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
      probe: fakeProbe144,
      settings: compSettings,
      availableEncoders: hardware.availableEncoders,
      logicalCores: hardware.logicalCores,
      useHwDecode: true,
      includeProgressPipe: true
    });
    const fpsModeIdx = builtArgs.args.indexOf('-fps_mode');
    assert(
      fpsModeIdx !== -1 && builtArgs.args[fpsModeIdx + 1] === 'passthrough',
      'buildFfmpegArgs must include -fps_mode passthrough'
    );

    const est30 = estimateFileCompression(225_000_000, fakeProbe30, compSettings, hardware);
    const est144 = estimateFileCompression(225_000_000, fakeProbe144, compSettings, hardware);
    assert(
      est144.estimatedDurationSec > est30.estimatedDurationSec,
      `144fps est (${est144.estimatedDurationSec}s) must exceed 30fps est (${est30.estimatedDurationSec}s)`
    );

    const diskFail = checkSufficientDiskSpace(os.tmpdir(), Number.MAX_SAFE_INTEGER);
    assert(!diskFail.ok && diskFail.freeBytes > 0, 'Disk guard must reject impossible requiredBytes');
    const diskOk = checkSufficientDiskSpace(os.tmpdir(), 1024);
    assert(diskOk.ok, 'Disk guard must allow 1024 bytes');

    engine.updateLiveControls({ quietMode: true, postJobAction: 'sleep' });

    const asyncDir = path.join(workDir, 'async-backup');
    fs.mkdirSync(asyncDir, { recursive: true });
    const stagedOrig = path.join(asyncDir, 'video.__vc_orig_tmp.mp4');
    const finalBak = path.join(asyncDir, 'dest', 'video.mp4');
    const payload = Buffer.from('async-backup-payload-0123456789abcdef');
    fs.writeFileSync(stagedOrig, payload);
    const stagedSha = sha256File(stagedOrig);
    await transferBackupAsync(stagedOrig, finalBak);
    assert(!fs.existsSync(stagedOrig), 'Staged source must be removed after verified copy');
    assert(fs.existsSync(finalBak), 'Final backup must exist');
    assert(sha256File(finalBak) === stagedSha, 'Backup SHA-256 must match staged original');
    assert(
      !fs.readdirSync(path.dirname(finalBak)).some((f) => f.includes('.__vc_bak_tmp')),
      'Zero .__vc_bak_tmp files must remain'
    );

    results.push({
      check: 12,
      name: 'VFR passthrough + 144fps est + Disk Guard + Live Controls + Async Backup',
      status: 'PASS',
      details: `-fps_mode passthrough; 30fps=${est30.estimatedDurationSec}s vs 144fps=${est144.estimatedDurationSec}s; disk guard & async transfer verified`
    });

    // CHECK 13: Estimator Accuracy, Low-Bitrate Guard, High-Bitrate Realism & SQLite Calibration
    const lowBrProbe = {
      codec: 'h264',
      width: 1920,
      height: 1080,
      durationSec: 120,
      bitrateBps: 1_200_000,
      videoBitrateBps: 1_040_000,
      audioBitrateBps: 160_000,
      audioChannels: [2],
      fps: 30,
      audioCodecs: ['aac'],
      hasAudio: true,
      subtitleCodecs: []
    };
    const lowBrSize = Math.round((lowBrProbe.bitrateBps / 8) * lowBrProbe.durationSec);
    const estLowBr = estimateFileCompression(lowBrSize, lowBrProbe, compSettings, hardware);
    assert(
      estLowBr.likelyKeptOriginal === true && estLowBr.estimatedSavedBytes === 0,
      `Low-bitrate 1.2Mbps 1080p file must be flagged likelyKeptOriginal with 0 saved bytes (got pct=${estLowBr.rawSavingsPct}%, saved=${estLowBr.estimatedSavedBytes})`
    );

    const highBrProbe = {
      ...lowBrProbe,
      bitrateBps: 50_000_000,
      videoBitrateBps: 49_840_000
    };
    const highBrSize = Math.round((highBrProbe.bitrateBps / 8) * highBrProbe.durationSec);
    const estArchive = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, qualityProfile: 'archive' },
      hardware
    );
    const estBalanced = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, qualityProfile: 'balanced' },
      hardware
    );
    const estMax = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, qualityProfile: 'max_savings' },
      hardware
    );
    assert(
      estArchive.estimatedSavingsPct < estBalanced.estimatedSavingsPct &&
        estBalanced.estimatedSavingsPct < estMax.estimatedSavingsPct,
      `Profile savings must be monotonic: archive(${estArchive.estimatedSavingsPct}) < balanced(${estBalanced.estimatedSavingsPct}) < max(${estMax.estimatedSavingsPct})`
    );
    assert(
      estBalanced.estimatedSavingsPct >= 75,
      `50Mbps 1080p capture under balanced must predict >=75% savings (got ${estBalanced.estimatedSavingsPct}%)`
    );

    const estFastGpu = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, speedMode: 'fast_gpu' },
      hardware
    );
    const estMaxCpu = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, speedMode: 'max_cpu', quietMode: false },
      hardware
    );
    const estMaxCpuQuiet = estimateFileCompression(
      highBrSize,
      highBrProbe,
      { ...compSettings, speedMode: 'max_cpu', quietMode: true },
      hardware
    );
    assert(
      estFastGpu.estimatedDurationSec <= estBalanced.estimatedDurationSec &&
        estBalanced.estimatedDurationSec < estMaxCpu.estimatedDurationSec,
      `Duration must scale fast_gpu(${estFastGpu.estimatedDurationSec}s) <= balanced_gpu(${estBalanced.estimatedDurationSec}s) < max_cpu(${estMaxCpu.estimatedDurationSec}s)`
    );
    assert(
      estMaxCpuQuiet.estimatedDurationSec > estMaxCpu.estimatedDurationSec,
      `quietMode must increase CPU time est (${estMaxCpuQuiet.estimatedDurationSec}s > ${estMaxCpu.estimatedDurationSec}s)`
    );

    const estCustomH264 = estimateFileCompression(
      highBrSize,
      highBrProbe,
      {
        ...compSettings,
        qualityProfile: 'custom',
        customOptions: { ...compSettings.customOptions, codec: 'h264', quality: 27 }
      },
      hardware
    );
    const estCustomHevc = estimateFileCompression(
      highBrSize,
      highBrProbe,
      {
        ...compSettings,
        qualityProfile: 'custom',
        customOptions: { ...compSettings.customOptions, codec: 'hevc', quality: 27 }
      },
      hardware
    );
    assert(
      estCustomHevc.estimatedSavedBytes > estCustomH264.estimatedSavedBytes,
      `Custom HEVC must predict more savings than Custom H.264 (${estCustomHevc.estimatedSavedBytes} > ${estCustomH264.estimatedSavedBytes})`
    );

    const calibSamples = db.getCalibrationSamples(
      hardware.availableEncoders.includes('hevc_nvenc') ? 'hevc_nvenc' : 'libx265',
      'balanced_gpu',
      null,
      20
    );
    const calib = computeCalibrationFactors(calibSamples, compSettings, hardware);
    assert(
      calib.speedMult > 0.2 && calib.bitrateMult > 0.4,
      `SQLite calibration must return valid positive multipliers (samples=${calib.sampleCount})`
    );

    results.push({
      check: 13,
      name: 'Estimator Accuracy, Guards & Calibration',
      status: 'PASS',
      details: `1.2Mbps=likelyKept; 50Mbps=${estArchive.estimatedSavingsPct}%/${estBalanced.estimatedSavingsPct}%/${estMax.estimatedSavingsPct}%; calibSamples=${calib.sampleCount}`
    });

    // CHECK 14: Intra-Batch Stem Collision + includeItem Guard + reEstimate Toggles
    const stemDir = path.join(workDir, 'stem-collision');
    fs.mkdirSync(stemDir, { recursive: true });
    const stemAvi = path.join(stemDir, 'same-stem.avi');
    const stemMkv = path.join(stemDir, 'same-stem.mkv');
    await Promise.all([
      generateSyntheticVideo(binaries.ffmpeg, stemAvi, {
        durationSec: 2,
        width: 640,
        height: 360,
        bitrate: '2000k'
      }),
      generateSyntheticVideo(binaries.ffmpeg, stemMkv, {
        durationSec: 2,
        width: 640,
        height: 360,
        bitrate: '2000k'
      })
    ]);
    const stemScan = await scanner.scan(
      [stemDir],
      { ...compSettings, minFileSizeMb: 0 },
      hardware,
      db
    );
    assert(
      stemScan.queuedCount === 1 && stemScan.skipBreakdown.SKIP_CONFLICT === 1,
      `Same-stem avi+mkv must queue 1 and SKIP_CONFLICT 1 (got queued=${stemScan.queuedCount}, conflict=${stemScan.skipBreakdown.SKIP_CONFLICT})`
    );
    const conflictItem = stemScan.items.find((i) => i.status === 'SKIP_CONFLICT')!;
    const afterForce = await scanner.includeItem(
      stemScan.items,
      conflictItem.id,
      compSettings,
      hardware,
      db
    );
    assert(
      afterForce.items.find((i) => i.id === conflictItem.id)?.status === 'SKIP_CONFLICT',
      'includeItem must refuse to force-queue SKIP_CONFLICT'
    );

    // Test reEstimate toggling reprocessCompleted false -> true -> false on Check 3's already-replaced dir
    const reEstOn = await scanner.reEstimate(
      rescanComp.items,
      { ...compSettings, reprocessCompleted: true, includeAlreadyHevc: true },
      hardware,
      db
    );
    assert(
      reEstOn.items.find((i) => i.fileName === 'sample-720p.mp4')?.status === 'QUEUED',
      'reEstimate with reprocessCompleted=true must un-skip SKIP_PROCESSED'
    );
    const reEstOff = await scanner.reEstimate(
      reEstOn.items,
      { ...compSettings, reprocessCompleted: false, includeAlreadyHevc: true },
      hardware,
      db
    );
    assert(
      reEstOff.items.find((i) => i.fileName === 'sample-720p.mp4')?.status === 'SKIP_PROCESSED',
      'reEstimate with reprocessCompleted=false must re-skip processed item'
    );

    results.push({
      check: 14,
      name: 'Intra-Batch Stem Collision & reEstimate Guards',
      status: 'PASS',
      details: 'avi+mkv flagged SKIP_CONFLICT; includeItem blocked; reEstimate reprocessCompleted round-trip passed'
    });

    // CHECK 15: clearBackupsFromRoots Never Deletes Unrelated User Files in Custom Backup Dir
    const unrelatedFile = path.join(customBackupDir, 'do-not-delete-personal-file.txt');
    fs.writeFileSync(unrelatedFile, 'precious-user-data', 'utf8');
    const clearRes = clearBackupsFromRoots(db, customBackupDir);
    assert(clearRes.deletedCount >= 1, `clearBackupsFromRoots must delete tracked backups (got ${clearRes.deletedCount})`);
    assert(
      fs.existsSync(unrelatedFile) && fs.readFileSync(unrelatedFile, 'utf8') === 'precious-user-data',
      'Unrelated user file inside custom backup folder MUST survive clearBackupsFromRoots'
    );

    results.push({
      check: 15,
      name: 'Safe Backup Cleanup (No Unrelated File Wipe)',
      status: 'PASS',
      details: `Deleted ${clearRes.deletedCount} SafeShrink backup(s); unrelated user file preserved 100%`
    });

    // CHECK 16: FFmpeg Flags (hvc1, 0:V:0, 10-bit HDR), Live ETA/Controls & i18n/Format Parity
    assert(
      builtArgs.args.includes('0:V:0') &&
        builtArgs.args.includes('hvc1') &&
        builtArgs.args.includes('-max_muxing_queue_size') &&
        builtArgs.args.includes('-avoid_negative_ts'),
      'buildFfmpegArgs must include 0:V:0, hvc1, max_muxing_queue_size, and avoid_negative_ts'
    );

    const hdrProbe = {
      ...fakeProbe30,
      pixFmt: 'yuv420p10le',
      bitDepth: 10,
      isHdr: true,
      colorPrimaries: 'bt2020',
      colorTransfer: 'smpte2084',
      colorSpace: 'bt2020nc'
    };
    const hdrArgs = buildFfmpegArgs({
      inputPath: 'hdr.mkv',
      outputPath: 'hdr.mp4',
      probe: hdrProbe,
      settings: compSettings,
      availableEncoders: hardware.availableEncoders,
      logicalCores: hardware.logicalCores,
      useHwDecode: true
    });
    assert(
      (hdrArgs.args.includes('p010le') || hdrArgs.args.includes('yuv420p10le')) &&
        hdrArgs.args.includes('smpte2084'),
      '10-bit HDR input must preserve 10-bit pixel format and smpte2084 transfer'
    );

    // Live ETA + live updateLiveControls while actively running
    const etaDir = path.join(workDir, 'live-eta');
    fs.mkdirSync(etaDir, { recursive: true });
    const etaClip = path.join(etaDir, 'eta-clip.mp4');
    await generateSyntheticVideo(binaries.ffmpeg, etaClip, {
      durationSec: 5,
      width: 1280,
      height: 720,
      bitrate: '9000k'
    });
    const etaScan = await scanner.scan([etaDir], compSettings, hardware, db);
    let sawLiveFileEta = false;
    let sawLiveBatchEta = false;
    let toggledLive = false;
    const unsubEta = engine.onProgress((ev) => {
      if (ev.running && ev.currentFileStatus === 'ENCODING') {
        if (typeof ev.currentFileEtaSec === 'number' && Number.isFinite(ev.currentFileEtaSec)) {
          sawLiveFileEta = true;
        }
        if (typeof ev.rollingEtaSec === 'number' && Number.isFinite(ev.rollingEtaSec)) {
          sawLiveBatchEta = true;
        }
        if (!toggledLive) {
          toggledLive = true;
          engine.updateLiveControls({ quietMode: true, postJobAction: 'none' });
        }
      }
    });
    const etaRun = await engine.runBatch({
      items: etaScan.items,
      settings: compSettings,
      hardware,
      db
    });
    unsubEta();
    assert(sawLiveFileEta && sawLiveBatchEta, 'Live batch must emit finite currentFileEtaSec and rollingEtaSec');
    assert(etaRun.rollingEtaSec === 0 && etaRun.batchProgressPct === 100, 'Completed batch must end at ETA=0 & 100%');

    // i18n parity & Arabic format verification
    const enDict = getTranslations('en') as unknown as Record<string, unknown>;
    const arDict = getTranslations('ar') as unknown as Record<string, unknown>;
    const enKeys = Object.keys(enDict).sort();
    const arKeys = Object.keys(arDict).sort();
    assert(
      enKeys.length === arKeys.length && enKeys.every((k, i) => k === arKeys[i]),
      'EN and AR i18n dictionaries must have identical top-level keys'
    );
    assert(
      formatDuration(3725, 'en') === '1h 2m' && formatDuration(3725, 'ar') === '1 س 2 د',
      `formatDuration localization mismatch: en=${formatDuration(3725, 'en')}, ar=${formatDuration(3725, 'ar')}`
    );
    const arDate = formatShortDate('2026-06-15T14:30:00.000Z', 'ar');
    assert(/[0-9]/.test(arDate) && !/[\u0660-\u0669]/.test(arDate), `Arabic date must use Western 0-9 numerals (got ${arDate})`);

    results.push({
      check: 16,
      name: 'FFmpeg Flags (hvc1/HDR), Live ETA & Arabic i18n/Format Parity',
      status: 'PASS',
      details: `hvc1/0:V:0/HDR verified; live file+batch ETA verified; ${enKeys.length} i18n keys matched; arDate="${arDate}"`
    });

    process.stdout.write(`${JSON.stringify({ e2e: 'PASS', results }, null, 2)}\n`);
  } finally {
    shutdownTimestampHelper();
    db.close();
    cleanupPreviewTempDir();
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
