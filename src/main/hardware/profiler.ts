import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { ENCODER_DEFINITIONS } from '../../shared/presets';
import type {
  EncoderId,
  EncoderTestResult,
  GpuVendor,
  HardwareProfile
} from '../../shared/types';
import { getBinaryPaths } from '../ffmpeg/binaries';

const execFileAsync = promisify(execFile);

let cachedProfile: HardwareProfile | null = null;

interface CimSystemInfo {
  cpuModel?: string;
  physicalCores?: number;
  logicalCores?: number;
  totalRamBytes?: number;
  gpus?: string[];
}

async function queryWindowsHardwareInfo(): Promise<CimSystemInfo> {
  if (process.platform !== 'win32') {
    return {};
  }

  const script = `
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name, NumberOfCores, NumberOfLogicalProcessors
$cs = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1 TotalPhysicalMemory
$gpus = @(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name | Where-Object { $_ })
[PSCustomObject]@{
  cpuModel = if ($cpu.Name) { $cpu.Name.Trim() } else { $null }
  physicalCores = [int]($cpu.NumberOfCores)
  logicalCores = [int]($cpu.NumberOfLogicalProcessors)
  totalRamBytes = [double]($cs.TotalPhysicalMemory)
  gpus = $gpus
} | ConvertTo-Json -Compress
`.trim();

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 12000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout.trim()) as {
      cpuModel?: string | null;
      physicalCores?: number;
      logicalCores?: number;
      totalRamBytes?: number;
      gpus?: string[] | string;
    };
    const gpuList = Array.isArray(parsed.gpus)
      ? parsed.gpus
      : typeof parsed.gpus === 'string' && parsed.gpus.length > 0
        ? [parsed.gpus]
        : [];
    return {
      cpuModel: parsed.cpuModel ?? undefined,
      physicalCores:
        parsed.physicalCores && parsed.physicalCores > 0 ? parsed.physicalCores : undefined,
      logicalCores:
        parsed.logicalCores && parsed.logicalCores > 0 ? parsed.logicalCores : undefined,
      totalRamBytes:
        parsed.totalRamBytes && parsed.totalRamBytes > 0 ? parsed.totalRamBytes : undefined,
      gpus: gpuList.map((g) => g.trim()).filter(Boolean)
    };
  } catch {
    return {};
  }
}

async function testEncoder(
  ffmpegPath: string,
  def: (typeof ENCODER_DEFINITIONS)[number]
): Promise<EncoderTestResult> {
  const start = Date.now();
  try {
    await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:d=0.1',
        '-pix_fmt',
        'yuv420p',
        '-frames:v',
        '2',
        '-c:v',
        def.id,
        '-f',
        'null',
        '-'
      ],
      { timeout: 10000, windowsHide: true, maxBuffer: 512 * 1024 }
    );
    return {
      id: def.id,
      label: def.label,
      vendor: def.vendor,
      codec: def.codec,
      available: true,
      latencyMs: Date.now() - start
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      id: def.id,
      label: def.label,
      vendor: def.vendor,
      codec: def.codec,
      available: false,
      latencyMs: Date.now() - start,
      error: msg.split(/\r?\n/)[0]?.slice(0, 160)
    };
  }
}

function inferGpuVendor(gpus: string[], available: Set<EncoderId>): GpuVendor {
  if (available.has('hevc_nvenc') || available.has('h264_nvenc') || available.has('av1_nvenc')) {
    return 'nvidia';
  }
  if (available.has('hevc_qsv')) {
    return 'intel';
  }
  if (available.has('hevc_amf')) {
    return 'amd';
  }
  const joined = gpus.join(' ').toLowerCase();
  if (joined.includes('nvidia') || joined.includes('geforce') || joined.includes('rtx')) {
    return 'nvidia';
  }
  if (joined.includes('amd') || joined.includes('radeon')) {
    return 'amd';
  }
  if (joined.includes('intel') || joined.includes('arc') || joined.includes('uhd')) {
    return 'intel';
  }
  return 'none';
}

async function runEncoderTestsBounded(
  ffmpegPath: string,
  defs: typeof ENCODER_DEFINITIONS,
  concurrency = 2
): Promise<EncoderTestResult[]> {
  const results: EncoderTestResult[] = new Array(defs.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= defs.length) break;
      results[idx] = await testEncoder(ffmpegPath, defs[idx]);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, defs.length) }, () => worker())
  );
  return results;
}

export async function profileHardware(forceRefresh = false): Promise<HardwareProfile> {
  if (cachedProfile && !forceRefresh) {
    return cachedProfile;
  }

  const cpus = os.cpus();
  const fallbackCpu = cpus[0]?.model?.trim() || 'Unknown CPU';
  const fallbackLogical = Math.max(1, cpus.length);
  const fallbackRam = os.totalmem();

  const binaries = getBinaryPaths();
  const [cim, encoderResults] = await Promise.all([
    queryWindowsHardwareInfo(),
    binaries.ffmpegExists
      ? runEncoderTestsBounded(binaries.ffmpeg, ENCODER_DEFINITIONS, 2)
      : Promise.resolve(
          ENCODER_DEFINITIONS.map((def) => ({
            id: def.id,
            label: def.label,
            vendor: def.vendor,
            codec: def.codec,
            available: false,
            latencyMs: 0,
            error: 'ffmpeg binary not found'
          }))
        )
  ]);

  const availableEncoders = encoderResults.filter((r) => r.available).map((r) => r.id);
  const availableSet = new Set(availableEncoders);
  const gpus = cim.gpus ?? [];
  const gpuVendor = inferGpuVendor(gpus, availableSet);
  const logicalCores = cim.logicalCores ?? fallbackLogical;
  const physicalCores = cim.physicalCores ?? Math.max(1, Math.floor(logicalCores / 2));

  const hasGpuHevc =
    availableSet.has('hevc_nvenc') || availableSet.has('hevc_qsv') || availableSet.has('hevc_amf');

  const recommendedSpeedMode = hasGpuHevc ? 'balanced_gpu' : 'max_cpu';

  let estimatedRelativeSpeed = Math.max(0.45, logicalCores / 12);
  if (availableSet.has('hevc_nvenc')) {
    estimatedRelativeSpeed = 5.5;
  } else if (availableSet.has('hevc_qsv') || availableSet.has('hevc_amf')) {
    estimatedRelativeSpeed = 3.8;
  }

  cachedProfile = {
    cpuModel: cim.cpuModel ?? fallbackCpu,
    physicalCores,
    logicalCores,
    totalRamBytes: cim.totalRamBytes ?? fallbackRam,
    gpus,
    gpuVendor,
    availableEncoders,
    encoderResults,
    recommendedSpeedMode,
    estimatedRelativeSpeed,
    cachedAt: new Date().toISOString()
  };

  return cachedProfile;
}

export function setCachedHardwareProfile(profile: HardwareProfile): void {
  cachedProfile = profile;
}
