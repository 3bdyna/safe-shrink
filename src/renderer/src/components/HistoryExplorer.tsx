import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FolderOpen, RotateCcw, Search, Trash2 } from 'lucide-react';
import type {
  AppLanguage,
  BackupStats,
  HistoryQueryParams,
  HistoryResponse
} from '../../../shared/types';
import type { TranslationDictionary } from '../i18n';
import { formatBytes, formatShortDate } from '../utils/format';
import { Ltr, SizeTransition } from './Bidi';

interface HistoryExplorerProps {
  t: TranslationDictionary;
  language: AppLanguage;
}

export function HistoryExplorer({ t, language }: HistoryExplorerProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] =
    useState<NonNullable<HistoryQueryParams['statusFilter']>>('all');
  const [sortBy, setSortBy] =
    useState<NonNullable<HistoryQueryParams['sortBy']>>('newest');
  const [limit, setLimit] = useState(250);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [backupStats, setBackupStats] = useState<BackupStats | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqSeqRef = useRef(0);

  const showToast = useCallback((msg: string, durationMs = 3800) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setLimit(250);
    }, 240);
    return () => clearTimeout(timer);
  }, [search]);

  const loadHistory = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const h = await window.safeShrink.getHistory({
      search: debouncedSearch,
      statusFilter,
      sortBy,
      limit
    });
    if (reqSeqRef.current === seq) {
      setHistory(h);
    }
  }, [debouncedSearch, statusFilter, sortBy, limit]);

  const loadBackupStats = useCallback(async () => {
    const b = await window.safeShrink.getBackupStats();
    setBackupStats(b);
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    void loadBackupStats();
  }, [loadBackupStats]);

  const handleExportCsv = async () => {
    const res = await window.safeShrink.exportHistoryCsv();
    if (!res.canceled && res.rowCount !== undefined) {
      showToast(t.exportedCsvToast.replace('{count}', String(res.rowCount)), 4000);
    }
  };

  const handleAllowRetry = async (normalizedPath: string, fileName: string) => {
    await window.safeShrink.allowRetry(normalizedPath);
    showToast(t.retryAllowedToast.replace('{name}', fileName), 3500);
    await loadHistory();
  };

  const handleClearBackups = async () => {
    if (!backupStats || backupStats.backupCount === 0) return;
    const msg = t.clearBackupsConfirm.replace(
      '{size}',
      `\u2066${formatBytes(backupStats.totalBackupBytes)}\u2069`
    );
    if (!window.confirm(msg)) return;
    await window.safeShrink.clearBackups();
    await Promise.all([loadHistory(), loadBackupStats()]);
  };

  const totals = history?.totals;

  return (
    <div className="space-y-4">
      {/* Lifetime Summary */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-slate-500 dark:text-zinc-400">{t.lifetimeSaved}</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            <Ltr>{formatBytes(totals?.totalSavedBytes ?? 0)}</Ltr>
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-slate-500 dark:text-zinc-400">{t.totalCompressed}</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">
            {totals?.totalReplaced ?? 0}
          </div>
          {(totals?.legacyImportedCount ?? 0) > 0 && (
            <div className="mt-0.5 text-[11px] text-slate-400 dark:text-zinc-500">
              {t.legacyImportedSub.replace('{count}', String(totals!.legacyImportedCount))}
            </div>
          )}
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-slate-500 dark:text-zinc-400">{t.avgSavings}</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">
            <Ltr>{totals?.avgSavingsPct ?? 0}%</Ltr>
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3.5 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute start-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t.searchPlaceholder}
              className="w-52 rounded-lg border border-slate-300 bg-slate-50 py-1.5 pe-3 ps-8 text-xs focus:border-teal-600 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div className="flex flex-wrap gap-1">
            {(
              [
                ['all', t.filterAll],
                ['replaced', t.filterReplaced],
                ['kept_original', t.filterKept],
                ['skipped', t.filterSkipped],
                ['failed', t.filterFailed]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  statusFilter === key
                    ? 'bg-teal-700 text-white dark:bg-teal-600'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={sortBy}
            onChange={(e) =>
              setSortBy(e.target.value as NonNullable<HistoryQueryParams['sortBy']>)
            }
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
          >
            <option value="newest">{t.sortNewest}</option>
            <option value="biggest_savings">{t.sortBiggest}</option>
            <option value="largest_original">{t.sortLargest}</option>
          </select>

          <button
            type="button"
            onClick={() => void handleExportCsv()}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t.exportCsv}</span>
          </button>

          {backupStats && backupStats.backupCount > 0 && (
            <>
              <button
                type="button"
                onClick={() => void window.safeShrink.openBackupFolder()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>{t.openBackups}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleClearBackups()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>
                  {t.clearBackups} (<Ltr>{formatBytes(backupStats.totalBackupBytes)}</Ltr>)
                </span>
              </button>
            </>
          )}
        </div>
      </div>

      {toast && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
          {toast}
        </div>
      )}

      {/* Zero-Horizontal-Scroll 5-Column History Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="max-h-[480px] overflow-y-auto overflow-x-hidden">
          <table className="w-full table-fixed border-collapse text-start text-xs">
            <thead className="sticky top-0 border-b border-slate-200 bg-slate-50 text-slate-500 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
              <tr>
                <th className="w-[36%] px-3.5 py-2.5 font-semibold">{t.colFile}</th>
                <th className="w-[22%] px-2.5 py-2.5 font-semibold">{t.colSizeFormat}</th>
                <th className="w-[14%] px-2.5 py-2.5 font-semibold">{t.colSaved}</th>
                <th className="w-[18%] px-2.5 py-2.5 font-semibold">{t.colStatus}</th>
                <th className="w-[10%] px-3.5 py-2.5 text-end font-semibold">{t.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
              {!history || history.rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-10 text-center text-slate-400 dark:text-zinc-500"
                  >
                    {t.noHistoryRows}
                  </td>
                </tr>
              ) : (
                history.rows.map((row) => {
                  const lastSep = Math.max(
                    row.file_path.lastIndexOf('\\'),
                    row.file_path.lastIndexOf('/')
                  );
                  const fileName =
                    lastSep >= 0 ? row.file_path.slice(lastSep + 1) : row.file_path;
                  const dirPath = lastSep > 0 ? row.file_path.slice(0, lastSep) : '';
                  const canAllowRetry =
                    row.status === 'KEPT_ORIGINAL' || row.status === 'REPLACED';

                  const hasCodecInfo = Boolean(row.codec_before || row.encoder_used);

                  return (
                    <tr key={row.id} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                      {/* 1. File */}
                      <td className="px-3.5 py-2.5 align-top">
                        <div className="truncate font-medium" title={row.file_path}>
                          <bdi>{fileName}</bdi>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-slate-400">
                          {dirPath && (
                            <span
                              dir="ltr"
                              className="truncate text-start font-mono rtl:text-right"
                              title={dirPath}
                            >
                              {dirPath}
                            </span>
                          )}
                          <span className="shrink-0">
                            {dirPath ? '· ' : ''}
                            {formatShortDate(row.created_at, language)}
                          </span>
                        </div>
                      </td>

                      {/* 2. Size & Format */}
                      <td className="px-2.5 py-2.5 align-top tabular-nums">
                        <div className="truncate font-medium">
                          <SizeTransition
                            before={row.file_size_before}
                            after={row.file_size_after}
                          />
                        </div>
                        <div
                          dir="ltr"
                          className="mt-0.5 truncate text-start font-mono text-[11px] text-slate-400 rtl:text-right"
                        >
                          {hasCodecInfo ? (
                            <>
                              {row.codec_before ?? '—'}
                              {row.codec_after ? ` → ${row.codec_after}` : ''}
                              {row.encoder_used ? ` · ${row.encoder_used}` : ''}
                            </>
                          ) : (
                            '—'
                          )}
                        </div>
                      </td>

                      {/* 3. Saved */}
                      <td className="px-2.5 py-2.5 align-top tabular-nums">
                        {row.saved_bytes !== null && row.saved_pct !== null ? (
                          row.saved_bytes > 0 ? (
                            <div className="text-emerald-700 dark:text-emerald-400">
                              <div className="font-semibold">
                                <Ltr>+{formatBytes(row.saved_bytes)}</Ltr>
                              </div>
                              <div className="text-[11px] opacity-85">
                                <Ltr>{row.saved_pct}%</Ltr>
                              </div>
                            </div>
                          ) : (
                            <div className="text-amber-700 dark:text-amber-400">
                              <div className="font-semibold">
                                <Ltr>{formatBytes(row.saved_bytes)}</Ltr>
                              </div>
                              <div className="text-[11px] opacity-85">
                                <Ltr>{row.saved_pct}%</Ltr>
                              </div>
                            </div>
                          )
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>

                      {/* 4. Status */}
                      <td className="px-2.5 py-2.5 align-top">
                        <span className="inline-block whitespace-nowrap rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium dark:bg-zinc-800">
                          {t.statuses[row.status] ?? row.status}
                        </span>
                        {row.notes && (
                          <div
                            dir="auto"
                            className="mt-0.5 truncate text-[11px] text-slate-400"
                            title={row.notes}
                          >
                            {row.notes}
                          </div>
                        )}
                      </td>

                      {/* 5. Actions */}
                      <td className="px-3.5 py-2.5 text-end align-top">
                        <div className="inline-flex items-center justify-end gap-1">
                          {canAllowRetry && (
                            <button
                              type="button"
                              title={t.allowRetryBtn}
                              aria-label={t.allowRetryBtn}
                              onClick={() => void handleAllowRetry(row.normalized_path, fileName)}
                              className="rounded border border-teal-300 bg-teal-50 p-1.5 text-teal-800 hover:bg-teal-100 dark:border-teal-800 dark:bg-teal-950/50 dark:text-teal-300"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            title={t.showInFolder}
                            aria-label={t.showInFolder}
                            onClick={() => void window.safeShrink.showInFolder(row.file_path)}
                            className="rounded border border-slate-300 p-1.5 text-slate-600 hover:bg-slate-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                          >
                            <FolderOpen className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {history && history.rows.length < history.totalCount && (
          <div className="border-t border-slate-200 bg-slate-50/70 px-4 py-2 text-center dark:border-zinc-800 dark:bg-zinc-950/60">
            <button
              type="button"
              onClick={() => setLimit((prev) => Math.min(500, prev + 250))}
              className="text-xs font-medium text-teal-700 hover:underline dark:text-teal-400"
            >
              {t.loadMoreHistory
                .replace('{shown}', String(history.rows.length))
                .replace('{total}', String(history.totalCount))}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
