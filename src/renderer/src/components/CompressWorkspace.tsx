import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Film,
  FolderOpen,
  HardDrive,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Shield,
  SkipForward,
  Square,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { getEffectiveMinSavingsPercent, getVisualMatchPercent } from '../../../shared/presets';
import type {
  AppSettings,
  CompressionProgressEvent,
  DriveInfo,
  FileStatus,
  HardwareProfile,
  PostJobAction,
  PreviewResult,
  QualityProfileId,
  RunLogEntry,
  ScanProgressEvent,
  ScanSummary,
  ScannedFileItem,
  SpeedMode
} from '../../../shared/types';
import type { TranslationDictionary } from '../i18n';
import { formatBytes, formatDuration } from '../utils/format';
import { Ltr, SizeTransition } from './Bidi';

interface CompressWorkspaceProps {
  t: TranslationDictionary;
  settings: AppSettings;
  hardware: HardwareProfile | null;
  drives: DriveInfo[];
  selectedRoots: string[];
  scanSummary: ScanSummary | null;
  scanProgress: ScanProgressEvent | null;
  isScanning: boolean;
  compression: CompressionProgressEvent;
  feedLog: RunLogEntry[];
  onAddFolders: () => void;
  onAddFiles: () => void;
  onAddDrive: (driveRoot: string) => void;
  onDropPaths: (paths: string[]) => void;
  onRemoveRoot: (root: string) => void;
  onClearRoots: () => void;
  onRescan: () => void;
  onCancelScan: () => void;
  onIncludeFile: (fileId: string) => void;
  onUpdateSettings: (partial: Partial<AppSettings>) => void;
  onStartCompression: () => void;
  onStopAfterCurrent: () => void;
  onSkipCurrent: () => void;
  onStopImmediately: () => void;
  onCancelPostJob: () => void;
  onBackToQueue: () => void;
  onNavigateSettings: () => void;
}

const STATUS_STYLES: Record<string, string> = {
  QUEUED:
    'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/50 dark:text-teal-300 dark:border-teal-900',
  ENCODING:
    'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-900',
  VERIFYING:
    'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-900',
  REPLACED:
    'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-900',
  KEPT_ORIGINAL:
    'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900',
  FAILED_ENCODE:
    'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-900',
  FAILED_VERIFY:
    'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-900',
  FAILED_REPLACE:
    'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-900',
  CANCELLED:
    'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900'
};

function StatusBadge({ status, label }: { status: FileStatus; label: string }) {
  const cls =
    STATUS_STYLES[status] ??
    'bg-slate-100 text-slate-600 border-slate-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700';

  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium ${cls}`}
    >
      {label}
    </span>
  );
}

export function CompressWorkspace(props: CompressWorkspaceProps) {
  const {
    t,
    settings,
    hardware,
    drives,
    selectedRoots,
    scanSummary,
    scanProgress,
    isScanning,
    compression,
    feedLog
  } = props;

  const [dragActive, setDragActive] = useState(false);
  const [driveSelect, setDriveSelect] = useState('');
  const [previewLoadingPath, setPreviewLoadingPath] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [visibleRowLimit, setVisibleRowLimit] = useState(200);

  useEffect(() => {
    setVisibleRowLimit(200);
  }, [scanSummary?.roots]);

  const isLiveDashboard =
    compression.state === 'running' ||
    compression.state === 'stopping_after_current' ||
    compression.state === 'completed' ||
    compression.state === 'stopped' ||
    compression.state === 'error';

  const isRunning =
    compression.state === 'running' || compression.state === 'stopping_after_current';

  const hasGpuEncoder = useMemo(() => {
    if (!hardware) return true;
    return hardware.availableEncoders.some(
      (e) => e.endsWith('_nvenc') || e.endsWith('_qsv') || e.endsWith('_amf')
    );
  }, [hardware]);

  const activeVisualMatchPct = useMemo(() => getVisualMatchPercent(settings), [settings]);

  const cardMatchLabel = (id: QualityProfileId): string => {
    if (id === 'archive') return t.visualMatchArchive;
    if (id === 'balanced') return t.visualMatchBalanced;
    if (id === 'max_savings') return t.visualMatchMax;
    return t.visualMatchCustom.replace(
      '{pct}',
      String(getVisualMatchPercent({ ...settings, qualityProfile: 'custom' }))
    );
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files);
    const paths = files
      .map((f) => {
        try {
          return window.safeShrink.getPathForFile(f);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (paths.length > 0) {
      props.onDropPaths(paths);
    }
  };

  const handlePreview = async (item: ScannedFileItem) => {
    setPreviewLoadingPath(item.filePath);
    setPreviewError(null);
    try {
      const res = await window.safeShrink.generatePreview(item.filePath);
      setPreviewResult(res);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoadingPath(null);
    }
  };

  const handleChooseBackupFolder = async () => {
    const picked = await window.safeShrink.pickBackupFolder();
    if (picked) {
      props.onUpdateSettings({ backupFolderPath: picked });
    }
  };

  if (isLiveDashboard) {
    const isDone =
      compression.state === 'completed' ||
      compression.state === 'stopped' ||
      compression.state === 'error';

    return (
      <div className="space-y-4">
        {compression.postJobCountdownSec !== null &&
          compression.postJobCountdownSec !== undefined &&
          compression.postJobAction &&
          compression.postJobAction !== 'none' && (
            <div className="flex items-center justify-between gap-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {t.postJobCountdown[compression.postJobAction].replace(
                    '{sec}',
                    String(compression.postJobCountdownSec)
                  )}
                </span>
              </div>
              <button
                type="button"
                onClick={props.onCancelPostJob}
                className="rounded-lg border border-amber-400 bg-white px-3 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-zinc-900 dark:text-amber-200"
              >
                {t.cancelAction}
              </button>
            </div>
          )}

        {/* Calm Top Metrics */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {t.liveSpaceSaved}
            </div>
            <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              <Ltr>{formatBytes(compression.savedBytesSoFar)}</Ltr>
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {t.overallProgress}
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 text-2xl font-semibold tabular-nums">
              <Ltr>
                {compression.completedFiles} / {compression.totalFiles}
              </Ltr>
              <Ltr className="text-sm font-normal text-slate-500 dark:text-zinc-400">
                ({compression.batchProgressPct.toFixed(0)}%)
              </Ltr>
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {t.rollingEta}
            </div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">
              {compression.rollingEtaSec === null
                ? t.calculatingEta
                : formatDuration(compression.rollingEtaSec, settings.language)}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {t.currentSpeed}
            </div>
            <div className="mt-1 flex items-baseline gap-2 text-2xl font-semibold tabular-nums">
              <Ltr>
                {compression.speedMultiplier > 0
                  ? `${compression.speedMultiplier.toFixed(2)}x`
                  : '—'}
              </Ltr>
              {compression.fps > 0 && (
                <span className="text-xs font-normal text-slate-500 dark:text-zinc-400">
                  <Ltr>{compression.fps}</Ltr> {t.fpsUnit}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Active File / Completion Card */}
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          {!isDone ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-zinc-400">
                    <span>{t.currentFileLabel}</span>
                    {compression.currentFileStatus && (
                      <StatusBadge
                        status={compression.currentFileStatus}
                        label={t.statuses[compression.currentFileStatus]}
                      />
                    )}
                  </div>
                  <div className="mt-1 truncate text-sm font-semibold">
                    <bdi>{compression.currentFileName ?? '—'}</bdi>
                  </div>
                </div>
                <div className="flex shrink-0 items-baseline gap-2 tabular-nums">
                  {compression.currentFileEtaSec !== null &&
                    compression.currentFileEtaSec !== undefined &&
                    compression.currentFileEtaSec > 0 && (
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {formatDuration(compression.currentFileEtaSec, settings.language)}{' '}
                        {t.currentFileEta}
                      </span>
                    )}
                  <Ltr className="text-sm font-semibold text-teal-700 dark:text-teal-400">
                    {compression.currentFileProgressPct.toFixed(1)}%
                  </Ltr>
                </div>
              </div>

              <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-zinc-800">
                <div
                  className="h-full rounded-full bg-teal-600 transition-all duration-200 dark:bg-teal-500"
                  style={{
                    width: `${Math.min(100, Math.max(0, compression.currentFileProgressPct))}%`
                  }}
                />
              </div>

              <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-zinc-400">
                <span>{t.overallProgress}</span>
                <Ltr className="tabular-nums">{compression.batchProgressPct.toFixed(1)}%</Ltr>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-zinc-800">
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all duration-300 dark:bg-emerald-500"
                  style={{ width: `${Math.min(100, Math.max(0, compression.batchProgressPct))}%` }}
                />
              </div>

              {(compression.pendingBackups ?? 0) > 0 && (
                <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-teal-200 bg-teal-50/70 px-2.5 py-1 text-[11px] font-medium text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300">
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  <span>
                    {t.pendingBackupsBadge.replace(
                      '{count}',
                      String(compression.pendingBackups)
                    )}
                  </span>
                </div>
              )}

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-zinc-800">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={compression.state === 'stopping_after_current'}
                    onClick={props.onStopAfterCurrent}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                  >
                    <PauseCircle className="h-3.5 w-3.5" />
                    <span>{t.stopAfterCurrent}</span>
                  </button>
                  <button
                    type="button"
                    onClick={props.onSkipCurrent}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                  >
                    <SkipForward className="h-3.5 w-3.5 rtl:-scale-x-100" />
                    <span>{t.skipFile}</span>
                  </button>
                  <button
                    type="button"
                    onClick={props.onStopImmediately}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-300 dark:hover:bg-rose-950"
                  >
                    <Square className="h-3.5 w-3.5" />
                    <span>{t.stopImmediately}</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <label
                    title={t.preventLagTooltip}
                    className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-zinc-300"
                  >
                    <input
                      type="checkbox"
                      checked={settings.quietMode}
                      onChange={(e) => props.onUpdateSettings({ quietMode: e.target.checked })}
                      className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                    />
                    <span>{t.preventLagLabel}</span>
                  </label>
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-slate-500 dark:text-zinc-400">{t.postJobLabel}:</span>
                    <select
                      value={settings.postJobAction}
                      onChange={(e) =>
                        props.onUpdateSettings({ postJobAction: e.target.value as PostJobAction })
                      }
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="none">{t.postJobActions.none}</option>
                      <option value="sleep">{t.postJobActions.sleep}</option>
                      <option value="shutdown">{t.postJobActions.shutdown}</option>
                    </select>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h3 className="flex items-center gap-2 text-base font-semibold">
                  <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                  <span>
                    {compression.state === 'completed'
                      ? t.runCompletedTitle
                      : compression.state === 'stopped'
                        ? t.runStoppedTitle
                        : t.runErrorTitle}
                  </span>
                </h3>
                <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-600 dark:text-zinc-300">
                  <span>
                    {t.summaryReplaced}: <strong>{compression.replacedCount}</strong>
                  </span>
                  <span>
                    {t.summaryKept}: <strong>{compression.keptOriginalCount}</strong>
                  </span>
                  <span>
                    {t.summaryFailed}:{' '}
                    <strong>{compression.failedCount + compression.skippedCount}</strong>
                  </span>
                </div>
                {compression.errorMessage && (
                  <p dir="auto" className="mt-2 text-xs text-rose-600 dark:text-rose-400">
                    {compression.errorMessage}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={props.onBackToQueue}
                className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500"
              >
                {t.backToQueue}
              </button>
            </div>
          )}
        </div>

        {/* Live Feed */}
        <div className="rounded-xl border border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <div className="border-b border-slate-200 px-4 py-2.5 text-xs font-semibold text-slate-500 ltr:uppercase ltr:tracking-wider dark:border-zinc-800 dark:text-zinc-400">
            {t.liveFeedHeading}
          </div>
          <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto dark:divide-zinc-800">
            {feedLog.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-slate-400 dark:text-zinc-500">
                —
              </div>
            ) : (
              feedLog.map((entry) => (
                <div
                  key={`${entry.timestamp}-${entry.filePath}`}
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">
                      <bdi>{entry.fileName}</bdi>
                    </div>
                    {entry.message && (
                      <div dir="auto" className="truncate text-slate-500 dark:text-zinc-400">
                        {entry.message}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    {entry.sizeAfter !== undefined && entry.savedPct !== undefined && (
                      <span className="text-slate-600 dark:text-zinc-300">
                        <SizeTransition
                          before={entry.sizeBefore}
                          after={entry.sizeAfter}
                          savedPct={entry.savedPct}
                          showDeltaBadge
                        />
                      </span>
                    )}
                    <StatusBadge status={entry.status} label={t.statuses[entry.status]} />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    );
  }

  const queuedCount = scanSummary?.queuedCount ?? 0;
  const effectiveMinSavings = getEffectiveMinSavingsPercent(settings);
  const allItems = scanSummary?.items ?? [];
  const visibleItems = allItems.slice(0, visibleRowLimit);
  const remainingHiddenRows = Math.max(0, allItems.length - visibleItems.length);

  return (
    <div className="space-y-4">
      {/* Target Picker + Drag & Drop Zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={handleDrop}
        className={`rounded-xl border-2 border-dashed p-4 transition ${
          dragActive
            ? 'border-teal-500 bg-teal-50/60 dark:border-teal-400 dark:bg-teal-950/30'
            : 'border-slate-300 bg-white dark:border-zinc-700 dark:bg-zinc-900'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300">
              <Upload className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">{t.dropTitle}</h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400">{t.dropSubtitle}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={props.onAddFolders}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t.addFolder}</span>
            </button>
            <button
              type="button"
              onClick={props.onAddFiles}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
            >
              <Film className="h-3.5 w-3.5" />
              <span>{t.addFiles}</span>
            </button>
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900">
              <HardDrive className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-zinc-400" />
              <select
                aria-label={t.selectDrive}
                value={driveSelect}
                onChange={(e) => {
                  const val = e.target.value;
                  setDriveSelect('');
                  if (val) props.onAddDrive(val);
                }}
                className="bg-transparent text-xs font-medium focus:outline-none"
              >
                <option value="">{t.drivePlaceholder}</option>
                {drives.map((d) => (
                  <option key={d.root} value={d.root}>
                    {`\u2066${d.root}\u2069 (\u2068${d.label}\u2069${
                      d.freeBytes ? ` · \u2066${formatBytes(d.freeBytes)}\u2069 ${t.freeLabel}` : ''
                    })`}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div
            title={t.shieldTooltip}
            className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400"
          >
            <Shield className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
            <span>{t.shieldShort}</span>
          </div>

          {selectedRoots.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedRoots.map((root) => (
                <span
                  key={root}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] dark:border-zinc-700 dark:bg-zinc-800"
                >
                  <bdi dir="ltr" className="max-w-[220px] truncate text-start rtl:text-right">
                    {root}
                  </bdi>
                  <button
                    type="button"
                    onClick={() => props.onRemoveRoot(root)}
                    className="text-slate-400 hover:text-rose-600"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                disabled={isScanning}
                onClick={props.onRescan}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-teal-700 hover:bg-teal-50 disabled:opacity-50 dark:text-teal-400 dark:hover:bg-teal-950/50"
              >
                <RefreshCw className={`h-3 w-3 ${isScanning ? 'animate-spin' : ''}`} />
                <span>{t.rescan}</span>
              </button>
              <button
                type="button"
                onClick={props.onClearRoots}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-slate-500 hover:text-rose-600 dark:text-zinc-400"
              >
                <Trash2 className="h-3 w-3" />
                <span>{t.clearTargets}</span>
              </button>
            </div>
          )}
        </div>

        {isScanning && scanProgress && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-2 text-xs dark:border-teal-900 dark:bg-teal-950/40">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-teal-800 dark:text-teal-300">
                {scanProgress.phase === 'discovering'
                  ? `${t.scanningDiscovering} (${scanProgress.discoveredCount})`
                  : scanProgress.phase === 'checking_cloud'
                    ? t.scanningCloud
                    : `${t.scanningProbing} (${scanProgress.probedCount}/${scanProgress.totalToProbe})`}
              </div>
              {scanProgress.currentPath && (
                <div
                  dir="ltr"
                  className="truncate text-start font-mono text-[11px] text-slate-500 rtl:text-right dark:text-zinc-400"
                >
                  {scanProgress.currentPath}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={props.onCancelScan}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            >
              {t.cancelScan}
            </button>
          </div>
        )}
      </div>

      {/* Options Bar */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Quality Profiles */}
          <div className="lg:col-span-7">
            <div className="mb-2 text-xs font-semibold text-slate-500 ltr:uppercase ltr:tracking-wider dark:border-zinc-800 dark:text-zinc-400">
              {t.qualityHeading}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(['archive', 'balanced', 'max_savings', 'custom'] as QualityProfileId[]).map(
                (id) => {
                  const active = settings.qualityProfile === id;
                  const copy = t.qualityProfiles[id];
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => props.onUpdateSettings({ qualityProfile: id })}
                      className={`flex flex-col justify-between rounded-lg border p-2.5 text-start transition ${
                        active
                          ? 'border-teal-600 bg-teal-50/70 ring-1 ring-teal-600 dark:border-teal-500 dark:bg-teal-950/40 dark:ring-teal-500'
                          : 'border-slate-200 bg-slate-50/60 hover:bg-slate-100 dark:border-zinc-800 dark:bg-zinc-950/40 dark:hover:bg-zinc-800/70'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold">{copy.title}</span>
                        </div>
                        {copy.badge && (
                          <span className="mt-1 inline-block rounded bg-teal-700/10 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700 dark:bg-teal-400/15 dark:text-teal-300">
                            {copy.badge}
                          </span>
                        )}
                        <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400">
                          {copy.desc}
                        </div>
                      </div>
                      <div className="mt-2 inline-flex w-fit items-center gap-1 rounded bg-white/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-teal-700 dark:bg-zinc-900 dark:text-teal-300">
                        {settings.language === 'ar' ? (
                          <>
                            <span>{t.visualMatchLabel}</span>
                            <Ltr>{cardMatchLabel(id)}</Ltr>
                          </>
                        ) : (
                          <>
                            <Ltr>{cardMatchLabel(id)}</Ltr>
                            <span>{t.visualMatchLabel}</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                }
              )}
            </div>

            {settings.qualityProfile === 'custom' && (
              <div className="mt-3 grid grid-cols-2 gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs sm:grid-cols-5 dark:border-zinc-800 dark:bg-zinc-950/50">
                <label className="flex flex-col gap-1">
                  <span className="font-medium text-slate-600 dark:text-zinc-300">
                    {t.customCodec}
                  </span>
                  <select
                    value={settings.customOptions.codec}
                    onChange={(e) =>
                      props.onUpdateSettings({
                        customOptions: {
                          ...settings.customOptions,
                          codec: e.target.value as AppSettings['customOptions']['codec']
                        }
                      })
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="hevc">HEVC</option>
                    <option value="av1">AV1</option>
                    <option value="h264">H.264</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="font-medium text-slate-600 dark:text-zinc-300">
                    {t.customQuality}: {settings.customOptions.quality}
                  </span>
                  <input
                    type="range"
                    min={14}
                    max={40}
                    value={settings.customOptions.quality}
                    onChange={(e) =>
                      props.onUpdateSettings({
                        customOptions: {
                          ...settings.customOptions,
                          quality: Number(e.target.value)
                        }
                      })
                    }
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="font-medium text-slate-600 dark:text-zinc-300">
                    {t.customMaxHeight}
                  </span>
                  <select
                    value={settings.customOptions.maxHeight ?? ''}
                    onChange={(e) =>
                      props.onUpdateSettings({
                        customOptions: {
                          ...settings.customOptions,
                          maxHeight: e.target.value
                            ? (Number(e.target.value) as 2160 | 1080 | 720)
                            : null
                        }
                      })
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="">{t.customMaxHeightOriginal}</option>
                    <option value="2160">2160p</option>
                    <option value="1080">1080p</option>
                    <option value="720">720p</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="font-medium text-slate-600 dark:text-zinc-300">
                    {t.customAudio}
                  </span>
                  <select
                    value={settings.customOptions.audioMode}
                    onChange={(e) =>
                      props.onUpdateSettings({
                        customOptions: {
                          ...settings.customOptions,
                          audioMode: e.target.value as AppSettings['customOptions']['audioMode']
                        }
                      })
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="copy_or_aac">{t.audioCopyOrAac}</option>
                    <option value="aac_160">{t.audioAac160}</option>
                    <option value="aac_128">{t.audioAac128}</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="font-medium text-slate-600 dark:text-zinc-300">
                    {t.customMinSavings}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={80}
                    value={settings.customOptions.minSavingsPercent}
                    onChange={(e) =>
                      props.onUpdateSettings({
                        customOptions: {
                          ...settings.customOptions,
                          minSavingsPercent: Math.max(1, Math.min(80, Number(e.target.value) || 10))
                        }
                      })
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Speed Mode + Disposal Pill */}
          <div className="flex flex-col justify-between gap-3 lg:col-span-5">
            <div>
              <div className="mb-2 text-xs font-semibold text-slate-500 ltr:uppercase ltr:tracking-wider dark:text-zinc-400">
                {t.speedHeading}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(['fast_gpu', 'balanced_gpu', 'max_cpu'] as SpeedMode[]).map((mode) => {
                  const active = settings.speedMode === mode;
                  const disabled = mode !== 'max_cpu' && !hasGpuEncoder;
                  const copy = t.speedModes[mode];
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabled}
                      onClick={() => props.onUpdateSettings({ speedMode: mode })}
                      className={`rounded-lg border p-2.5 text-start transition disabled:opacity-40 ${
                        active
                          ? 'border-teal-600 bg-teal-50/70 ring-1 ring-teal-600 dark:border-teal-500 dark:bg-teal-950/40 dark:ring-teal-500'
                          : 'border-slate-200 bg-slate-50/60 hover:bg-slate-100 dark:border-zinc-800 dark:bg-zinc-950/40 dark:hover:bg-zinc-800/70'
                      }`}
                    >
                      <div className="text-xs font-semibold">{copy.title}</div>
                      <div className="mt-1 text-[11px] leading-tight text-slate-500 dark:text-zinc-400">
                        {copy.desc}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-950/50">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <span className="text-slate-500 dark:text-zinc-400">{t.disposalHeading}: </span>
                  <span className="font-semibold">{t.disposalModes[settings.disposalMode].title}</span>
                </div>
                <button
                  type="button"
                  onClick={props.onNavigateSettings}
                  className="font-medium text-teal-700 hover:underline dark:text-teal-400"
                >
                  {t.changeInSettings}
                </button>
              </div>
              {settings.disposalMode === 'backup_folder' && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/70 pt-1.5 text-[11px] dark:border-zinc-800">
                  <button
                    type="button"
                    onClick={() => void handleChooseBackupFolder()}
                    title={settings.backupFolderPath ?? t.backupDefaultPath}
                    className={`truncate text-slate-600 hover:text-teal-700 dark:text-zinc-300 dark:hover:text-teal-400 ${
                      settings.backupFolderPath ? 'font-mono' : ''
                    }`}
                  >
                    {settings.backupFolderPath ? (
                      <Ltr>{settings.backupFolderPath}</Ltr>
                    ) : (
                      <span>{t.backupDefaultPath}</span>
                    )}
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleChooseBackupFolder()}
                      className="font-medium text-teal-700 hover:underline dark:text-teal-400"
                    >
                      {t.chooseFolderBtn}
                    </button>
                    {settings.backupFolderPath && (
                      <button
                        type="button"
                        onClick={() => props.onUpdateSettings({ backupFolderPath: null })}
                        className="text-slate-500 hover:text-rose-600 dark:text-zinc-400"
                      >
                        {t.resetBtn}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Estimate Summary + Start CTA */}
      {scanSummary && (
        <>
          {scanSummary.cleanedTempCount > 0 && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
              {t.cleanedTempNotice.replace('{count}', String(scanSummary.cleanedTempCount))}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="text-xs text-slate-500 dark:text-zinc-400">{t.filesReady}</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-xl font-semibold tabular-nums">{scanSummary.queuedCount}</span>
                <span className="text-[11px] text-slate-400">
                  <Ltr>{formatBytes(scanSummary.totalQueuedBytes)}</Ltr>
                </span>
              </div>
              {scanSummary.skippedCount > 0 && (
                <div className="mt-0.5 text-[11px] text-slate-400">
                  {t.skippedBadge}: {scanSummary.skippedCount}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="text-xs text-slate-500 dark:text-zinc-400">{t.estSpaceSaved}</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                <Ltr>{formatBytes(scanSummary.totalEstimatedSavedBytes)}</Ltr>
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                <Ltr>~{scanSummary.totalEstimatedSavingsPct}%</Ltr>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="text-xs text-slate-500 dark:text-zinc-400">{t.estTime}</div>
              <div className="mt-1 text-xl font-semibold tabular-nums">
                {formatDuration(scanSummary.totalEstimatedDurationSec, settings.language)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="text-xs text-slate-500 dark:text-zinc-400">{t.visualMatchLabel}</div>
              <div className="mt-1 text-xl font-semibold tabular-nums text-teal-700 dark:text-teal-400">
                <Ltr>~{activeVisualMatchPct}%</Ltr>
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {t.qualityProfiles[settings.qualityProfile].desc}
              </div>
            </div>

            <div className="col-span-2 flex items-center lg:col-span-1">
              <button
                type="button"
                disabled={queuedCount === 0 || isScanning || isRunning}
                onClick={props.onStartCompression}
                className="flex h-full min-h-[72px] w-full items-center justify-center gap-2 rounded-xl bg-teal-700 px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-45 dark:bg-teal-600 dark:hover:bg-teal-500"
              >
                <Play className="h-4 w-4 fill-current" />
                <span>{t.startCompression}</span>
              </button>
            </div>
          </div>

          {previewError && (
            <div
              dir="auto"
              className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300"
            >
              {previewError}
            </div>
          )}

          {/* File Queue Table */}
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
            <div className="max-h-96 overflow-auto">
              <table className="w-full border-collapse text-start text-xs">
                <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">{t.colFile}</th>
                    <th className="px-3 py-2.5 font-semibold">{t.colSize}</th>
                    <th className="px-3 py-2.5 font-semibold">{t.colFormat}</th>
                    <th className="px-3 py-2.5 font-semibold">{t.colStatus}</th>
                    <th className="px-3 py-2.5 font-semibold">{t.colEstSaved}</th>
                    <th className="px-4 py-2.5 text-end font-semibold">{t.colActions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  {visibleItems.map((item) => {
                    const canInclude =
                      item.status === 'SKIP_PROCESSED' || item.status === 'SKIP_CODEC';
                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40"
                      >
                        <td className="max-w-[280px] px-4 py-2.5">
                          <div className="truncate font-medium" title={item.filePath}>
                            <bdi>{item.fileName}</bdi>
                          </div>
                          <div
                            dir="ltr"
                            className="truncate text-start font-mono text-[11px] text-slate-400 rtl:text-right"
                          >
                            {item.relativePath}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">
                          <Ltr>{formatBytes(item.sizeBytes)}</Ltr>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-slate-600 dark:text-zinc-300">
                          <Ltr>
                            {item.probe
                              ? `${item.probe.codec.toUpperCase()} · ${item.probe.width}×${item.probe.height}`
                              : item.extension.replace('.', '').toUpperCase()}
                          </Ltr>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <StatusBadge status={item.status} label={t.statuses[item.status]} />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">
                          {item.estimate ? (
                            item.estimate.likelyKeptOriginal ? (
                              <span
                                title={t.likelyKeptHint.replace(
                                  '{min}',
                                  String(effectiveMinSavings)
                                )}
                                className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400"
                              >
                                <Ltr>~{item.estimate.rawSavingsPct ?? 0}%</Ltr>
                                <span className="text-[11px] opacity-80">
                                  ({t.statuses.KEPT_ORIGINAL})
                                </span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                                <Ltr>~{formatBytes(item.estimate.estimatedSavedBytes)}</Ltr>
                                <Ltr>({item.estimate.estimatedSavingsPct}%)</Ltr>
                              </span>
                            )
                          ) : (
                            <span dir="auto" className="text-slate-400">
                              {item.reason ?? '—'}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-end">
                          {item.status === 'QUEUED' && (
                            <button
                              type="button"
                              disabled={previewLoadingPath !== null}
                              onClick={() => void handlePreview(item)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                            >
                              <Eye className="h-3 w-3" />
                              <span>
                                {previewLoadingPath === item.filePath
                                  ? t.generatingPreview
                                  : t.preview10s}
                              </span>
                            </button>
                          )}
                          {canInclude && (
                            <button
                              type="button"
                              onClick={() => props.onIncludeFile(item.id)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-teal-300 bg-teal-50 px-2.5 py-1 text-[11px] font-medium text-teal-800 hover:bg-teal-100 dark:border-teal-800 dark:bg-teal-950/60 dark:text-teal-300 dark:hover:bg-teal-950"
                            >
                              <Plus className="h-3 w-3" />
                              <span>{t.includeBtn}</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {remainingHiddenRows > 0 && (
              <div className="border-t border-slate-200 bg-slate-50/70 px-4 py-2 text-center dark:border-zinc-800 dark:bg-zinc-950/60">
                <button
                  type="button"
                  onClick={() => setVisibleRowLimit((prev) => prev + 300)}
                  className="text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
                >
                  {t.showMoreRows.replace('{count}', String(remainingHiddenRows))}
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {!scanSummary && !isScanning && (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-8 text-center text-xs text-slate-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
          {t.emptyQueueHint}
        </div>
      )}

      {/* 10s Preview Modal */}
      {previewResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-zinc-800">
              <h3 className="text-sm font-semibold">{t.previewModalTitle}</h3>
              <button
                type="button"
                onClick={() => setPreviewResult(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <dl className="mt-4 space-y-2 text-xs">
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-zinc-400">{t.previewStartAt}</dt>
                <dd className="font-mono">
                  {formatDuration(previewResult.startSec, settings.language)}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-zinc-400">{t.previewOrigClip}</dt>
                <dd className="font-mono">
                  <Ltr>{formatBytes(previewResult.originalClipEstBytes)}</Ltr>
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-zinc-400">{t.previewNewClip}</dt>
                <dd className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                  <Ltr>{formatBytes(previewResult.previewBytes)}</Ltr>
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-zinc-400">{t.previewEstSavings}</dt>
                <dd className="font-semibold">
                  <Ltr>{previewResult.estimatedPct}%</Ltr>
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-500 dark:text-zinc-400">{t.previewEncoder}</dt>
                <dd className="font-mono">
                  <Ltr>{previewResult.encoderUsed}</Ltr>
                </dd>
              </div>
            </dl>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPreviewResult(null)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                {t.close}
              </button>
              <button
                type="button"
                onClick={() => void window.safeShrink.openPath(previewResult.previewPath)}
                className="rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 dark:bg-teal-600"
              >
                {t.openInPlayer}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
