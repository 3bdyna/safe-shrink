import { QUALITY_PRESETS } from '../../shared/presets';
import type {
  AppSettings,
  EstimateResult,
  HardwareProfile,
  MediaProbeInfo
} from '../../shared/types';

export function estimateFileCompression(
  sizeBytes: number,
  probe: MediaProbeInfo,
  settings: AppSettings,
  hardware: HardwareProfile
): EstimateResult {
  const codec = probe.codec.toLowerCase();

  // Base expected savings factor from selected quality profile
  let baseSavings =
    settings.qualityProfile === 'custom'
      ? Math.min(0.75, Math.max(0.15, (settings.customOptions.quality - 14) / 28))
      : QUALITY_PRESETS[settings.qualityProfile].expectedSavingsFactor;

  // Source codec adjustment
  if (codec === 'hevc' || codec === 'h265') {
    baseSavings *= 0.35;
  } else if (codec === 'av1') {
    baseSavings *= 0.25;
  } else if (codec === 'vp9') {
    baseSavings *= 0.55;
  } else if (codec === 'mpeg4' || codec === 'wmv3' || codec === 'vc1' || codec === 'msmpeg4v3') {
    baseSavings = Math.min(0.82, baseSavings * 1.15);
  }

  // Bitrate density adjustment relative to resolution
  const pixels = Math.max(1, probe.width * probe.height);
  const pixelRatio1080p = pixels / (1920 * 1080);
  const fpsFactor = Math.max(0.5, Math.min(2.0, (probe.fps || 30) / 30));
  const actualBitrate =
    probe.bitrateBps > 0
      ? probe.bitrateBps
      : probe.durationSec > 0
        ? (sizeBytes * 8) / probe.durationSec
        : 0;

  // Expected modern HEVC target bitrate around ~2.8 Mbps for 1080p30 balanced
  const expectedTargetBps = 2_800_000 * Math.pow(pixelRatio1080p, 0.78) * Math.pow(fpsFactor, 0.65);

  let confidence: 'high' | 'medium' | 'low' = 'medium';
  if (actualBitrate > 0 && probe.durationSec > 0) {
    const ratioSavings = 1 - expectedTargetBps / actualBitrate;
    // Blend bitrate-derived estimate with profile base
    const clampedRatio = Math.max(0.05, Math.min(0.88, ratioSavings));
    baseSavings = baseSavings * 0.45 + clampedRatio * 0.55;
    confidence = 'high';
  } else {
    confidence = 'low';
  }

  // Speed mode compression efficiency factor
  if (settings.speedMode === 'max_cpu') {
    baseSavings = Math.min(0.88, baseSavings * 1.15);
  } else if (settings.speedMode === 'fast_gpu') {
    baseSavings *= 0.92;
  }

  // Downscale adjustment if custom maxHeight applies
  if (
    settings.qualityProfile === 'custom' &&
    settings.customOptions.maxHeight &&
    probe.height > settings.customOptions.maxHeight
  ) {
    const scaleFactor = (settings.customOptions.maxHeight / probe.height) ** 1.4;
    baseSavings = Math.min(0.9, 1 - (1 - baseSavings) * scaleFactor);
  }

  const estimatedSavingsPct = Math.max(1, Math.min(90, Math.round(baseSavings * 1000) / 10));
  const estimatedSavedBytes = Math.round(sizeBytes * (estimatedSavingsPct / 100));

  // Time estimate calibrated to 1080p baseline & hardware
  let relativeSpeed = hardware.estimatedRelativeSpeed || 1;
  if (settings.speedMode === 'max_cpu') {
    relativeSpeed = Math.max(0.35, hardware.logicalCores / 14);
  } else if (settings.speedMode === 'fast_gpu') {
    relativeSpeed *= 1.35;
  }

  const resScale = Math.max(0.35, Math.pow(pixelRatio1080p, 0.85));
  const fpsTimeFactor =
    0.35 + 0.65 * Math.max(0.5, Math.min(4.8, (probe.fps || 30) / 30));
  const durationSec = Math.max(1, probe.durationSec);
  const estimatedDurationSec = Math.max(
    1,
    Math.round((durationSec * resScale * fpsTimeFactor) / Math.max(0.2, relativeSpeed))
  );

  return {
    estimatedSavedBytes,
    estimatedSavingsPct,
    estimatedDurationSec,
    confidence
  };
}
