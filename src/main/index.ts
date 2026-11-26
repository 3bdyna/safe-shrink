import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppInfo,
  AppSettings,
  BackupStats,
  DriveInfo,
  HardwareProfile,
  HistoryQueryParams,
  HistoryResponse,
  LegacyImportResult,
  PreviewResult,
  ScanSummary,
  ScannedFileItem
} from '../shared/types';
import { SafeShrinkDatabase } from './db/database';
import {
  CompressionEngine,
  clearBackupsFromRoots,
  getBackupStatsForRoots
} from './engine/compressor';
import { cleanupPreviewTempDir, generateTenSecondPreview } from './engine/preview';
import { getBinaryPaths } from './ffmpeg/binaries';
import { profileHardware, setCachedHardwareProfile } from './hardware/profiler';
import { SafeScanner, listWindowsDrives } from './scanner/scanner';

const isSmokeTest = process.argv.includes('--smoke-test');
const isE2eTest = process.argv.includes('--e2e-test');

async function runSmokeTest(): Promise<void> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);');
    const stmt = db.prepare('SELECT id FROM t;');
    const rowRecord = stmt.get() as { id: number } | undefined;
    db.close();

    const row = rowRecord?.id;
    if (row !== 1) {
      throw new Error(`Expected row 1 from node:sqlite, got ${JSON.stringify(rowRecord)}`);
    }

    const binaries = getBinaryPaths(true);
    if (!binaries.ffmpegExists || !binaries.ffprobeExists) {
      throw new Error(
        `Missing bundled FFmpeg binaries: ffmpeg=${binaries.ffmpeg} (${binaries.ffmpegExists}), ffprobe=${binaries.ffprobe} (${binaries.ffprobeExists})`
      );
    }

    process.stdout.write(
      `${JSON.stringify({
        smoke: 'ok',
        electron: process.versions.electron,
        node: process.versions.node,
        sqlite: true,
        row,
        binaries,
        legacyCompletedPath: detectLegacyCompletedPath()
      })}\n`
    );
    app.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${JSON.stringify({
        smoke: 'error',
        electron: process.versions.electron,
        node: process.versions.node,
        sqlite: false,
        error: message
      })}\n`
    );
    app.exit(1);
  }
}

async function checkSqliteAvailable(): Promise<boolean> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.close();
    return true;
  } catch {
    return false;
  }
}

function detectLegacyCompletedPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'legacy', 'logs', 'completed.txt'),
    path.resolve(app.getAppPath(), 'legacy', 'logs', 'completed.txt'),
    path.resolve(path.dirname(process.execPath), '..', '..', 'legacy', 'logs', 'completed.txt')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function resolveWindowIcon(): string | undefined {
  const candidates = [
    path.join(app.getAppPath(), 'resources', 'icon.png'),
    path.resolve(__dirname, '../../resources/icon.png'),
    path.resolve(process.cwd(), 'resources', 'icon.png')
  ];
  return candidates.find((c) => fs.existsSync(c));
}

if (isSmokeTest) {
  void runSmokeTest();
} else if (isE2eTest) {
  app.whenReady().then(async () => {
    try {
      const { runE2eSuite } = await import('./e2e/runner');
      await runE2eSuite();
      app.exit(0);
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      process.stderr.write(`E2E FAILED:\n${msg}\n`);
      app.exit(1);
    }
  });
} else {
  let mainWindow: BrowserWindow | null = null;
  let db: SafeShrinkDatabase;
  let scanner: SafeScanner;
  let engine: CompressionEngine;
  let cachedHw: HardwareProfile | null = null;
  let forceClosing = false;

  const createMainWindow = (): BrowserWindow => {
    const win = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 960,
      minHeight: 640,
      show: false,
      icon: resolveWindowIcon(),
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('close', (e) => {
      if (forceClosing || !engine.isRunning()) {
        return;
      }
      e.preventDefault();
      const lang = db.getSettings().language;
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons:
          lang === 'ar'
            ? ['إيقاف آمن وإغلاق', 'إبقاء التشغيل']
            : ['Stop safely & close', 'Keep running'],
        defaultId: 1,
        cancelId: 1,
        title: lang === 'ar' ? 'الضغط قيد التشغيل' : 'Compression in Progress',
        message:
          lang === 'ar'
            ? 'عملية الضغط لا تزال جارية. هل تريد إيقافها بأمان وحذف الملف المؤقت دون المساس بالملفات الأصلية؟'
            : 'Video compression is currently running. Stop safely, clean up the temp file, and close? Original files remain untouched.'
      });

      if (choice === 0) {
        forceClosing = true;
        engine.cleanupOnQuitSync();
        win.close();
      }
    });

    const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
    if (!app.isPackaged && rendererUrl) {
      void win.loadURL(rendererUrl);
    } else {
      void win.loadFile(path.join(__dirname, '../renderer/index.html'));
    }

    return win;
  };

  app.whenReady().then(async () => {
    db = new SafeShrinkDatabase();
    scanner = new SafeScanner();
    engine = new CompressionEngine();

    cachedHw = db.getCachedHardwareProfile();
    if (cachedHw) {
      setCachedHardwareProfile(cachedHw);
    }

    const ensureHardware = async (forceRefresh = false): Promise<HardwareProfile> => {
      const isStale =
        cachedHw !== null &&
        (cachedHw.gpus.length === 0 || cachedHw.availableEncoders.length === 0);

      if (cachedHw && !forceRefresh && !isStale) {
        return cachedHw;
      }

      const hadCachedProfile = Boolean(db.getCachedHardwareProfile());
      const fresh = await profileHardware(forceRefresh || isStale);
      cachedHw = fresh;
      db.saveCachedHardwareProfile(fresh);

      // Auto-select max_cpu on very first run if no GPU encoder passed
      const settings = db.getSettings();
      if (
        !hadCachedProfile &&
        fresh.recommendedSpeedMode === 'max_cpu' &&
        settings.speedMode !== 'max_cpu'
      ) {
        db.saveSettings({ ...settings, speedMode: 'max_cpu' });
      }

      return fresh;
    };

    // Broadcast compression progress to renderer
    engine.onProgress((ev) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('compression:progress', ev);
      }
    });

    ipcMain.handle('app:getInfo', async (): Promise<AppInfo> => {
      return {
        version: app.getVersion(),
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        platform: process.platform,
        sqliteAvailable: await checkSqliteAvailable(),
        binaries: getBinaryPaths(),
        legacyCompletedPath: detectLegacyCompletedPath()
      };
    });

    ipcMain.handle('settings:get', async (): Promise<AppSettings> => {
      return db.getSettings();
    });

    ipcMain.handle(
      'settings:update',
      async (_event, partial: Partial<AppSettings>): Promise<AppSettings> => {
        const current = db.getSettings();
        const next: AppSettings = {
          ...current,
          ...partial,
          customOptions: {
            ...current.customOptions,
            ...(partial.customOptions ?? {})
          }
        };
        const saved = db.saveSettings(next);
        if (
          engine.isRunning() &&
          (partial.quietMode !== undefined || partial.postJobAction !== undefined)
        ) {
          engine.updateLiveControls({
            quietMode: partial.quietMode,
            postJobAction: partial.postJobAction
          });
        }
        return saved;
      }
    );

    ipcMain.handle(
      'hardware:profile',
      async (_event, forceRefresh?: boolean): Promise<HardwareProfile> => {
        return ensureHardware(Boolean(forceRefresh));
      }
    );

    ipcMain.handle('fs:listDrives', async (): Promise<DriveInfo[]> => {
      return listWindowsDrives();
    });

    ipcMain.handle('fs:pickFolders', async (): Promise<string[]> => {
      if (!mainWindow) return [];
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'multiSelections']
      });
      return res.canceled ? [] : res.filePaths;
    });

    ipcMain.handle('fs:pickFiles', async (): Promise<string[]> => {
      if (!mainWindow) return [];
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'Videos',
            extensions: ['mp4', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'mts', 'm2ts']
          },
          { name: 'All Files', extensions: ['*'] }
        ]
      });
      return res.canceled ? [] : res.filePaths;
    });

    ipcMain.handle('fs:pickLegacyFile', async (): Promise<string | null> => {
      if (!mainWindow) return null;
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'Text Logs', extensions: ['txt', 'log'] }]
      });
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
    });

    ipcMain.handle('dialog:pickBackupFolder', async (): Promise<string | null> => {
      if (!mainWindow) return null;
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'createDirectory']
      });
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
    });

    ipcMain.handle('scan:paths', async (_event, roots: string[]): Promise<ScanSummary> => {
      const hw = await ensureHardware(false);
      const settings = db.getSettings();
      return scanner.scan(roots, settings, hw, db, (ev) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('scan:progress', ev);
        }
      });
    });

    ipcMain.handle('scan:cancel', async (): Promise<void> => {
      scanner.cancel();
    });

    ipcMain.handle(
      'scan:reEstimate',
      async (_event, items: ScannedFileItem[]): Promise<ScanSummary> => {
        const hw = await ensureHardware(false);
        const settings = db.getSettings();
        return scanner.reEstimate(items, settings, hw, db);
      }
    );

    ipcMain.handle(
      'scan:includeFile',
      async (_event, items: ScannedFileItem[], fileId: string): Promise<ScanSummary> => {
        const hw = await ensureHardware(false);
        const settings = db.getSettings();
        return scanner.includeItem(items, fileId, settings, hw);
      }
    );

    ipcMain.handle('preview:generate', async (_event, filePath: string): Promise<PreviewResult> => {
      const hw = await ensureHardware(false);
      const settings = db.getSettings();
      return generateTenSecondPreview(filePath, settings, hw);
    });

    ipcMain.handle('shell:openPath', async (_event, targetPath: string): Promise<string> => {
      return shell.openPath(targetPath);
    });

    ipcMain.handle('shell:showInFolder', async (_event, targetPath: string): Promise<void> => {
      shell.showItemInFolder(targetPath);
    });

    ipcMain.handle('compression:start', async (_event, items: ScannedFileItem[]): Promise<void> => {
      const hw = await ensureHardware(false);
      const settings = db.getSettings();
      void engine.runBatch({ items, settings, hardware: hw, db });
    });

    ipcMain.handle('compression:stopAfterCurrent', async (): Promise<void> => {
      engine.stopAfterCurrent();
    });

    ipcMain.handle('compression:skipCurrent', async (): Promise<void> => {
      engine.skipCurrent();
    });

    ipcMain.handle('compression:stopImmediately', async (): Promise<void> => {
      await engine.stopImmediately();
    });

    ipcMain.handle('compression:cancelPostJobAction', async (): Promise<void> => {
      engine.cancelPostJobAction();
    });

    ipcMain.handle('compression:getState', async () => {
      return engine.getState();
    });

    ipcMain.handle(
      'history:query',
      async (_event, params?: HistoryQueryParams): Promise<HistoryResponse> => {
        return db.queryHistory(params);
      }
    );

    ipcMain.handle(
      'history:allowRetry',
      async (_event, normalizedPath: string): Promise<void> => {
        db.allowRetry(normalizedPath);
      }
    );

    ipcMain.handle('history:exportCsv', async () => {
      if (!mainWindow) return { canceled: true };
      const res = await dialog.showSaveDialog(mainWindow, {
        defaultPath: `safeshrink-history-${new Date().toISOString().slice(0, 10)}.csv`,
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      });
      if (res.canceled || !res.filePath) {
        return { canceled: true };
      }
      const { rowCount } = db.exportHistoryCsv(res.filePath);
      return { canceled: false, filePath: res.filePath, rowCount };
    });

    ipcMain.handle(
      'history:importLegacy',
      async (_event, customPath?: string): Promise<LegacyImportResult> => {
        const target = customPath ?? detectLegacyCompletedPath();
        if (!target || !fs.existsSync(target)) {
          throw new Error('Legacy completed.txt file not found');
        }
        return db.importLegacyCompleted(target);
      }
    );

    ipcMain.handle('backups:stats', async (): Promise<BackupStats> => {
      return getBackupStatsForRoots(db, db.getSettings().backupFolderPath);
    });

    ipcMain.handle('backups:open', async (_event, rootPath?: string): Promise<void> => {
      const custom = db.getSettings().backupFolderPath;
      const stats = getBackupStatsForRoots(db, custom);
      const target = rootPath ?? custom ?? stats.backupRoots[0];
      if (target && fs.existsSync(target)) {
        await shell.openPath(target);
      }
    });

    ipcMain.handle('backups:clear', async () => {
      return clearBackupsFromRoots(db, db.getSettings().backupFolderPath);
    });

    mainWindow = createMainWindow();

    // Pre-warm hardware profile in background if not cached or stale
    if (
      !cachedHw ||
      cachedHw.gpus.length === 0 ||
      cachedHw.availableEncoders.length === 0
    ) {
      void ensureHardware(false);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  });

  app.on('before-quit', () => {
    forceClosing = true;
    if (engine) {
      engine.cleanupOnQuitSync();
    }
    cleanupPreviewTempDir();
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
