import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { MediaProbeInfo } from '../../shared/types';

const execFileAsync = promisify(execFile);

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  bit_rate?: string;
  duration?: string;
}

interface FfprobeJson {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    bit_rate?: string;
  };
}

function parseFrameRate(raw?: string): number {
  if (!raw) return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num / den)) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export async function probeMediaFile(
  ffprobePath: string,
  filePath: string
): Promise<MediaProbeInfo | null> {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath
      ],
      { timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
    );

    const parsed = JSON.parse(stdout) as FfprobeJson;
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === 'video' && (s.width ?? 0) > 0);
    if (!videoStream) return null;

    const durationSec =
      Number(parsed.format?.duration ?? videoStream.duration ?? 0) || 0;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return null;
    }

    const audioStreams = streams.filter((s) => s.codec_type === 'audio');
    const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

    const bitrateBps =
      Number(parsed.format?.bit_rate ?? videoStream.bit_rate ?? 0) || 0;

    return {
      codec: (videoStream.codec_name ?? 'unknown').toLowerCase(),
      width: videoStream.width ?? 0,
      height: videoStream.height ?? 0,
      durationSec,
      bitrateBps,
      fps: parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate),
      audioCodecs: audioStreams.map((a) => (a.codec_name ?? 'unknown').toLowerCase()),
      hasAudio: audioStreams.length > 0,
      subtitleCodecs: subtitleStreams.map((s) => (s.codec_name ?? 'unknown').toLowerCase())
    };
  } catch {
    return null;
  }
}

export interface VerifyOutputParams {
  ffprobePath: string;
  tempPath: string;
  originalBytes: number;
  srcProbe: MediaProbeInfo;
  minSavingsPercent: number;
  exitCode: number | null;
  cancelled: boolean;
}

export interface VerificationResult {
  ok: boolean;
  keptOriginal?: boolean;
  reason?: string;
  outputBytes?: number;
  savedBytes?: number;
  savedPct?: number;
  outProbe?: MediaProbeInfo;
}

export async function verifyEncodedOutput(
  params: VerifyOutputParams
): Promise<VerificationResult> {
  // 1. FFmpeg exited cleanly and was not cancelled
  if (params.cancelled) {
    return { ok: false, reason: 'Encoding cancelled' };
  }
  if (params.exitCode !== 0) {
    return { ok: false, reason: `FFmpeg exited with code ${params.exitCode}` };
  }

  // 2. Temp file exists and size > 0
  let stat: fs.Stats;
  try {
    stat = fs.statSync(params.tempPath);
  } catch {
    return { ok: false, reason: 'Output temp file missing after encode' };
  }
  if (stat.size <= 0) {
    return { ok: false, reason: 'Output file is empty (0 bytes)' };
  }

  // 3. ffprobe confirms valid video stream, non-zero bitrate, audio stream (if source had audio), and duration match
  const outProbe = await probeMediaFile(params.ffprobePath, params.tempPath);
  if (
    !outProbe ||
    outProbe.width <= 0 ||
    outProbe.height <= 0 ||
    (outProbe.bitrateBps !== null && outProbe.bitrateBps <= 0)
  ) {
    return { ok: false, reason: 'Output failed video stream verification' };
  }

  if (params.srcProbe.hasAudio && !outProbe.hasAudio) {
    return { ok: false, reason: 'Output lost audio stream during encode' };
  }

  const durationDiff = Math.abs(outProbe.durationSec - params.srcProbe.durationSec);
  const tolerance = Math.max(3.0, params.srcProbe.durationSec * 0.02);
  if (durationDiff > tolerance) {
    return {
      ok: false,
      reason: `Duration mismatch (${outProbe.durationSec.toFixed(1)}s vs ${params.srcProbe.durationSec.toFixed(1)}s)`
    };
  }

  // 4. Savings gate
  const savedBytes = params.originalBytes - stat.size;
  const savedPct = params.originalBytes > 0 ? (savedBytes / params.originalBytes) * 100 : 0;

  if (savedPct < params.minSavingsPercent) {
    const reason =
      savedPct <= 0
        ? 'Larger than original at this quality — kept original (try Balanced or Max Space)'
        : `Saved only ${savedPct.toFixed(1)}% (below ${params.minSavingsPercent}% threshold) — kept original`;
    return {
      ok: false,
      keptOriginal: true,
      outputBytes: stat.size,
      savedBytes,
      savedPct: Math.round(savedPct * 10) / 10,
      outProbe,
      reason
    };
  }

  return {
    ok: true,
    outputBytes: stat.size,
    savedBytes,
    savedPct: Math.round(savedPct * 10) / 10,
    outProbe
  };
}
