import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppSettings, HardwareProfile, PreviewResult } from '../../shared/types';
import { getBinaryPaths } from '../ffmpeg/binaries';
import { buildFfmpegArgs } from './ffmpegArgs';
import { probeMediaFile } from './verifier';

const execFileAsync = promisify(execFile);

export function getPreviewTempDir(): string {
  return path.join(os.tmpdir(), 'safeshrink-previews');
}

export function cleanupPreviewTempDir(): void {
  const dir = getPreviewTempDir();
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup failure on exit
  }
}

export async function generateTenSecondPreview(
  filePath: string,
  settings: AppSettings,
  hardware: HardwareProfile
): Promise<PreviewResult> {
  const binaries = getBinaryPaths();
  if (!binaries.ffmpegExists || !binaries.ffprobeExists) {
    throw new Error('FFmpeg or FFprobe executable not found');
  }

  const stat = fs.statSync(filePath);
  const probe = await probeMediaFile(binaries.ffprobe, filePath);
  if (!probe) {
    throw new Error('Could not probe source video for preview');
  }

  const clipDurationSec = Math.min(10, Math.max(1, Math.floor(probe.durationSec)));
  const startSec = probe.durationSec > 15 ? Math.round(probe.durationSec * 0.2 * 10) / 10 : 0;

  const outDir = getPreviewTempDir();
  fs.mkdirSync(outDir, { recursive: true });
  const hash = crypto
    .createHash('sha1')
    .update(`${filePath}:${Date.now()}`)
    .digest('hex')
    .slice(0, 10);
  const previewPath = path.join(outDir, `preview-${hash}.mp4`);

  const isGpu =
    settings.speedMode !== 'max_cpu' &&
    hardware.availableEncoders.some(
      (e) => e.endsWith('_nvenc') || e.endsWith('_qsv') || e.endsWith('_amf')
    );

  const attempt = async (useHwDecode: boolean): Promise<string> => {
    const { args, encoder } = buildFfmpegArgs({
      inputPath: filePath,
      outputPath: previewPath,
      probe,
      settings,
      availableEncoders: hardware.availableEncoders,
      logicalCores: hardware.logicalCores,
      useHwDecode,
      seekStartSec: startSec,
      clipDurationSec,
      includeProgressPipe: false
    });

    await execFileAsync(binaries.ffmpeg, args, {
      timeout: 60000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    });
    return encoder;
  };

  let encoderUsed: string;
  try {
    encoderUsed = await attempt(isGpu);
  } catch {
    encoderUsed = await attempt(false);
  }

  const previewStat = fs.statSync(previewPath);
  const originalClipEstBytes = Math.round(
    (stat.size * clipDurationSec) / Math.max(1, probe.durationSec)
  );
  const estimatedPct =
    originalClipEstBytes > 0
      ? Math.round(((originalClipEstBytes - previewStat.size) / originalClipEstBytes) * 1000) / 10
      : 0;

  return {
    originalPath: filePath,
    previewPath,
    originalClipEstBytes,
    previewBytes: previewStat.size,
    estimatedPct,
    startSec,
    durationSec: clipDurationSec,
    encoderUsed
  };
}
