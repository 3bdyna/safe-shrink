import type {
  AppSettings,
  EncoderId,
  HardwareProfile,
  QualityProfileId,
  SpeedMode,
  VideoCodecChoice
} from './types';

export interface QualityPresetSpec {
  id: Exclude<QualityProfileId, 'custom'>;
  nvencCq: number;
  qsvQp: number;
  amfQp: number;
  cpuCrf: number;
  expectedSavingsFactor: number;
  visualMatchPct: number;
}

export const QUALITY_PRESETS: Record<Exclude<QualityProfileId, 'custom'>, QualityPresetSpec> = {
  archive: {
    id: 'archive',
    nvencCq: 24,
    qsvQp: 24,
    amfQp: 24,
    cpuCrf: 20,
    expectedSavingsFactor: 0.42,
    visualMatchPct: 99
  },
  balanced: {
    id: 'balanced',
    nvencCq: 27,
    qsvQp: 27,
    amfQp: 27,
    cpuCrf: 24,
    expectedSavingsFactor: 0.56,
    visualMatchPct: 97
  },
  max_savings: {
    id: 'max_savings',
    nvencCq: 32,
    qsvQp: 32,
    amfQp: 32,
    cpuCrf: 28,
    expectedSavingsFactor: 0.7,
    visualMatchPct: 93
  }
};

export const DEFAULT_SETTINGS: AppSettings = {
  language: 'en',
  theme: 'system',
  qualityProfile: 'balanced',
  speedMode: 'balanced_gpu',
  customOptions: {
    codec: 'hevc',
    quality: 27,
    maxHeight: null,
    minSavingsPercent: 10,
    audioMode: 'copy_or_aac'
  },
  disposalMode: 'recycle_bin',
  backupFolderPath: null,
  permanentDeleteConfirmed: false,
  minSavingsPercent: 10,
  minFileSizeMb: 5,
  includeAlreadyHevc: false,
  reprocessCompleted: false,
  quietMode: false,
  preventSleep: true,
  postJobAction: 'none'
};

export function getVisualMatchPercent(settings: AppSettings): number {
  if (settings.qualityProfile !== 'custom') {
    return QUALITY_PRESETS[settings.qualityProfile].visualMatchPct;
  }
  const q = settings.customOptions.quality;
  let pct = 88;
  if (q <= 20) pct = 99;
  else if (q <= 24) pct = 98;
  else if (q <= 28) pct = 96;
  else if (q <= 32) pct = 93;
  if (settings.customOptions.maxHeight !== null) {
    pct = Math.max(75, pct - 3);
  }
  return pct;
}

export const HARD_BLOCKED_DIR_NAMES = new Set<string>([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'appdata',
  '$recycle.bin',
  'system volume information',
  'recovery',
  'perflogs',
  'msocache',
  'config.msi',
  'boot',
  '_safeshrink_backups',
  'node_modules',
  '.git'
]);

export const VIDEO_EXTENSIONS = new Set<string>([
  '.mp4',
  '.mkv',
  '.mov',
  '.avi',
  '.wmv',
  '.flv',
  '.webm',
  '.m4v',
  '.ts',
  '.mts',
  '.m2ts'
]);

export const ENCODER_DEFINITIONS: Array<{
  id: EncoderId;
  label: string;
  vendor: 'nvidia' | 'intel' | 'amd' | 'cpu';
  codec: VideoCodecChoice;
}> = [
  { id: 'hevc_nvenc', label: 'NVIDIA NVENC (HEVC)', vendor: 'nvidia', codec: 'hevc' },
  { id: 'av1_nvenc', label: 'NVIDIA NVENC (AV1)', vendor: 'nvidia', codec: 'av1' },
  { id: 'h264_nvenc', label: 'NVIDIA NVENC (H.264)', vendor: 'nvidia', codec: 'h264' },
  { id: 'hevc_qsv', label: 'Intel Quick Sync (HEVC)', vendor: 'intel', codec: 'hevc' },
  { id: 'av1_qsv', label: 'Intel Quick Sync (AV1)', vendor: 'intel', codec: 'av1' },
  { id: 'h264_qsv', label: 'Intel Quick Sync (H.264)', vendor: 'intel', codec: 'h264' },
  { id: 'hevc_amf', label: 'AMD AMF (HEVC)', vendor: 'amd', codec: 'hevc' },
  { id: 'av1_amf', label: 'AMD AMF (AV1)', vendor: 'amd', codec: 'av1' },
  { id: 'h264_amf', label: 'AMD AMF (H.264)', vendor: 'amd', codec: 'h264' },
  { id: 'libx265', label: 'CPU x265 (HEVC)', vendor: 'cpu', codec: 'hevc' },
  { id: 'libx264', label: 'CPU x264 (H.264)', vendor: 'cpu', codec: 'h264' },
  { id: 'libsvtav1', label: 'CPU SVT-AV1 (AV1)', vendor: 'cpu', codec: 'av1' }
];

export function selectEncoderForSettings(
  settings: AppSettings,
  availableEncoders: EncoderId[]
): EncoderId {
  const avail = new Set(availableEncoders);
  const desiredCodec: VideoCodecChoice =
    settings.qualityProfile === 'custom' ? settings.customOptions.codec : 'hevc';

  const mode: SpeedMode = settings.speedMode;
  if (mode === 'max_cpu') {
    if (desiredCodec === 'av1' && avail.has('libsvtav1')) return 'libsvtav1';
    if (desiredCodec === 'h264' && avail.has('libx264')) return 'libx264';
    return 'libx265';
  }

  // GPU modes: fast_gpu or balanced_gpu
  if (desiredCodec === 'av1') {
    if (avail.has('av1_nvenc')) return 'av1_nvenc';
    if (avail.has('av1_qsv')) return 'av1_qsv';
    if (avail.has('av1_amf')) return 'av1_amf';
    if (avail.has('libsvtav1')) return 'libsvtav1';
  } else if (desiredCodec === 'h264') {
    if (avail.has('h264_nvenc')) return 'h264_nvenc';
    if (avail.has('h264_qsv')) return 'h264_qsv';
    if (avail.has('h264_amf')) return 'h264_amf';
    if (avail.has('libx264')) return 'libx264';
  } else {
    if (avail.has('hevc_nvenc')) return 'hevc_nvenc';
    if (avail.has('hevc_qsv')) return 'hevc_qsv';
    if (avail.has('hevc_amf')) return 'hevc_amf';
  }

  // Fallback to CPU if no GPU encoder passes self-test
  if (desiredCodec === 'av1' && avail.has('libsvtav1')) return 'libsvtav1';
  if (desiredCodec === 'h264' && avail.has('libx264')) return 'libx264';
  return 'libx265';
}

export function isGpuEncoder(encoder: EncoderId): boolean {
  return encoder.endsWith('_nvenc') || encoder.endsWith('_qsv') || encoder.endsWith('_amf');
}

export function getEffectiveQualityValue(settings: AppSettings, encoder: EncoderId): number {
  if (settings.qualityProfile === 'custom') {
    return settings.customOptions.quality;
  }
  const spec = QUALITY_PRESETS[settings.qualityProfile];
  if (encoder.endsWith('_nvenc')) return spec.nvencCq;
  if (encoder.endsWith('_qsv')) return spec.qsvQp;
  if (encoder.endsWith('_amf')) return spec.amfQp;
  if (encoder === 'libsvtav1') return Math.min(48, spec.cpuCrf + 6);
  return spec.cpuCrf;
}

export function buildHardwareSignature(hardware: HardwareProfile): string {
  const gpuTag = hardware.gpus.length > 0 ? hardware.gpus[0] : hardware.gpuVendor;
  return `${gpuTag}|${hardware.cpuModel}|${hardware.physicalCores}c${hardware.logicalCores}t`
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

export function getEffectiveMinSavingsPercent(settings: AppSettings): number {
  return settings.qualityProfile === 'custom'
    ? settings.customOptions.minSavingsPercent
    : settings.minSavingsPercent;
}
