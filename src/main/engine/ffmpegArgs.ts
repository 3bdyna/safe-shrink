import { QUALITY_PRESETS, selectEncoderForSettings } from '../../shared/presets';
import type { AppSettings, EncoderId, MediaProbeInfo } from '../../shared/types';

export interface BuildFfmpegArgsOptions {
  inputPath: string;
  outputPath: string;
  probe: MediaProbeInfo;
  settings: AppSettings;
  availableEncoders: EncoderId[];
  logicalCores: number;
  useHwDecode: boolean;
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

const MP4_COPY_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3']);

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
    seekStartSec,
    clipDurationSec,
    includeProgressPipe
  } = opts;

  const encoder = selectEncoderForSettings(settings, availableEncoders);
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

  if (useHwDecode && !needsScale && !hasOddDimensions) {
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

  // Stream mapping
  args.push('-map', '0:v:0', '-map', '0:a?');

  const hasCompatibleSubtitles =
    probe.subtitleCodecs.length > 0 &&
    probe.subtitleCodecs.every((c) => TEXT_SUBTITLE_CODECS.has(c.toLowerCase()));

  if (hasCompatibleSubtitles) {
    args.push('-map', '0:s?');
  }

  args.push('-map_metadata', '0', '-movflags', '+faststart');

  // Video filter / pixel format (ensure even dimensions for NVENC/QSV/AMF/x265)
  if (needsScale && maxHeight !== null) {
    args.push('-vf', `scale=-2:'trunc(min(ih,${maxHeight})/2)*2',format=yuv420p`);
  } else if (hasOddDimensions) {
    args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p');
  } else {
    args.push('-pix_fmt', 'yuv420p');
  }

  // Video encoder & quality
  args.push('-c:v', encoder);

  const presetSpec =
    settings.qualityProfile === 'custom' ? null : QUALITY_PRESETS[settings.qualityProfile];
  const isCustom = presetSpec === null;

  if (encoder.endsWith('_nvenc')) {
    const cq = isCustom ? settings.customOptions.quality : presetSpec!.nvencCq;
    if (settings.speedMode === 'fast_gpu') {
      args.push('-preset', 'p4', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0');
    } else {
      args.push(
        '-preset',
        'p6',
        '-rc',
        'vbr',
        '-cq',
        String(cq),
        '-b:v',
        '0',
        '-rc-lookahead',
        '20',
        '-spatial-aq',
        '1',
        '-temporal-aq',
        '1'
      );
    }
  } else if (encoder === 'hevc_qsv') {
    const qp = isCustom ? settings.customOptions.quality : presetSpec!.qsvQp;
    const qsvPreset = settings.speedMode === 'fast_gpu' ? 'fast' : 'veryslow';
    args.push('-preset', qsvPreset, '-global_quality', String(qp));
  } else if (encoder === 'hevc_amf') {
    const qp = isCustom ? settings.customOptions.quality : presetSpec!.amfQp;
    const amfQuality = settings.speedMode === 'fast_gpu' ? 'speed' : 'quality';
    args.push('-quality', amfQuality, '-rc', 'cqp', '-qp_i', String(qp), '-qp_p', String(qp));
  } else if (encoder === 'libsvtav1') {
    const crf = isCustom ? settings.customOptions.quality : presetSpec!.cpuCrf;
    args.push('-preset', '6', '-crf', String(crf));
  } else {
    // libx265 or libx264
    const crf = isCustom ? settings.customOptions.quality : presetSpec!.cpuCrf;
    const cpuPreset = settings.speedMode === 'max_cpu' ? 'slow' : 'medium';
    args.push('-preset', cpuPreset, '-crf', String(crf));
    if (settings.quietMode) {
      const cappedThreads = Math.max(2, Math.floor(logicalCores * 0.6));
      args.push('-threads', String(cappedThreads));
    }
  }

  // Preserve VFR & 60/120/144fps original timestamps without frame duplication bloat
  args.push('-fps_mode', 'passthrough');

  // Audio handling
  if (probe.hasAudio) {
    const audioMode = isCustom ? settings.customOptions.audioMode : 'copy_or_aac';
    const allCopyable =
      probe.audioCodecs.length > 0 &&
      probe.audioCodecs.every((c) => MP4_COPY_AUDIO_CODECS.has(c.toLowerCase()));

    if (audioMode === 'copy_or_aac' && allCopyable) {
      args.push('-c:a', 'copy');
    } else if (audioMode === 'aac_128') {
      args.push('-c:a', 'aac', '-b:a', '128k');
    } else {
      args.push('-c:a', 'aac', '-b:a', '160k');
    }
  }

  if (hasCompatibleSubtitles) {
    args.push('-c:s', 'mov_text');
  }

  args.push(outputPath);

  const targetCodec = encoder.includes('av1')
    ? 'av1'
    : encoder.includes('264')
      ? 'h264'
      : 'hevc';

  return { args, encoder, targetCodec };
}
