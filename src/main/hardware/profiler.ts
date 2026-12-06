import { app } from 'electron';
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
let inFlightProfilePromise: Promise<HardwareProfile> | null = null;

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

async function getElectronGpuNames(): Promise<string[]> {
  try {
    if (!app || typeof app.getGPUInfo !== 'function') return [];
    const info = (await app.getGPUInfo('basic')) as {
      gpuDevice?: Array<{ vendorId?: number; deviceString?: string; description?: string }>;
    };
    const names: string[] = [];
    for (const dev of info?.gpuDevice ?? []) {
      const label = (dev.description || dev.deviceString || '').trim();
      if (label) {
        names.push(label);
      } else if (dev.vendorId === 0x10de) {
        names.push('NVIDIA GPU');
      } else if (dev.vendorId === 0x1002) {
        names.push('AMD Radeon GPU');
      } else if (dev.vendorId === 0x8086) {
        names.push('Intel GPU');
      }
    }
    return Array.from(new Set(names));
  } catch {
    return [];
  }
}

async function listCompiledEncoders(ffmpegPath: string): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync(
      ffmpegPath,
      ['-hide_banner', '-encoders'],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const set = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^\s*[VASF.BDX]{6}\s+([a-z0-9_]+)\s/i);
      if (m?.[1]) {
        set.add(m[1].toLowerCase());
      }
    }
    return set.size > 0 ? set : null;
  } catch {
    return null;
  }
}

function estimateGpuRelativeSpeed(
  gpus: string[],
  availableSet: Set<EncoderId>,
  logicalCores: number,
  physicalCores: number
): number {
  const joined = gpus.join(' ').toLowerCase();
  if (availableSet.has('hevc_nvenc')) {
    if (/rtx\s*(50|40)(70|80|90)|l40|h100|ada/.test(joined)) return 9.0;
    if (/rtx\s*(40|50)/.test(joined)) return 7.2;
    if (/rtx\s*30(70|80|90)/.test(joined)) return 6.5;
    if (/rtx\s*30/.test(joined)) return 5.5;
    if (/rtx\s*20|gtx\s*16/.test(joined)) return 4.6;
    if (/gtx\s*10|mx\d/.test(joined)) return 3.3;
    return 5.5;
  }
  if (availableSet.has('hevc_qsv')) {
    if (/arc\s*[ab]\d|core\s*ultra/.test(joined)) return 4.8;
    if (/iris\s*xe/.test(joined)) return 3.2;
    return 2.6;
  }
  if (availableSet.has('hevc_amf')) {
    if (/rx\s*(90|79|78|77)\d\d/.test(joined)) return 5.4;
    if (/rx\s*(76|69|68|67)\d\d/.test(joined)) return 4.2;
    return 3.2;
  }
  const effCores = physicalCores + 0.3 * Math.max(0, logicalCores - physicalCores);
  return Math.max(0.35, Math.round(0.42 * Math.pow(effCores / 8, 0.72) * 100) / 100);
}

function inferGpuVendor(gpus: string[], available: Set<EncoderId>): GpuVendor {
  if (available.has('hevc_nvenc') || available.has('h264_nvenc') || available.has('av1_nvenc')) {
    return 'nvidia';
  }
  if (available.has('hevc_qsv') || available.has('h264_qsv') || available.has('av1_qsv')) {
    return 'intel';
  }
  if (available.has('hevc_amf') || available.has('h264_amf') || available.has('av1_amf')) {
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
  compiledEncoders: Set<string> | null,
  detectedVendors: Set<'nvidia' | 'intel' | 'amd'>,
  concurrency = 4
): Promise<EncoderTestResult[]> {
  const results: EncoderTestResult[] = new Array(defs.length);
  const indicesToProbe: number[] = [];

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    if (compiledEncoders && !compiledEncoders.has(def.id)) {
      results[i] = {
        id: def.id,
        label: def.label,
        vendor: def.vendor,
        codec: def.codec,
        available: false,
        latencyMs: 0,
        error: 'Not compiled in bundled FFmpeg'
      };
      continue;
    }
    if (def.vendor !== 'cpu' && detectedVendors.size > 0 && !detectedVendors.has(def.vendor)) {
      results[i] = {
        id: def.id,
        label: def.label,
        vendor: def.vendor,
        codec: def.codec,
        available: false,
        latencyMs: 0,
        error: `No ${def.vendor.toUpperCase()} GPU detected`
      };
      continue;
    }
    indicesToProbe.push(i);
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const pos = cursor++;
      if (pos >= indicesToProbe.length) break;
      const idx = indicesToProbe[pos];
      results[idx] = await testEncoder(ffmpegPath, defs[idx]);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, indicesToProbe.length)) }, () => worker())
  );
  return results;
}

export async function profileHardware(forceRefresh = false): Promise<HardwareProfile> {
  if (cachedProfile && !forceRefresh) {
    return cachedProfile;
  }
  if (inFlightProfilePromise && !forceRefresh) {
    return inFlightProfilePromise;
  }

  const run = async (): Promise<HardwareProfile> => {
    const cpus = os.cpus();
    const fallbackCpu = cpus[0]?.model?.trim() || 'Unknown CPU';
    const fallbackLogical = Math.max(1, cpus.length);
    const fallbackRam = os.totalmem();

    const binaries = getBinaryPaths();
    const [electronGpus, compiledEncoders] = await Promise.all([
      getElectronGpuNames(),
      binaries.ffmpegExists ? listCompiledEncoders(binaries.ffmpeg) : Promise.resolve(null)
    ]);

    // Only invoke slower PowerShell CIM if Electron GPU query returned nothing
    const cim: CimSystemInfo =
      electronGpus.length > 0
        ? { gpus: electronGpus }
        : await queryWindowsHardwareInfo();

    const gpus = cim.gpus && cim.gpus.length > 0 ? cim.gpus : electronGpus;
    const joinedGpus = gpus.join(' ').toLowerCase();
    const detectedVendors = new Set<'nvidia' | 'intel' | 'amd'>();
    if (/nvidia|geforce|rtx|gtx|quadro/.test(joinedGpus)) detectedVendors.add('nvidia');
    if (/intel|arc|uhd|iris/.test(joinedGpus)) detectedVendors.add('intel');
    if (/amd|radeon/.test(joinedGpus)) detectedVendors.add('amd');

    const encoderResults = binaries.ffmpegExists
      ? await runEncoderTestsBounded(
          binaries.ffmpeg,
          ENCODER_DEFINITIONS,
          compiledEncoders,
          detectedVendors,
          4
        )
      : ENCODER_DEFINITIONS.map((def) => ({
          id: def.id,
          label: def.label,
          vendor: def.vendor,
          codec: def.codec,
          available: false,
          latencyMs: 0,
          error: 'ffmpeg binary not found'
        }));

    const availableEncoders = encoderResults.filter((r) => r.available).map((r) => r.id);
    const availableSet = new Set(availableEncoders);
    const gpuVendor = inferGpuVendor(gpus, availableSet);
    const logicalCores = cim.logicalCores ?? fallbackLogical;
    const physicalCores = cim.physicalCores ?? Math.max(1, Math.floor(logicalCores / 2));

    const hasGpuHevc =
      availableSet.has('hevc_nvenc') || availableSet.has('hevc_qsv') || availableSet.has('hevc_amf');

    const recommendedSpeedMode = hasGpuHevc ? 'balanced_gpu' : 'max_cpu';
    const estimatedRelativeSpeed = estimateGpuRelativeSpeed(
      gpus,
      availableSet,
      logicalCores,
      physicalCores
    );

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
  };

  inFlightProfilePromise = run().finally(() => {
    inFlightProfilePromise = null;
  });

  return inFlightProfilePromise;
}

export function setCachedHardwareProfile(profile: HardwareProfile): void {
  cachedProfile = profile;
}
