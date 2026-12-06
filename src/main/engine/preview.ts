import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isGpuEncoder, selectEncoderForSettings } from '../../shared/presets';
import type { AppSettings, HardwareProfile, MediaProbeInfo, PreviewResult } from '../../shared/types';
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
  hardware: HardwareProfile,
  cachedProbe?: MediaProbeInfo
): Promise<PreviewResult> {
  const binaries = getBinaryPaths();
  if (!binaries.ffmpegExists || !binaries.ffprobeExists) {
    throw new Error('FFmpeg or FFprobe executable not found');
  }

  const stat = fs.statSync(filePath);
  const probe = cachedProbe ?? (await probeMediaFile(binaries.ffprobe, filePath));
  if (!probe) {
    throw new Error('Could not probe source video for preview');
  }

  const clipDurationSec = Math.min(10, Math.max(1, Math.floor(probe.durationSec)));
  const startSec = probe.durationSec > 15 ? Math.round(probe.durationSec * 0.2 * 10) / 10 : 0;

  const outDir = getPreviewTempDir();
  fs.mkdirSync(outDir, { recursive: true });

  // Clean up previous preview clips so temp folder doesn't grow unbounded
  try {
    for (const existing of fs.readdirSync(outDir)) {
      if (existing.startsWith('preview-') && existing.endsWith('.mp4')) {
        try {
          fs.unlinkSync(path.join(outDir, existing));
        } catch {
          // ignore if currently open in player
        }
      }
    }
  } catch {
    // non-fatal
  }

  const hash = crypto
    .createHash('sha1')
    .update(`${filePath}:${Date.now()}`)
    .digest('hex')
    .slice(0, 10);
  const previewPath = path.join(outDir, `preview-${hash}.mp4`);

  const selectedEncoder = selectEncoderForSettings(settings, hardware.availableEncoders);
  const isGpu = isGpuEncoder(selectedEncoder);

  const attempt = async (useHwDecode: boolean, compatibilityFallback: boolean): Promise<string> => {
    const { args, encoder } = buildFfmpegArgs({
      inputPath: filePath,
      outputPath: previewPath,
      probe,
      settings,
      availableEncoders: hardware.availableEncoders,
      logicalCores: hardware.logicalCores,
      useHwDecode,
      compatibilityFallback,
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
  if (isGpu) {
    try {
      encoderUsed = await attempt(true, false);
    } catch {
      encoderUsed = await attempt(false, true);
    }
  } else {
    encoderUsed = await attempt(false, false);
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
