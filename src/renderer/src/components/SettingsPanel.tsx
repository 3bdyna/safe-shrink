import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Cpu, FileUp, FolderOpen, RefreshCw, XCircle } from 'lucide-react';
import type {
  AppInfo,
  AppLanguage,
  AppSettings,
  AppTheme,
  DisposalMode,
  HardwareProfile,
  LegacyImportResult
} from '../../../shared/types';
import type { TranslationDictionary } from '../i18n';
import { formatBytes } from '../utils/format';
import { Ltr } from './Bidi';

interface SettingsPanelProps {
  t: TranslationDictionary;
  appInfo: AppInfo | null;
  settings: AppSettings;
  hardware: HardwareProfile | null;
  isRunning: boolean;
  onUpdateSettings: (partial: Partial<AppSettings>) => void;
  onRetestHardware: () => Promise<void>;
}

export function SettingsPanel({
  t,
  appInfo,
  settings,
  hardware,
  isRunning,
  onUpdateSettings,
  onRetestHardware
}: SettingsPanelProps) {
  const [confirmPermModal, setConfirmPermModal] = useState(false);
  const [retesting, setRetesting] = useState(false);
  const [legacyResult, setLegacyResult] = useState<LegacyImportResult | null>(null);
  const [legacyError, setLegacyError] = useState<string | null>(null);

  const handleSelectDisposal = (mode: DisposalMode) => {
    if (mode === 'permanent_delete' && !settings.permanentDeleteConfirmed) {
      setConfirmPermModal(true);
      return;
    }
    onUpdateSettings({ disposalMode: mode });
  };

  const handleChooseBackupFolder = async () => {
    const picked = await window.safeShrink.pickBackupFolder();
    if (picked) {
      onUpdateSettings({ backupFolderPath: picked });
    }
  };

  const handleRetest = async () => {
    setRetesting(true);
    try {
      await onRetestHardware();
    } finally {
      setRetesting(false);
    }
  };

  const handleImportLegacy = async (customPath?: string) => {
    setLegacyError(null);
    try {
      const res = await window.safeShrink.importLegacyCompleted(customPath);
      setLegacyResult(res);
    } catch (err) {
      setLegacyError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBrowseLegacy = async () => {
    const picked = await window.safeShrink.pickLegacyFile();
    if (picked) {
      await handleImportLegacy(picked);
    }
  };

  return (
    <div className="space-y-4">
      {isRunning && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{t.batchLockedBanner}</span>
        </div>
      )}

      {/* Appearance */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-sm font-semibold">{t.appearanceSection}</h2>
        <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-zinc-300">
              {t.languageLabel}
            </label>
            <div className="mt-2 flex gap-2">
              {(['en', 'ar'] as AppLanguage[]).map((lang) => (
                <button
                  key={lang}
                  type="button"
                  onClick={() => onUpdateSettings({ language: lang })}
                  className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition ${
                    settings.language === lang
                      ? 'border-teal-600 bg-teal-50 text-teal-800 dark:border-teal-500 dark:bg-teal-950/50 dark:text-teal-300'
                      : 'border-slate-300 hover:bg-slate-50 dark:border-zinc-700 dark:hover:bg-zinc-800'
                  }`}
                >
                  {lang === 'en' ? 'English' : 'العربية'}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-zinc-300">
              {t.themeLabel}
            </label>
            <div className="mt-2 flex gap-2">
              {(
                [
                  ['system', t.themeSystem],
                  ['light', t.themeLight],
                  ['dark', t.themeDark]
                ] as [AppTheme, string][]
              ).map(([theme, label]) => (
                <button
                  key={theme}
                  type="button"
                  onClick={() => onUpdateSettings({ theme })}
                  className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition ${
                    settings.theme === theme
                      ? 'border-teal-600 bg-teal-50 text-teal-800 dark:border-teal-500 dark:bg-teal-950/50 dark:text-teal-300'
                      : 'border-slate-300 hover:bg-slate-50 dark:border-zinc-700 dark:hover:bg-zinc-800'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Disposal Mode */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-sm font-semibold">{t.disposalSection}</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          {(['recycle_bin', 'backup_folder', 'permanent_delete'] as DisposalMode[]).map((mode) => {
            const active = settings.disposalMode === mode;
            const copy = t.disposalModes[mode];
            return (
              <button
                key={mode}
                type="button"
                disabled={isRunning}
                onClick={() => handleSelectDisposal(mode)}
                className={`rounded-lg border p-3 text-start transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? 'border-teal-600 bg-teal-50/70 ring-1 ring-teal-600 dark:border-teal-500 dark:bg-teal-950/40 dark:ring-teal-500'
                    : 'border-slate-200 hover:bg-slate-50 dark:border-zinc-800 dark:hover:bg-zinc-800/60'
                }`}
              >
                <div className="text-xs font-semibold">{copy.title}</div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-zinc-400">
                  {copy.desc}
                </div>
              </button>
            );
          })}
        </div>

        {settings.disposalMode === 'backup_folder' && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-950/50">
            <div className="min-w-0 flex-1">
              <span className="text-slate-500 dark:text-zinc-400">{t.backupLocationLabel}: </span>
              {settings.backupFolderPath ? (
                <Ltr className="font-mono font-medium">{settings.backupFolderPath}</Ltr>
              ) : (
                <span className="font-medium">{t.backupDefaultPath}</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => void handleChooseBackupFolder()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>{t.chooseFolderBtn}</span>
              </button>
              {settings.backupFolderPath && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => onUpdateSettings({ backupFolderPath: null })}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-600 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                >
                  {t.resetBtn}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Safety & Performance */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-sm font-semibold">{t.safetyPerfSection}</h2>
        <div className="mt-3 space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label
              title={t.minSavingsDesc}
              className={`block rounded-lg border border-slate-200 p-3 dark:border-zinc-800 ${
                isRunning ? 'opacity-50' : ''
              }`}
            >
              <div className="flex items-center justify-between font-medium">
                <span>{t.minSavingsLabel}</span>
                <Ltr className="font-mono text-teal-700 dark:text-teal-400">
                  {settings.minSavingsPercent}%
                </Ltr>
              </div>
              <input
                type="range"
                min={1}
                max={50}
                disabled={isRunning}
                value={settings.minSavingsPercent}
                onChange={(e) =>
                  onUpdateSettings({ minSavingsPercent: Number(e.target.value) })
                }
                className="mt-2 w-full disabled:cursor-not-allowed"
              />
            </label>

            <label
              title={t.minSizeDesc}
              className={`flex items-center justify-between rounded-lg border border-slate-200 p-3 dark:border-zinc-800 ${
                isRunning ? 'opacity-50' : ''
              }`}
            >
              <div>
                <div className="font-medium">{t.minSizeLabel}</div>
                <div className="mt-0.5 text-[11px] text-slate-500 dark:text-zinc-400">
                  {t.minSizeDesc}
                </div>
              </div>
              <input
                type="number"
                min={0}
                max={500}
                disabled={isRunning}
                value={settings.minFileSizeMb}
                onChange={(e) =>
                  onUpdateSettings({
                    minFileSizeMb: Math.max(0, Number(e.target.value) || 0)
                  })
                }
                className="w-20 rounded border border-slate-300 bg-white px-2 py-1 text-end font-mono disabled:cursor-not-allowed dark:border-zinc-700 dark:bg-zinc-950"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(
              [
                ['includeAlreadyHevc', t.includeHevcLabel, t.includeHevcDesc],
                ['reprocessCompleted', t.reprocessLabel, t.reprocessDesc],
                ['quietMode', t.preventLagLabel, t.preventLagTooltip],
                ['preventSleep', t.preventSleepLabel, t.preventSleepDesc]
              ] as const
            ).map(([key, label, tooltip]) => (
              <label
                key={key}
                title={tooltip}
                className={`flex items-center justify-between gap-3 rounded-lg border border-slate-200 p-3 dark:border-zinc-800 ${
                  isRunning
                    ? 'cursor-not-allowed opacity-50'
                    : 'cursor-pointer hover:bg-slate-50/70 dark:hover:bg-zinc-800/40'
                }`}
              >
                <div>
                  <div className="font-medium">{label}</div>
                  <div className="mt-0.5 text-[11px] text-slate-500 dark:text-zinc-400">
                    {tooltip}
                  </div>
                </div>
                <input
                  type="checkbox"
                  disabled={isRunning}
                  checked={settings[key]}
                  onChange={(e) => onUpdateSettings({ [key]: e.target.checked })}
                  className="h-4 w-4 shrink-0 rounded border-slate-300 text-teal-600 focus:ring-teal-500 disabled:cursor-not-allowed"
                />
              </label>
            ))}
          </div>
        </div>
      </section>

      {/* Legacy Import */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">{t.legacySection}</h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-zinc-400">
              {appInfo?.legacyCompletedPath ? (
                <>
                  {t.legacyDetected}{' '}
                  <Ltr className="font-mono">{appInfo.legacyCompletedPath}</Ltr>
                </>
              ) : (
                t.legacyNotDetected
              )}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {appInfo?.legacyCompletedPath && (
              <button
                type="button"
                onClick={() => void handleImportLegacy(appInfo.legacyCompletedPath!)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-800 dark:bg-teal-600"
              >
                <FileUp className="h-3.5 w-3.5" />
                <span>{t.importDetectedBtn}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleBrowseLegacy()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
            >
              <span>{t.browseLegacyBtn}</span>
            </button>
          </div>
        </div>

        {legacyResult && (
          <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
            {t.legacyResultMsg
              .replace('{imported}', String(legacyResult.imported))
              .replace('{skipped}', String(legacyResult.skippedExisting))
              .replace('{total}', String(legacyResult.total))}
          </p>
        )}
        {legacyError && (
          <p
            dir="auto"
            className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300"
          >
            {legacyError}
          </p>
        )}
      </section>

      {/* Hardware Diagnostics */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Cpu className="h-4 w-4 text-teal-600 dark:text-teal-400" />
            <span>{t.hardwareSection}</span>
          </h2>
          <button
            type="button"
            disabled={retesting}
            onClick={() => void handleRetest()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${retesting ? 'animate-spin' : ''}`} />
            <span>{retesting ? t.retesting : t.retestHardware}</span>
          </button>
        </div>

        {hardware && (
          <div className="mt-3 space-y-3">
            <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/50">
                <dt className="text-slate-500 dark:text-zinc-400">{t.cpuLabel}</dt>
                <dd className="mt-1 font-medium">
                  <Ltr>{hardware.cpuModel}</Ltr>{' '}
                  <span className="text-slate-500 dark:text-zinc-400">
                    (
                    {t.coresThreadsFmt
                      .replace('{cores}', String(hardware.physicalCores))
                      .replace('{threads}', String(hardware.logicalCores))}
                    )
                  </span>
                </dd>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/50">
                <dt className="text-slate-500 dark:text-zinc-400">{t.gpuLabel}</dt>
                <dd className="mt-1 font-medium">
                  {hardware.gpus.length > 0 ? (
                    <Ltr>{hardware.gpus.join(' · ')}</Ltr>
                  ) : (
                    t.unavailable
                  )}
                </dd>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/50">
                <dt className="text-slate-500 dark:text-zinc-400">{t.ramLabel}</dt>
                <dd className="mt-1 font-medium">
                  <Ltr>{formatBytes(hardware.totalRamBytes)}</Ltr>
                </dd>
              </div>
            </dl>

            <div>
              <div className="mb-2 text-xs font-medium text-slate-600 dark:text-zinc-300">
                {t.encodersLabel}
              </div>
              <div className="flex flex-wrap gap-2">
                {hardware.encoderResults.map((enc) => (
                  <div
                    key={enc.id}
                    title={enc.error ?? `${enc.latencyMs} ms`}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                      enc.available
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300'
                        : 'border-slate-200 bg-slate-100 text-slate-500 dark:border-zinc-800 dark:bg-zinc-800/70 dark:text-zinc-400'
                    }`}
                  >
                    {enc.available ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5" />
                    )}
                    <Ltr className="font-mono font-medium">{enc.id}</Ltr>
                    <span className="text-[10px] opacity-80">
                      ({enc.available ? t.available : t.unavailable})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Permanent Delete Confirmation Modal */}
      {confirmPermModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-rose-200 bg-white p-5 shadow-xl dark:border-rose-900 dark:bg-zinc-900">
            <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
              <AlertTriangle className="h-5 w-5" />
              <h3 className="text-sm font-semibold">{t.permDeleteTitle}</h3>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-zinc-300">
              {t.permDeleteBody}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPermModal(false)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                {t.cancel}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmPermModal(false);
                  onUpdateSettings({
                    permanentDeleteConfirmed: true,
                    disposalMode: 'permanent_delete'
                  });
                }}
                className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
              >
                {t.permDeleteConfirmBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
