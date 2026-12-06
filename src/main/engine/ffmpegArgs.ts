import {
  getEffectiveQualityValue,
  selectEncoderForSettings
} from '../../shared/presets';
import type { AppSettings, EncoderId, MediaProbeInfo } from '../../shared/types';

export interface BuildFfmpegArgsOptions {
  inputPath: string;
  outputPath: string;
  probe: MediaProbeInfo;
  settings: AppSettings;
  availableEncoders: EncoderId[];
  logicalCores: number;
  useHwDecode: boolean;
  compatibilityFallback?: boolean;
  seekStartSec?: number;
  clipDurationSec?: number;
  includeProgressPipe?: boolean;
}

const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'mov_text',
  'webvtt',
  'text'
]);

const MP4_COPY_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3']);

function isStandard8Bit420(pixFmt?: string): boolean {
  if (!pixFmt) return true;
  const pf = pixFmt.toLowerCase();
  return pf === 'yuv420p' || pf === 'yuvj420p' || pf === 'nv12';
}

export function buildFfmpegArgs(opts: BuildFfmpegArgsOptions): {
  args: string[];
  encoder: EncoderId;
  targetCodec: string;
} {
  const {
    inputPath,
    outputPath,
    probe,
    settings,
    availableEncoders,
    logicalCores,
    useHwDecode,
    compatibilityFallback = false,
    seekStartSec,
    clipDurationSec,
    includeProgressPipe
  } = opts;

  const encoder = selectEncoderForSettings(settings, availableEncoders);
  const targetCodec = encoder.includes('av1')
    ? 'av1'
    : encoder.includes('264')
      ? 'h264'
      : 'hevc';

  const args: string[] = ['-hide_banner', '-y'];

  if (includeProgressPipe) {
    args.push('-progress', 'pipe:1', '-nostats');
  } else {
    args.push('-loglevel', 'error');
  }

  const maxHeight =
    settings.qualityProfile === 'custom' ? settings.customOptions.maxHeight : null;
  const needsScale = maxHeight !== null && probe.height > maxHeight;
  const hasOddDimensions = probe.width % 2 !== 0 || probe.height % 2 !== 0;

  const preserve10Bit =
    !compatibilityFallback &&
    targetCodec !== 'h264' &&
    ((probe.bitDepth ?? 8) >= 10 || Boolean(probe.isHdr));

  const standard8Bit = !preserve10Bit && isStandard8Bit420(probe.pixFmt);
  const canZeroCopyNvenc =
    useHwDecode &&
    !compatibilityFallback &&
    encoder.endsWith('_nvenc') &&
    !hasOddDimensions &&
    standard8Bit;
  const canZeroCopyQsv =
    useHwDecode &&
    !compatibilityFallback &&
    encoder.endsWith('_qsv') &&
    !needsScale &&
    !hasOddDimensions &&
    standard8Bit;
  const canZeroCopyAmf =
    useHwDecode &&
    !compatibilityFallback &&
    encoder.endsWith('_amf') &&
    !needsScale &&
    !hasOddDimensions &&
    standard8Bit;

  if (canZeroCopyNvenc) {
    args.push('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda');
  } else if (canZeroCopyQsv) {
    args.push('-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv');
  } else if (canZeroCopyAmf) {
    args.push('-hwaccel', 'd3d11va', '-hwaccel_output_format', 'd3d11');
  } else if (useHwDecode && !compatibilityFallback && !needsScale && !hasOddDimensions) {
    if (encoder.endsWith('_nvenc')) {
      args.push('-hwaccel', 'cuda');
    } else if (encoder.endsWith('_qsv')) {
      args.push('-hwaccel', 'qsv');
    } else if (encoder.endsWith('_amf')) {
      args.push('-hwaccel', 'd3d11va');
    }
  }

  if (seekStartSec !== undefined && seekStartSec > 0) {
    args.push('-ss', seekStartSec.toFixed(2));
  }

  args.push('-i', inputPath);

  if (clipDurationSec !== undefined && clipDurationSec > 0) {
    args.push('-t', clipDurationSec.toFixed(2));
  }

  // Stream mapping: uppercase V excludes attached cover art images (mjpeg/png)
  args.push('-map', '0:V:0', '-map', '0:a?');

  const compatibleSubIndices: number[] = [];
  for (let i = 0; i < probe.subtitleCodecs.length; i++) {
    if (TEXT_SUBTITLE_CODECS.has(probe.subtitleCodecs[i].toLowerCase())) {
      compatibleSubIndices.push(i);
    }
  }
  for (const subIdx of compatibleSubIndices) {
    args.push('-map', `0:s:${subIdx}`);
  }

  args.push(
    '-map_metadata',
    '0',
    '-movflags',
    '+faststart',
    '-max_muxing_queue_size',
    '1024',
    '-avoid_negative_ts',
    'make_zero'
  );

  // Video filter / pixel format
  const targetPixFmt = preserve10Bit
    ? encoder.endsWith('_nvenc') || encoder.endsWith('_qsv') || encoder.endsWith('_amf')
      ? 'p010le'
      : 'yuv420p10le'
    : 'yuv420p';

  if (canZeroCopyNvenc && needsScale && maxHeight !== null) {
    args.push('-vf', `scale_cuda=-2:'trunc(min(ih,${maxHeight})/2)*2'`);
  } else if (canZeroCopyNvenc || canZeroCopyQsv || canZeroCopyAmf) {
    // Keep frames in VRAM for true zero-copy GPU transcode (no CPU format filter)
  } else if (needsScale && maxHeight !== null) {
    args.push('-vf', `scale=-2:'trunc(min(ih,${maxHeight})/2)*2',format=${targetPixFmt}`);
  } else if (hasOddDimensions) {
    args.push('-vf', `scale=trunc(iw/2)*2:trunc(ih/2)*2,format=${targetPixFmt}`);
  } else {
    args.push('-pix_fmt', targetPixFmt);
  }

  // Preserve HDR/BT.2020 color tags when encoding 10-bit
  if (preserve10Bit) {
    if (probe.colorPrimaries) args.push('-color_primaries', probe.colorPrimaries);
    if (probe.colorTransfer) args.push('-color_trc', probe.colorTransfer);
    if (probe.colorSpace) args.push('-colorspace', probe.colorSpace);
  }

  // Video encoder & quality
  args.push('-c:v', encoder);

  if (targetCodec === 'hevc') {
    args.push('-tag:v', 'hvc1');
  }

  const qualityVal = getEffectiveQualityValue(settings, encoder);
  const cappedThreads = Math.max(2, Math.floor(logicalCores * 0.6));

  if (encoder.endsWith('_nvenc')) {
    if (preserve10Bit && encoder === 'hevc_nvenc') {
      args.push('-profile:v', 'main10');
    }
    if (settings.speedMode === 'fast_gpu') {
      args.push('-preset', 'p4', '-rc', 'vbr', '-cq', String(qualityVal), '-b:v', '0');
    } else if (compatibilityFallback) {
      // Safe fallback for Pascal GPUs (no temporal-aq / multipass)
      args.push(
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-cq',
        String(qualityVal),
        '-b:v',
        '0',
        '-rc-lookahead',
        '20',
        '-spatial-aq',
        '1'
      );
    } else {
      args.push(
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-cq',
        String(qualityVal),
        '-b:v',
        '0',
        '-multipass',
        'qres',
        '-rc-lookahead',
        '20',
        '-spatial-aq',
        '1',
        '-temporal-aq',
        '1'
      );
    }
  } else if (encoder.endsWith('_qsv')) {
    const qsvPreset = settings.speedMode === 'fast_gpu' ? 'fast' : 'slow';
    args.push('-preset', qsvPreset, '-global_quality', String(qualityVal));
  } else if (encoder.endsWith('_amf')) {
    const amfQuality = settings.speedMode === 'fast_gpu' ? 'speed' : 'quality';
    if (compatibilityFallback) {
      args.push(
        '-quality',
        amfQuality,
        '-rc',
        'cqp',
        '-qp_i',
        String(qualityVal),
        '-qp_p',
        String(qualityVal)
      );
    } else {
      args.push(
        '-quality',
        amfQuality,
        '-rc',
        'qvbr',
        '-qvbr_quality_level',
        String(qualityVal)
      );
    }
  } else if (encoder === 'libsvtav1') {
    args.push('-preset', '6', '-crf', String(qualityVal));
    if (settings.quietMode) {
      args.push('-svtav1-params', `lp=${cappedThreads}`);
    }
  } else if (encoder === 'libx265') {
    const cpuPreset = settings.speedMode === 'max_cpu' ? 'slow' : 'medium';
    args.push('-preset', cpuPreset, '-crf', String(qualityVal));
    const x265Params = settings.quietMode
      ? `log-level=error:pools=${cappedThreads}`
      : 'log-level=error';
    args.push('-x265-params', x265Params);
  } else {
    // libx264
    const cpuPreset = settings.speedMode === 'max_cpu' ? 'slow' : 'medium';
    args.push('-preset', cpuPreset, '-crf', String(qualityVal));
    if (settings.quietMode) {
      args.push('-threads', String(cappedThreads));
    }
  }

  // Preserve VFR & 60/120/144fps original timestamps without frame duplication bloat
  args.push('-fps_mode', 'passthrough');

  // Per-stream audio handling: copy compatible tracks individually, preserve surround bitrates
  if (probe.hasAudio && probe.audioCodecs.length > 0) {
    const audioMode =
      settings.qualityProfile === 'custom' ? settings.customOptions.audioMode : 'copy_or_aac';
    const channelsList = probe.audioChannels ?? [];

    for (let i = 0; i < probe.audioCodecs.length; i++) {
      const codec = probe.audioCodecs[i].toLowerCase();
      const ch = channelsList[i] ?? 2;
      if (audioMode === 'copy_or_aac' && MP4_COPY_AUDIO_CODECS.has(codec)) {
        args.push(`-c:a:${i}`, 'copy');
      } else if (audioMode === 'aac_128') {
        args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, ch > 2 ? '256k' : '128k');
      } else {
        args.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, ch > 2 ? '384k' : '160k');
      }
    }
  }

  if (compatibleSubIndices.length > 0) {
    args.push('-c:s', 'mov_text');
  }

  args.push(outputPath);

  return { args, encoder, targetCodec };
}
