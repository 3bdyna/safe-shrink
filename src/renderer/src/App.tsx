import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Cpu, Globe, History, Layers, Settings, ShieldCheck } from 'lucide-react';
import { DEFAULT_SETTINGS } from '../../shared/presets';
import type {
  AppInfo,
  AppSettings,
  CompressionProgressEvent,
  DriveInfo,
  HardwareProfile,
  RunLogEntry,
  ScanProgressEvent,
  ScanSummary
} from '../../shared/types';
import { CompressWorkspace } from './components/CompressWorkspace';
import { HistoryExplorer } from './components/HistoryExplorer';
import { SettingsPanel } from './components/SettingsPanel';
import { getTranslations } from './i18n';

type TabId = 'compress' | 'history' | 'settings';

const INITIAL_COMPRESSION: CompressionProgressEvent = {
  runId: 0,
  running: false,
  state: 'idle',
  currentIndex: 0,
  totalFiles: 0,
  currentFileProgressPct: 0,
  fps: 0,
  speedMultiplier: 0,
  batchProgressPct: 0,
  completedFiles: 0,
  replacedCount: 0,
  keptOriginalCount: 0,
  failedCount: 0,
  skippedCount: 0,
  savedBytesSoFar: 0,
  originalBytesProcessed: 0,
  rollingEtaSec: null,
  elapsedSec: 0,
  pendingBackups: 0,
  postJobCountdownSec: null
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('compress');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [hardware, setHardware] = useState<HardwareProfile | null>(null);
  const [drives, setDrives] = useState<DriveInfo[]>([]);

  const [selectedRoots, setSelectedRoots] = useState<string[]>([]);
  const [scanSummary, setScanSummary] = useState<ScanSummary | null>(null);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [isScanning, setIsScanning] = useState(false);

  const [compression, setCompression] =
    useState<CompressionProgressEvent>(INITIAL_COMPRESSION);
  const [feedLog, setFeedLog] = useState<RunLogEntry[]>([]);

  const t = useMemo(() => getTranslations(settings.language), [settings.language]);

  // Apply language direction
  useEffect(() => {
    document.documentElement.lang = settings.language;
    document.documentElement.dir = settings.language === 'ar' ? 'rtl' : 'ltr';
  }, [settings.language]);

  // Apply theme & native color-scheme for Windows Chromium popups
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark =
        settings.theme === 'dark' || (settings.theme === 'system' && mq.matches);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings.theme]);

  // Initial load & IPC event subscriptions
  useEffect(() => {
    let active = true;
    Promise.all([
      window.safeShrink.getAppInfo(),
      window.safeShrink.getSettings(),
      window.safeShrink.listDrives(),
      window.safeShrink.getCompressionState(),
      window.safeShrink.getHardwareProfile(false)
    ])
      .then(([info, loadedSettings, driveList, compState, hw]) => {
        if (!active) return;
        setAppInfo(info);
        setSettings(loadedSettings);
        setDrives(driveList);
        setCompression(compState);
        setHardware(hw);
      })
      .catch(() => {
        // ignore initial load race
      });

    const unsubScan = window.safeShrink.onScanProgress((ev) => {
      setScanProgress(ev);
    });

    const unsubComp = window.safeShrink.onCompressionProgress((ev) => {
      setCompression(ev);
      if (ev.lastEvent) {
        const entry = ev.lastEvent;
        setFeedLog((prev) => {
          const head = prev[0];
          if (
            head &&
            head.timestamp === entry.timestamp &&
            head.filePath === entry.filePath
          ) {
            return prev;
          }
          return [entry, ...prev].slice(0, 120);
        });
      }
    });

    return () => {
      active = false;
      unsubScan();
      unsubComp();
    };
  }, []);

  const runScan = useCallback(async (roots: string[]) => {
    if (roots.length === 0) {
      setScanSummary(null);
      return;
    }
    setIsScanning(true);
    setScanProgress({
      phase: 'discovering',
      discoveredCount: 0,
      probedCount: 0,
      totalToProbe: 0
    });
    try {
      const summary = await window.safeShrink.scanPaths(roots);
      setScanSummary(summary);
    } finally {
      setIsScanning(false);
      setScanProgress(null);
    }
  }, []);

  const addTargets = useCallback(
    (incoming: string[]) => {
      if (incoming.length === 0) return;
      const merged = Array.from(new Set([...selectedRoots, ...incoming]));
      setSelectedRoots(merged);
      void runScan(merged);
    },
    [selectedRoots, runScan]
  );

  const scanRef = useRef(scanSummary);
  scanRef.current = scanSummary;

  const handleUpdateSettings = useCallback(async (partial: Partial<AppSettings>) => {
    const saved = await window.safeShrink.updateSettings(partial);
    setSettings(saved);
    if (
      scanRef.current &&
      (partial.qualityProfile !== undefined ||
        partial.speedMode !== undefined ||
        partial.customOptions !== undefined ||
        partial.includeAlreadyHevc !== undefined ||
        partial.reprocessCompleted !== undefined)
    ) {
      const updated = await window.safeShrink.reEstimateScan(scanRef.current.items);
      setScanSummary(updated);
    }
  }, []);

  const handleIncludeFile = useCallback(async (fileId: string) => {
    if (!scanRef.current) return;
    const updated = await window.safeShrink.includeFileInScan(scanRef.current.items, fileId);
    setScanSummary(updated);
  }, []);

  const hardwarePill = useMemo(() => {
    if (!hardware) return t.hwDetecting;
    const shortCpu = hardware.cpuModel
      .replace(/\(R\)|\(TM\)|AMD |Intel |Core |Processor|CPU|\d+-Core/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rawGpu = hardware.gpus[0] ?? '';
    const shortGpu = rawGpu
      .replace(/NVIDIA GeForce\s*/gi, '')
      .replace(/AMD Radeon\s*/gi, '')
      .replace(/Intel\(R\)\s*/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const hasNvenc = hardware.availableEncoders.includes('hevc_nvenc');
    const hasQsv = hardware.availableEncoders.includes('hevc_qsv');
    const hasAmf = hardware.availableEncoders.includes('hevc_amf');
    const tag = hasNvenc ? 'NVENC' : hasQsv ? 'QSV' : hasAmf ? 'AMF' : '';

    if (shortGpu && tag) {
      return `${shortGpu} (${tag}) · ${shortCpu}`;
    }
    if (tag) {
      return `${tag} · ${shortCpu}`;
    }
    return `${t.hwCpuOnly} · ${shortCpu}`;
  }, [hardware, t]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-zinc-950 dark:text-zinc-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/95">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-700 text-white dark:bg-teal-600">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">{t.appName}</h1>
                {appInfo && (
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-zinc-800 dark:text-zinc-400">
                    v{appInfo.version}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">{t.tagline}</p>
            </div>
          </div>

          {/* Navigation Tabs */}
          <nav className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-100/70 p-1 dark:border-zinc-800 dark:bg-zinc-950">
            {(
              [
                ['compress', t.navCompress, Layers],
                ['history', t.navHistory, History],
                ['settings', t.navSettings, Settings]
              ] as const
            ).map(([id, label, Icon]) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-zinc-800 dark:text-zinc-100'
                      : 'text-slate-600 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Hardware Pill + Language Toggle */}
          <div className="flex items-center gap-2">
            <div
              title={hardwarePill}
              className="hidden items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 md:inline-flex dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300"
            >
              <Cpu className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />
              <bdi className="max-w-[270px] truncate">{hardwarePill}</bdi>
            </div>

            <button
              type="button"
              onClick={() =>
                void handleUpdateSettings({
                  language: settings.language === 'en' ? 'ar' : 'en'
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{t.langToggle}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-6xl px-5 py-6">
        {activeTab === 'compress' && (
          <CompressWorkspace
            t={t}
            settings={settings}
            hardware={hardware}
            drives={drives}
            selectedRoots={selectedRoots}
            scanSummary={scanSummary}
            scanProgress={scanProgress}
            isScanning={isScanning}
            compression={compression}
            feedLog={feedLog}
            onAddFolders={async () => {
              const folders = await window.safeShrink.pickFolders();
              addTargets(folders);
            }}
            onAddFiles={async () => {
              const files = await window.safeShrink.pickFiles();
              addTargets(files);
            }}
            onAddDrive={(root) => addTargets([root])}
            onDropPaths={(paths) => addTargets(paths)}
            onRemoveRoot={(root) => {
              const next = selectedRoots.filter((r) => r !== root);
              setSelectedRoots(next);
              void runScan(next);
            }}
            onClearRoots={() => {
              setSelectedRoots([]);
              setScanSummary(null);
            }}
            onRescan={() => void runScan(selectedRoots)}
            onCancelScan={() => void window.safeShrink.cancelScan()}
            onIncludeFile={(fileId) => void handleIncludeFile(fileId)}
            onUpdateSettings={(p) => void handleUpdateSettings(p)}
            onStartCompression={() => {
              if (!scanSummary) return;
              setFeedLog([]);
              void window.safeShrink.startCompression(scanSummary.items);
            }}
            onStopAfterCurrent={() => void window.safeShrink.stopAfterCurrent()}
            onSkipCurrent={() => void window.safeShrink.skipCurrent()}
            onStopImmediately={() => void window.safeShrink.stopImmediately()}
            onCancelPostJob={() => void window.safeShrink.cancelPostJobAction()}
            onBackToQueue={() => {
              setCompression(INITIAL_COMPRESSION);
              if (selectedRoots.length > 0) {
                void runScan(selectedRoots);
              }
            }}
            onNavigateSettings={() => setActiveTab('settings')}
          />
        )}

        {activeTab === 'history' && (
          <HistoryExplorer t={t} language={settings.language} />
        )}

        {activeTab === 'settings' && (
          <SettingsPanel
            t={t}
            appInfo={appInfo}
            settings={settings}
            hardware={hardware}
            isRunning={
              compression.running || compression.state === 'stopping_after_current'
            }
            onUpdateSettings={(p) => void handleUpdateSettings(p)}
            onRetestHardware={async () => {
              const fresh = await window.safeShrink.getHardwareProfile(true);
              setHardware(fresh);
            }}
          />
        )}
      </main>
    </div>
  );
}
