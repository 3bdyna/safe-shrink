export type AppLanguage = 'en' | 'ar';
export type AppTheme = 'system' | 'light' | 'dark';

export type QualityProfileId = 'archive' | 'balanced' | 'max_savings' | 'custom';
export type SpeedMode = 'fast_gpu' | 'balanced_gpu' | 'max_cpu';
export type DisposalMode = 'recycle_bin' | 'backup_folder' | 'permanent_delete';
export type PostJobAction = 'none' | 'sleep' | 'shutdown';

export type VideoCodecChoice = 'hevc' | 'av1' | 'h264';
export type AudioModeChoice = 'copy_or_aac' | 'aac_160' | 'aac_128';

export type FileStatus =
  | 'QUEUED'
  | 'ENCODING'
  | 'VERIFYING'
  | 'REPLACED'
  | 'KEPT_ORIGINAL'
  | 'SKIP_CODEC'
  | 'SKIP_CONFLICT'
  | 'SKIP_CORRUPT'
  | 'SKIP_CLOUD'
  | 'SKIP_SMALL'
  | 'SKIP_PROCESSED'
  | 'FAILED_ENCODE'
  | 'FAILED_VERIFY'
  | 'FAILED_REPLACE'
  | 'CANCELLED';

export interface CustomQualityOptions {
  codec: VideoCodecChoice;
  quality: number; // 14..40
  maxHeight: null | 2160 | 1080 | 720;
  minSavingsPercent: number;
  audioMode: AudioModeChoice;
}

export interface AppSettings {
  language: AppLanguage;
  theme: AppTheme;
  qualityProfile: QualityProfileId;
  speedMode: SpeedMode;
  customOptions: CustomQualityOptions;
  disposalMode: DisposalMode;
  backupFolderPath: string | null;
  permanentDeleteConfirmed: boolean;
  minSavingsPercent: number;
  minFileSizeMb: number;
  includeAlreadyHevc: boolean;
  reprocessCompleted: boolean;
  quietMode: boolean;
  preventSleep: boolean;
  postJobAction: PostJobAction;
}

export interface AppInfo {
  version: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  sqliteAvailable: boolean;
  binaries: BinaryPaths;
  legacyCompletedPath: string | null;
}

export interface BinaryPaths {
  ffmpeg: string;
  ffprobe: string;
  ffmpegExists: boolean;
  ffprobeExists: boolean;
  source: 'packaged' | 'resources' | 'path';
}

export type GpuVendor = 'nvidia' | 'intel' | 'amd' | 'none';

export type EncoderId =
  | 'hevc_nvenc'
  | 'av1_nvenc'
  | 'h264_nvenc'
  | 'hevc_qsv'
  | 'av1_qsv'
  | 'h264_qsv'
  | 'hevc_amf'
  | 'av1_amf'
  | 'h264_amf'
  | 'libx265'
  | 'libx264'
  | 'libsvtav1';

export interface EncoderTestResult {
  id: EncoderId;
  label: string;
  vendor: GpuVendor | 'cpu';
  codec: VideoCodecChoice;
  available: boolean;
  latencyMs: number;
  error?: string;
}

export interface HardwareProfile {
  cpuModel: string;
  physicalCores: number;
  logicalCores: number;
  totalRamBytes: number;
  gpus: string[];
  gpuVendor: GpuVendor;
  availableEncoders: EncoderId[];
  encoderResults: EncoderTestResult[];
  recommendedSpeedMode: SpeedMode;
  estimatedRelativeSpeed: number;
  cachedAt: string;
}

export interface DriveInfo {
  root: string;
  label: string;
  driveType: string;
  totalBytes?: number;
  freeBytes?: number;
}

export interface MediaProbeInfo {
  codec: string;
  width: number;
  height: number;
  durationSec: number;
  bitrateBps: number;
  videoBitrateBps?: number;
  audioBitrateBps?: number;
  audioChannels?: number[];
  fps: number;
  pixFmt?: string;
  bitDepth?: number;
  isHdr?: boolean;
  colorPrimaries?: string;
  colorTransfer?: string;
  colorSpace?: string;
  audioCodecs: string[];
  hasAudio: boolean;
  subtitleCodecs: string[];
}

export interface EstimateResult {
  estimatedSavedBytes: number;
  estimatedSavingsPct: number;
  estimatedDurationSec: number;
  confidence: 'high' | 'medium' | 'low';
  predictedOutputBytes?: number;
  estimatedEncodeSec?: number;
  estimatedOverheadSec?: number;
  rawSavingsPct?: number;
  likelyKeptOriginal?: boolean;
}

export interface CalibrationSample {
  fileSizeBefore: number;
  fileSizeAfter: number;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  durationSec: number;
  encodeSec: number;
  postEncodeSec: number | null;
  sourceFps: number;
  codecBefore: string;
  codecAfter: string | null;
  encoderUsed: string;
  qualityProfile: string;
  qualityValue: number | null;
  speedMode: string;
  quietMode: boolean;
  audioBitrateBps: number | null;
}

export interface ScannedFileItem {
  id: string;
  filePath: string;
  rootPath: string;
  relativePath: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  mtimeMs: number;
  status: FileStatus;
  reason?: string;
  probe?: MediaProbeInfo;
  estimate?: EstimateResult;
}

export interface ScanProgressEvent {
  phase: 'discovering' | 'checking_cloud' | 'probing' | 'done' | 'cancelled';
  discoveredCount: number;
  probedCount: number;
  totalToProbe: number;
  currentPath?: string;
}

export interface ScanSummary {
  roots: string[];
  items: ScannedFileItem[];
  queuedCount: number;
  skippedCount: number;
  totalQueuedBytes: number;
  totalEstimatedSavedBytes: number;
  totalEstimatedSavingsPct: number;
  totalEstimatedDurationSec: number;
  cleanedTempCount: number;
  skipBreakdown: Partial<Record<FileStatus, number>>;
  durationMs: number;
}

export interface RunLogEntry {
  timestamp: string;
  filePath: string;
  fileName: string;
  status: FileStatus;
  sizeBefore: number;
  sizeAfter?: number;
  savedBytes?: number;
  savedPct?: number;
  message?: string;
}

export interface CompressionProgressEvent {
  runId: number;
  running: boolean;
  state: 'idle' | 'running' | 'stopping_after_current' | 'completed' | 'stopped' | 'error';
  currentIndex: number;
  totalFiles: number;
  currentFilePath?: string;
  currentFileName?: string;
  currentFileStatus?: FileStatus;
  currentFileProgressPct: number;
  fps: number;
  speedMultiplier: number;
  batchProgressPct: number;
  completedFiles: number;
  replacedCount: number;
  keptOriginalCount: number;
  failedCount: number;
  skippedCount: number;
  savedBytesSoFar: number;
  originalBytesProcessed: number;
  currentFileEtaSec?: number | null;
  rollingEtaSec: number | null;
  elapsedSec: number;
  pendingBackups: number;
  lastEvent?: RunLogEntry;
  errorMessage?: string;
  postJobCountdownSec?: number | null;
  postJobAction?: PostJobAction;
}

export type CompressionState = CompressionProgressEvent;

export interface PreviewResult {
  originalPath: string;
  previewPath: string;
  originalClipEstBytes: number;
  previewBytes: number;
  estimatedPct: number;
  startSec: number;
  durationSec: number;
  encoderUsed: string;
}

export interface FileRecordRow {
  id: number;
  run_id: number | null;
  file_path: string;
  normalized_path: string;
  file_size_before: number;
  mtime_ms: number;
  file_size_after: number | null;
  saved_bytes: number | null;
  saved_pct: number | null;
  status: FileStatus;
  codec_before: string | null;
  codec_after: string | null;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  encode_sec: number | null;
  encoder_used: string | null;
  quality_profile: string | null;
  speed_mode: string | null;
  disposal_mode: string | null;
  notes: string | null;
  backup_path: string | null;
  skip_cleared?: number;
  source_fps?: number | null;
  quality_value?: number | null;
  quiet_mode?: number | null;
  source_width?: number | null;
  source_height?: number | null;
  audio_bitrate_bps?: number | null;
  post_encode_sec?: number | null;
  hw_signature?: string | null;
  created_at: string;
}

export interface HistoryQueryParams {
  search?: string;
  statusFilter?: 'all' | 'replaced' | 'kept_original' | 'skipped' | 'failed';
  sortBy?: 'newest' | 'biggest_savings' | 'largest_original';
  limit?: number;
  offset?: number;
}

export interface HistoryTotals {
  totalProcessed: number;
  totalReplaced: number;
  legacyImportedCount: number;
  totalSavedBytes: number;
  avgSavingsPct: number;
  backupCount: number;
}

export interface HistoryResponse {
  rows: FileRecordRow[];
  totalCount: number;
  totals: HistoryTotals;
}

export interface LegacyImportResult {
  imported: number;
  skippedExisting: number;
  total: number;
  filePath: string;
}

export interface BackupStats {
  backupCount: number;
  backupRoots: string[];
  totalBackupBytes: number;
}

export interface SafeShrinkApi {
  getAppInfo: () => Promise<AppInfo>;
  getSettings: () => Promise<AppSettings>;
  updateSettings: (partial: Partial<AppSettings>) => Promise<AppSettings>;
  getHardwareProfile: (forceRefresh?: boolean) => Promise<HardwareProfile>;
  listDrives: () => Promise<DriveInfo[]>;
  pickFolders: () => Promise<string[]>;
  pickFiles: () => Promise<string[]>;
  pickLegacyFile: () => Promise<string | null>;
  pickBackupFolder: () => Promise<string | null>;
  scanPaths: (roots: string[]) => Promise<ScanSummary>;
  cancelScan: () => Promise<void>;
  reEstimateScan: (items: ScannedFileItem[]) => Promise<ScanSummary>;
  includeFileInScan: (items: ScannedFileItem[], fileId: string) => Promise<ScanSummary>;
  generatePreview: (filePath: string) => Promise<PreviewResult>;
  openPath: (targetPath: string) => Promise<string>;
  showInFolder: (targetPath: string) => Promise<void>;
  startCompression: (items: ScannedFileItem[]) => Promise<void>;
  stopAfterCurrent: () => Promise<void>;
  skipCurrent: () => Promise<void>;
  stopImmediately: () => Promise<void>;
  cancelPostJobAction: () => Promise<void>;
  getCompressionState: () => Promise<CompressionProgressEvent>;
  getHistory: (params?: HistoryQueryParams) => Promise<HistoryResponse>;
  allowRetry: (normalizedPath: string) => Promise<void>;
  exportHistoryCsv: () => Promise<{ canceled: boolean; filePath?: string; rowCount?: number }>;
  importLegacyCompleted: (filePath?: string) => Promise<LegacyImportResult>;
  getBackupStats: () => Promise<BackupStats>;
  openBackupFolder: (rootPath?: string) => Promise<void>;
  clearBackups: () => Promise<{ deletedCount: number; freedBytes: number }>;
  onScanProgress: (cb: (event: ScanProgressEvent) => void) => () => void;
  onCompressionProgress: (cb: (event: CompressionProgressEvent) => void) => () => void;
  getPathForFile: (file: File) => string;
}
