import {
  QUALITY_PRESETS,
  getEffectiveMinSavingsPercent,
  getEffectiveQualityValue,
  isGpuEncoder,
  selectEncoderForSettings
} from '../../shared/presets';
import type {
  AppSettings,
  CalibrationSample,
  EncoderId,
  EstimateResult,
  HardwareProfile,
  MediaProbeInfo,
  SpeedMode
} from '../../shared/types';

export interface CalibrationFactors {
  speedMult: number;
  bitrateMult: number;
  overheadSec: number | null;
  sampleCount: number;
}

const MP4_COPY_AUDIO_CODECS = new Set(['aac', 'mp3', 'ac3', 'eac3']);
const PIXELS_1080P = 1920 * 1080;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function trimmedMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length >= 6) {
    const trim = Math.floor(sorted.length * 0.15);
    const sliced = sorted.slice(trim, sorted.length - trim);
    const mid = Math.floor(sliced.length / 2);
    return sliced.length % 2 === 1
      ? sliced[mid]
      : (sliced[mid - 1] + sliced[mid]) / 2;
  }
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function getSourceCodecEfficiency(codec: string): number {
  const c = codec.toLowerCase();
  if (c === 'av1') return 0.48;
  if (c === 'hevc' || c === 'h265') return 0.62;
  if (c === 'vp9') return 0.68;
  if (c === 'h264' || c === 'avc1') return 1.0;
  if (
    c === 'mpeg4' ||
    c === 'wmv3' ||
    c === 'vc1' ||
    c === 'msmpeg4v3' ||
    c === 'flv1' ||
    c === 'h263' ||
    c === 'theora' ||
    c === 'vp8'
  ) {
    return 1.35;
  }
  if (c === 'mpeg2video' || c === 'mpeg1video') return 1.85;
  if (c === 'mjpeg' || c === 'prores' || c === 'dnxhd' || c === 'rawvideo') return 3.4;
  return 1.05;
}

function getTargetCodecEfficiency(encoder: EncoderId): number {
  if (encoder.includes('av1')) return 0.48;
  if (encoder.includes('264')) return 1.0;
  return 0.62;
}

function getEncoderBitrateRef(
  encoder: EncoderId,
  speedMode: SpeedMode
): { refBps: number; qRef: number } {
  const fast = speedMode === 'fast_gpu';
  switch (encoder) {
    case 'hevc_nvenc':
      return { refBps: fast ? 3_050_000 : 2_650_000, qRef: 27 };
    case 'av1_nvenc':
      return { refBps: fast ? 2_450_000 : 2_100_000, qRef: 27 };
    case 'h264_nvenc':
      return { refBps: fast ? 4_500_000 : 4_050_000, qRef: 27 };
    case 'hevc_qsv':
      return { refBps: fast ? 3_200_000 : 2_850_000, qRef: 27 };
    case 'av1_qsv':
      return { refBps: fast ? 2_600_000 : 2_250_000, qRef: 27 };
    case 'h264_qsv':
      return { refBps: fast ? 4_700_000 : 4_250_000, qRef: 27 };
    case 'hevc_amf':
      return { refBps: fast ? 3_350_000 : 2_950_000, qRef: 27 };
    case 'av1_amf':
      return { refBps: fast ? 2_700_000 : 2_350_000, qRef: 27 };
    case 'h264_amf':
      return { refBps: fast ? 4_800_000 : 4_350_000, qRef: 27 };
    case 'libsvtav1':
      return { refBps: 2_150_000, qRef: 30 };
    case 'libx264':
      return { refBps: speedMode === 'max_cpu' ? 3_400_000 : 3_800_000, qRef: 24 };
    case 'libx265':
    default:
      return { refBps: speedMode === 'max_cpu' ? 2_200_000 : 2_500_000, qRef: 24 };
  }
}

function getBase1080p30Speed(
  encoder: EncoderId,
  speedMode: SpeedMode,
  hardware: HardwareProfile
): number {
  const effCores =
    Math.max(1, hardware.physicalCores || 1) +
    0.3 * Math.max(0, (hardware.logicalCores || 1) - (hardware.physicalCores || 1));
  const coreScale = Math.pow(effCores / 8, 0.72);

  const gpuSpeedBase = Math.max(2.0, hardware.estimatedRelativeSpeed || 4.5);

  switch (encoder) {
    case 'hevc_nvenc':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.7 : gpuSpeedBase;
    case 'av1_nvenc':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.75 : gpuSpeedBase * 1.05;
    case 'h264_nvenc':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 2.05 : gpuSpeedBase * 1.25;
    case 'hevc_qsv':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.85 : gpuSpeedBase;
    case 'av1_qsv':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.7 : gpuSpeedBase * 0.95;
    case 'h264_qsv':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 2.1 : gpuSpeedBase * 1.3;
    case 'hevc_amf':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.65 : gpuSpeedBase;
    case 'av1_amf':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 1.7 : gpuSpeedBase * 1.02;
    case 'h264_amf':
      return speedMode === 'fast_gpu' ? gpuSpeedBase * 2.0 : gpuSpeedBase * 1.28;
    case 'libsvtav1':
      return Math.max(0.25, 1.05 * coreScale);
    case 'libx264':
      return Math.max(0.4, (speedMode === 'max_cpu' ? 1.35 : 2.5) * coreScale);
    case 'libx265':
    default:
      return Math.max(0.18, (speedMode === 'max_cpu' ? 0.38 : 0.85) * coreScale);
  }
}

function estimateOutputAudioBitrateBps(probe: MediaProbeInfo, settings: AppSettings): number {
  if (!probe.hasAudio || probe.audioCodecs.length === 0) return 0;
  const audioMode =
    settings.qualityProfile === 'custom' ? settings.customOptions.audioMode : 'copy_or_aac';

  const channelsList = probe.audioChannels ?? [];
  const trackCount = probe.audioCodecs.length;
  const avgSrcPerTrack =
    probe.audioBitrateBps && probe.audioBitrateBps > 0
      ? probe.audioBitrateBps / trackCount
      : 160_000;

  let totalOutBps = 0;
  for (let i = 0; i < trackCount; i++) {
    const codec = probe.audioCodecs[i]?.toLowerCase() ?? 'unknown';
    const ch = channelsList[i] ?? 2;
    if (audioMode === 'copy_or_aac' && MP4_COPY_AUDIO_CODECS.has(codec)) {
      totalOutBps += avgSrcPerTrack;
    } else if (audioMode === 'aac_128') {
      totalOutBps += ch > 2 ? 256_000 : 128_000;
    } else {
      totalOutBps += ch > 2 ? 384_000 : 160_000;
    }
  }
  return Math.round(totalOutBps);
}

function computeWorkAndBitratePrior(
  sizeBytes: number,
  probe: MediaProbeInfo,
  settings: AppSettings,
  hardware: HardwareProfile,
  encoder: EncoderId,
  q: number
): {
  predVideoBps: number;
  predAudioBps: number;
  baseEncodeSec: number;
  isGpu: boolean;
} {
  const maxHeight =
    settings.qualityProfile === 'custom' ? settings.customOptions.maxHeight : null;
  const needsScale = maxHeight !== null && probe.height > maxHeight;
  const hasOddDimensions = probe.width % 2 !== 0 || probe.height % 2 !== 0;

  let outWidth = probe.width;
  let outHeight = probe.height;
  if (needsScale && maxHeight !== null && probe.height > 0) {
    outHeight = Math.floor(maxHeight / 2) * 2;
    outWidth = Math.max(2, Math.round((probe.width * (outHeight / probe.height)) / 2) * 2);
  } else if (hasOddDimensions) {
    outWidth = Math.max(2, Math.floor(probe.width / 2) * 2);
    outHeight = Math.max(2, Math.floor(probe.height / 2) * 2);
  }

  const inPixels = Math.max(1, probe.width * probe.height);
  const outPixels = Math.max(1, outWidth * outHeight);
  const inRes = inPixels / PIXELS_1080P;
  const outRes = outPixels / PIXELS_1080P;
  const fps = probe.fps > 0 && probe.fps <= 240 ? probe.fps : 30;
  const fpsBitrateFactor = Math.pow(clamp(fps / 30, 0.5, 4.8), 0.55);

  const durationSec = Math.max(0.5, probe.durationSec || 1);
  const totalSrcBps =
    probe.bitrateBps > 0
      ? probe.bitrateBps
      : sizeBytes > 0
        ? (sizeBytes * 8) / durationSec
        : 0;
  const srcAudioBps = probe.hasAudio
    ? probe.audioBitrateBps && probe.audioBitrateBps > 0
      ? probe.audioBitrateBps
      : probe.audioCodecs.length * 160_000
    : 0;
  const srcVideoBps =
    probe.videoBitrateBps && probe.videoBitrateBps > 0
      ? probe.videoBitrateBps
      : Math.max(0, totalSrcBps * 0.985 - srcAudioBps);

  const { refBps, qRef } = getEncoderBitrateRef(encoder, settings.speedMode);
  const qFactor = clamp(Math.pow(2, (qRef - q) / 6.5), 0.14, 6.0);
  const outResFactor = Math.pow(outRes, 0.78);
  const inResFactor = Math.pow(inRes, 0.78);

  const srcCodecEff = getSourceCodecEfficiency(probe.codec);
  const targetCodecEff = getTargetCodecEfficiency(encoder);

  const refSrcH264 = 5_500_000 * inResFactor * fpsBitrateFactor;
  const complexity =
    srcVideoBps > 0
      ? Math.pow(clamp((srcVideoBps * srcCodecEff) / Math.max(100_000, refSrcH264), 0.32, 3.0), 0.45)
      : 1.0;

  let predVideoBps = refBps * qFactor * outResFactor * fpsBitrateFactor * complexity;

  // Account for generation loss when re-encoding same or newer codec without downscaling
  if (!needsScale && srcCodecEff <= targetCodecEff) {
    const genMult = srcCodecEff < targetCodecEff ? 1.25 : 1.15;
    predVideoBps *= genMult;
  }

  const predAudioBps = estimateOutputAudioBitrateBps(probe, settings);

  // Encode speed model
  const isGpu = isGpuEncoder(encoder);
  const baseSpeed = getBase1080p30Speed(encoder, settings.speedMode, hardware);
  const quietFactor = settings.quietMode ? (isGpu ? 0.94 : 0.64) : 1.0;
  const qSpeedFactor = clamp(Math.pow(2, (q - qRef) / 28), 0.72, 1.35);
  const codecLower = probe.codec.toLowerCase();
  const decodePenalty =
    (probe.bitDepth ?? 8) >= 10 || codecLower === 'av1' || codecLower === 'vp9' ? 0.82 : 1.0;

  const gpuCanZeroCopyScale = encoder.endsWith('_nvenc');
  const swDecodeForced =
    !isGpu || hasOddDimensions || (needsScale && !gpuCanZeroCopyScale);
  const pixelWork =
    Math.max(
      0.22,
      (swDecodeForced ? 0.45 : 0.25) * Math.pow(inRes, 0.88) +
        (swDecodeForced ? 0.55 : 0.75) * Math.pow(outRes, 0.88)
    ) * (swDecodeForced && isGpu ? 1.2 : 1.0);
  const fpsWork = 0.22 + 0.78 * clamp(fps / 30, 0.5, 4.8);

  const effectiveSpeed = Math.max(0.12, baseSpeed * quietFactor * qSpeedFactor * decodePenalty);
  const baseEncodeSec = Math.max(0.4, (durationSec * pixelWork * fpsWork) / effectiveSpeed);

  return { predVideoBps, predAudioBps, baseEncodeSec, isGpu };
}

export function computeCalibrationFactors(
  samples: CalibrationSample[],
  settings: AppSettings,
  hardware: HardwareProfile
): CalibrationFactors {
  if (!samples || samples.length === 0) {
    return { speedMult: 1, bitrateMult: 1, overheadSec: null, sampleCount: 0 };
  }

  const speedRatios: number[] = [];
  const bitrateRatios: number[] = [];
  const overheads: number[] = [];

  for (const s of samples) {
    if (s.qualityProfile === 'custom' && s.qualityValue === null) {
      continue;
    }

    const encoder = s.encoderUsed as EncoderId;
    const sampleQualityProfile =
      s.qualityProfile === 'archive' ||
      s.qualityProfile === 'balanced' ||
      s.qualityProfile === 'max_savings' ||
      s.qualityProfile === 'custom'
        ? s.qualityProfile
        : 'balanced';

    const sampleSettings: AppSettings = {
      ...settings,
      qualityProfile: sampleQualityProfile,
      speedMode:
        s.speedMode === 'fast_gpu' || s.speedMode === 'balanced_gpu' || s.speedMode === 'max_cpu'
          ? s.speedMode
          : settings.speedMode,
      quietMode: s.quietMode,
      customOptions: {
        ...settings.customOptions,
        quality: s.qualityValue ?? settings.customOptions.quality,
        maxHeight:
          s.sourceHeight > s.height && (s.height === 2160 || s.height === 1080 || s.height === 720)
            ? s.height
            : null
      }
    };

    const q =
      s.qualityValue ??
      (sampleQualityProfile !== 'custom'
        ? encoder.endsWith('_nvenc')
          ? QUALITY_PRESETS[sampleQualityProfile].nvencCq
          : encoder.endsWith('_qsv')
            ? QUALITY_PRESETS[sampleQualityProfile].qsvQp
            : encoder.endsWith('_amf')
              ? QUALITY_PRESETS[sampleQualityProfile].amfQp
              : QUALITY_PRESETS[sampleQualityProfile].cpuCrf
        : 27);

    const synthProbe: MediaProbeInfo = {
      codec: s.codecBefore || 'h264',
      width: s.sourceWidth,
      height: s.sourceHeight,
      durationSec: s.durationSec,
      bitrateBps: Math.round((s.fileSizeBefore * 8) / Math.max(0.5, s.durationSec)),
      audioBitrateBps: s.audioBitrateBps ?? 160_000,
      fps: s.sourceFps || 30,
      audioCodecs: s.audioBitrateBps === 0 ? [] : ['aac'],
      hasAudio: s.audioBitrateBps !== 0,
      subtitleCodecs: []
    };

    const prior = computeWorkAndBitratePrior(
      s.fileSizeBefore,
      synthProbe,
      sampleSettings,
      hardware,
      encoder,
      q
    );

    if (s.encodeSec >= 0.5 && prior.baseEncodeSec >= 0.4) {
      // Observed speed multiplier relative to prior (>1 means faster than prior)
      const obsSpeedMult = clamp(prior.baseEncodeSec / s.encodeSec, 0.2, 5.0);
      speedRatios.push(obsSpeedMult);
    }

    const obsTotalBps = (s.fileSizeAfter * 8) / Math.max(0.5, s.durationSec);
    const obsVideoBps = Math.max(80_000, obsTotalBps / 1.015 - prior.predAudioBps);
    if (prior.predVideoBps > 50_000) {
      const obsBrMult = clamp(obsVideoBps / prior.predVideoBps, 0.35, 2.8);
      bitrateRatios.push(obsBrMult);
    }

    if (s.postEncodeSec !== null && s.postEncodeSec >= 0 && s.postEncodeSec <= 25) {
      overheads.push(s.postEncodeSec);
    }
  }

  const medSpeed = trimmedMedian(speedRatios);
  const medBr = trimmedMedian(bitrateRatios);
  const medOverhead = trimmedMedian(overheads);

  // Empirical Bayes shrinkage toward prior 1.0 (converges smoothly within ~4-8 samples)
  const wSpeed = speedRatios.length / (speedRatios.length + 4);
  const wBr = bitrateRatios.length / (bitrateRatios.length + 5);

  const speedMult = medSpeed !== null ? 1 * (1 - wSpeed) + medSpeed * wSpeed : 1;
  const bitrateMult = medBr !== null ? 1 * (1 - wBr) + medBr * wBr : 1;

  return {
    speedMult: clamp(speedMult, 0.25, 4.0),
    bitrateMult: clamp(bitrateMult, 0.45, 2.2),
    overheadSec: medOverhead !== null && overheads.length >= 2 ? medOverhead : null,
    sampleCount: Math.max(speedRatios.length, bitrateRatios.length)
  };
}

export function estimateFileCompression(
  sizeBytes: number,
  probe: MediaProbeInfo,
  settings: AppSettings,
  hardware: HardwareProfile,
  calibration?: CalibrationFactors
): EstimateResult {
  const encoder = selectEncoderForSettings(settings, hardware.availableEncoders);
  const q = getEffectiveQualityValue(settings, encoder);

  const prior = computeWorkAndBitratePrior(sizeBytes, probe, settings, hardware, encoder, q);
  const calibBr = calibration?.bitrateMult ?? 1;
  const calibSpeed = calibration?.speedMult ?? 1;

  const durationSec = Math.max(0.5, probe.durationSec || 1);
  const predVideoBps = prior.predVideoBps * calibBr;
  const predictedOutputBytes = Math.max(
    1024,
    Math.round(((predVideoBps + prior.predAudioBps) / 8) * durationSec * 1.015)
  );

  const rawSavedBytes = Math.max(0, sizeBytes - predictedOutputBytes);
  const rawSavingsPct =
    sizeBytes > 0
      ? clamp(Math.round(((sizeBytes - predictedOutputBytes) / sizeBytes) * 1000) / 10, 0, 95)
      : 0;

  const minSavings = getEffectiveMinSavingsPercent(settings);
  const likelyKeptOriginal = rawSavingsPct < minSavings;

  const estimatedSavingsPct = likelyKeptOriginal ? 0 : rawSavingsPct;
  const estimatedSavedBytes = likelyKeptOriginal ? 0 : rawSavedBytes;

  const estimatedEncodeSec = Math.max(0.4, prior.baseEncodeSec / Math.max(0.2, calibSpeed));
  const defaultOverheadSec =
    (prior.isGpu ? 1.1 : 0.6) +
    (process.platform === 'win32' ? 0.35 : 0.15) +
    predictedOutputBytes / (300 * 1024 * 1024);
  const estimatedOverheadSec =
    calibration?.overheadSec !== null && calibration?.overheadSec !== undefined
      ? Math.max(0.3, calibration.overheadSec)
      : Math.round(defaultOverheadSec * 10) / 10;

  const estimatedDurationSec = Math.max(1, Math.round(estimatedEncodeSec + estimatedOverheadSec));

  const hasReliableProbe = probe.durationSec > 0 && (probe.bitrateBps > 0 || sizeBytes > 0);
  const confidence: 'high' | 'medium' | 'low' =
    hasReliableProbe && (calibration?.sampleCount ?? 0) >= 3
      ? 'high'
      : hasReliableProbe
        ? 'medium'
        : 'low';

  return {
    estimatedSavedBytes,
    estimatedSavingsPct,
    estimatedDurationSec,
    confidence,
    predictedOutputBytes,
    estimatedEncodeSec: Math.round(estimatedEncodeSec * 10) / 10,
    estimatedOverheadSec: Math.round(estimatedOverheadSec * 10) / 10,
    rawSavingsPct,
    likelyKeptOriginal
  };
}
