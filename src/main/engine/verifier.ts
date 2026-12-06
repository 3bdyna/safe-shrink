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
  channels?: number;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  disposition?: {
    attached_pic?: number;
  };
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
    if (num > 0 && den > 0 && Number.isFinite(num / den)) {
      return Math.round((num / den) * 100) / 100;
    }
    return 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function estimateFallbackAudioStreamBitrate(codec: string, channels: number): number {
  const ch = Math.max(1, channels || 2);
  const c = codec.toLowerCase();
  if (c.startsWith('pcm_')) return ch * 768_000;
  if (c === 'flac' || c === 'truehd' || c === 'mlp' || c === 'alac') return ch > 2 ? 2_400_000 : 900_000;
  if (c === 'dts') return ch > 2 ? 1_500_000 : 768_000;
  if (c === 'eac3') return ch > 2 ? 640_000 : 256_000;
  if (c === 'ac3') return ch > 2 ? 448_000 : 192_000;
  if (c === 'opus' || c === 'vorbis') return ch > 2 ? 256_000 : 128_000;
  return ch > 2 ? 384_000 : 160_000;
}

function inferBitDepth(pixFmt?: string, bitsPerRawSample?: string): number {
  const raw = Number(bitsPerRawSample);
  if (Number.isFinite(raw) && raw >= 8 && raw <= 16) return raw;
  const pf = (pixFmt ?? '').toLowerCase();
  if (pf.includes('12le') || pf.includes('12be') || pf.includes('p12')) return 12;
  if (pf.includes('10le') || pf.includes('10be') || pf.includes('p010') || pf.includes('p10')) {
    return 10;
  }
  return 8;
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
    const videoStream =
      streams.find(
        (s) =>
          s.codec_type === 'video' &&
          (s.width ?? 0) > 0 &&
          (s.height ?? 0) > 0 &&
          s.disposition?.attached_pic !== 1
      ) ?? streams.find((s) => s.codec_type === 'video' && (s.width ?? 0) > 0);
    if (!videoStream) return null;

    const durationSec =
      Number(parsed.format?.duration ?? videoStream.duration ?? 0) || 0;
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return null;
    }

    const audioStreams = streams.filter((s) => s.codec_type === 'audio');
    const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

    const totalBitrateBps =
      Number(parsed.format?.bit_rate ?? videoStream.bit_rate ?? 0) || 0;
    const audioCodecs = audioStreams.map((a) => (a.codec_name ?? 'unknown').toLowerCase());
    const audioChannels = audioStreams.map((a) => Math.max(1, Number(a.channels) || 2));
    let audioBitrateBps = 0;
    for (let i = 0; i < audioStreams.length; i++) {
      const br = Number(audioStreams[i].bit_rate ?? 0);
      if (Number.isFinite(br) && br > 0) {
        audioBitrateBps += br;
      } else {
        audioBitrateBps += estimateFallbackAudioStreamBitrate(audioCodecs[i], audioChannels[i]);
      }
    }

    const rawVideoBr = Number(videoStream.bit_rate ?? 0);
    const videoBitrateBps =
      Number.isFinite(rawVideoBr) && rawVideoBr > 0
        ? rawVideoBr
        : totalBitrateBps > 0
          ? Math.max(0, Math.round(totalBitrateBps * 0.985 - audioBitrateBps))
          : 0;

    // Fix MKV/VFR "0/0" avg_frame_rate fallback to r_frame_rate
    const avgFps = parseFrameRate(videoStream.avg_frame_rate);
    const rFps = parseFrameRate(videoStream.r_frame_rate);
    const fps = avgFps > 0 && avgFps <= 240 ? avgFps : rFps > 0 && rFps <= 240 ? rFps : 0;

    const pixFmt = (videoStream.pix_fmt ?? '').toLowerCase() || undefined;
    const bitDepth = inferBitDepth(pixFmt, videoStream.bits_per_raw_sample);
    const colorPrimaries = videoStream.color_primaries?.toLowerCase() || undefined;
    const colorTransfer = videoStream.color_transfer?.toLowerCase() || undefined;
    const colorSpace = videoStream.color_space?.toLowerCase() || undefined;
    const isHdr =
      colorTransfer === 'smpte2084' ||
      colorTransfer === 'arib-std-b67' ||
      colorPrimaries === 'bt2020';

    return {
      codec: (videoStream.codec_name ?? 'unknown').toLowerCase(),
      width: videoStream.width ?? 0,
      height: videoStream.height ?? 0,
      durationSec,
      bitrateBps: totalBitrateBps,
      videoBitrateBps,
      audioBitrateBps,
      audioChannels,
      fps,
      pixFmt,
      bitDepth,
      isHdr,
      colorPrimaries,
      colorTransfer,
      colorSpace,
      audioCodecs,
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

  // 3. ffprobe confirms valid video stream, non-zero bitrate, audio stream(s), and duration match
  const outProbe = await probeMediaFile(params.ffprobePath, params.tempPath);
  const derivedOutBitrate =
    outProbe && outProbe.durationSec > 0
      ? outProbe.bitrateBps > 0
        ? outProbe.bitrateBps
        : Math.round((stat.size * 8) / outProbe.durationSec)
      : 0;

  if (
    !outProbe ||
    outProbe.width <= 0 ||
    outProbe.height <= 0 ||
    derivedOutBitrate <= 0
  ) {
    return { ok: false, reason: 'Output failed video stream verification' };
  }

  if (params.srcProbe.hasAudio) {
    if (!outProbe.hasAudio) {
      return { ok: false, reason: 'Output lost audio stream during encode' };
    }
    if (
      params.srcProbe.audioCodecs.length > 1 &&
      outProbe.audioCodecs.length < params.srcProbe.audioCodecs.length
    ) {
      return {
        ok: false,
        reason: `Output lost audio track(s) (${outProbe.audioCodecs.length} vs ${params.srcProbe.audioCodecs.length})`
      };
    }
  }

  const durationDiff = Math.abs(outProbe.durationSec - params.srcProbe.durationSec);
  const tolerance = Math.min(4.0, Math.max(0.85, params.srcProbe.durationSec * 0.012));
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
