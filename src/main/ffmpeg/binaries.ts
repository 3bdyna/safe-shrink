import { app } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BinaryPaths } from '../../shared/types';

function resolveFromPath(exeName: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [exeName], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && fs.existsSync(line));
    return first ?? null;
  } catch {
    return null;
  }
}

function resolveBinary(baseName: 'ffmpeg' | 'ffprobe'): {
  resolvedPath: string;
  exists: boolean;
  source: 'packaged' | 'resources' | 'path';
} {
  const exeName = process.platform === 'win32' ? `${baseName}.exe` : baseName;

  if (app.isPackaged && process.resourcesPath) {
    const packagedPath = path.join(process.resourcesPath, 'bin', exeName);
    if (fs.existsSync(packagedPath)) {
      return { resolvedPath: packagedPath, exists: true, source: 'packaged' };
    }
  }

  const candidateDirs: string[] = [];
  try {
    candidateDirs.push(path.join(app.getAppPath(), 'resources', 'bin'));
  } catch {
    // app may not be initialized in standalone test harnesses
  }
  candidateDirs.push(path.resolve(__dirname, '../../resources/bin'));
  candidateDirs.push(path.resolve(process.cwd(), 'resources', 'bin'));

  for (const dir of candidateDirs) {
    const devPath = path.join(dir, exeName);
    if (fs.existsSync(devPath)) {
      return { resolvedPath: devPath, exists: true, source: 'resources' };
    }
  }

  const pathResolved = resolveFromPath(exeName);
  if (pathResolved) {
    return { resolvedPath: pathResolved, exists: true, source: 'path' };
  }

  const fallback =
    app.isPackaged && process.resourcesPath
      ? path.join(process.resourcesPath, 'bin', exeName)
      : path.resolve(process.cwd(), 'resources', 'bin', exeName);

  return {
    resolvedPath: fallback,
    exists: false,
    source: app.isPackaged ? 'packaged' : 'resources'
  };
}

let cachedBinaries: BinaryPaths | null = null;

export function getBinaryPaths(forceRefresh = false): BinaryPaths {
  if (cachedBinaries && !forceRefresh) {
    return cachedBinaries;
  }

  const ffmpegRes = resolveBinary('ffmpeg');
  const ffprobeRes = resolveBinary('ffprobe');

  cachedBinaries = {
    ffmpeg: ffmpegRes.resolvedPath,
    ffprobe: ffprobeRes.resolvedPath,
    ffmpegExists: ffmpegRes.exists,
    ffprobeExists: ffprobeRes.exists,
    source: ffmpegRes.exists ? ffmpegRes.source : ffprobeRes.source
  };

  return cachedBinaries;
}
