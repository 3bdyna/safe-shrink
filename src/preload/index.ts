import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  CompressionProgressEvent,
  HistoryQueryParams,
  SafeShrinkApi,
  ScanProgressEvent,
  ScannedFileItem
} from '../shared/types';

const safeShrinkApi: SafeShrinkApi = {
  getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (partial) => ipcRenderer.invoke('settings:update', partial),
  getHardwareProfile: (forceRefresh) => ipcRenderer.invoke('hardware:profile', forceRefresh),
  listDrives: () => ipcRenderer.invoke('fs:listDrives'),
  pickFolders: () => ipcRenderer.invoke('fs:pickFolders'),
  pickFiles: () => ipcRenderer.invoke('fs:pickFiles'),
  pickLegacyFile: () => ipcRenderer.invoke('fs:pickLegacyFile'),
  pickBackupFolder: () => ipcRenderer.invoke('dialog:pickBackupFolder'),
  scanPaths: (roots: string[]) => ipcRenderer.invoke('scan:paths', roots),
  cancelScan: () => ipcRenderer.invoke('scan:cancel'),
  reEstimateScan: (items: ScannedFileItem[]) => ipcRenderer.invoke('scan:reEstimate', items),
  includeFileInScan: (items: ScannedFileItem[], fileId: string) =>
    ipcRenderer.invoke('scan:includeFile', items, fileId),
  generatePreview: (filePath: string) => ipcRenderer.invoke('preview:generate', filePath),
  openPath: (targetPath: string) => ipcRenderer.invoke('shell:openPath', targetPath),
  showInFolder: (targetPath: string) => ipcRenderer.invoke('shell:showInFolder', targetPath),
  startCompression: (items: ScannedFileItem[]) => ipcRenderer.invoke('compression:start', items),
  stopAfterCurrent: () => ipcRenderer.invoke('compression:stopAfterCurrent'),
  skipCurrent: () => ipcRenderer.invoke('compression:skipCurrent'),
  stopImmediately: () => ipcRenderer.invoke('compression:stopImmediately'),
  cancelPostJobAction: () => ipcRenderer.invoke('compression:cancelPostJobAction'),
  getCompressionState: () => ipcRenderer.invoke('compression:getState'),
  getHistory: (params?: HistoryQueryParams) => ipcRenderer.invoke('history:query', params),
  allowRetry: (normalizedPath: string) => ipcRenderer.invoke('history:allowRetry', normalizedPath),
  exportHistoryCsv: () => ipcRenderer.invoke('history:exportCsv'),
  importLegacyCompleted: (filePath?: string) => ipcRenderer.invoke('history:importLegacy', filePath),
  getBackupStats: () => ipcRenderer.invoke('backups:stats'),
  openBackupFolder: (rootPath?: string) => ipcRenderer.invoke('backups:open', rootPath),
  clearBackups: () => ipcRenderer.invoke('backups:clear'),
  onScanProgress: (cb: (event: ScanProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: ScanProgressEvent) => cb(data);
    ipcRenderer.on('scan:progress', listener);
    return () => {
      ipcRenderer.removeListener('scan:progress', listener);
    };
  },
  onCompressionProgress: (cb: (event: CompressionProgressEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: CompressionProgressEvent) =>
      cb(data);
    ipcRenderer.on('compression:progress', listener);
    return () => {
      ipcRenderer.removeListener('compression:progress', listener);
    };
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file)
};

contextBridge.exposeInMainWorld('safeShrink', safeShrinkApi);
