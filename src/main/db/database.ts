import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS } from '../../shared/presets';
import type {
  AppSettings,
  CalibrationSample,
  FileRecordRow,
  FileStatus,
  HardwareProfile,
  HistoryQueryParams,
  HistoryResponse,
  HistoryTotals,
  LegacyImportResult
} from '../../shared/types';

export function normalizeMediaPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface NewFileRecord {
  runId: number | null;
  filePath: string;
  fileSizeBefore: number;
  mtimeMs: number;
  fileSizeAfter?: number | null;
  savedBytes?: number | null;
  savedPct?: number | null;
  status: FileStatus;
  codecBefore?: string | null;
  codecAfter?: string | null;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  encodeSec?: number | null;
  encoderUsed?: string | null;
  qualityProfile?: string | null;
  speedMode?: string | null;
  disposalMode?: string | null;
  notes?: string | null;
  backupPath?: string | null;
  sourceFps?: number | null;
  qualityValue?: number | null;
  quietMode?: boolean | null;
  sourceWidth?: number | null;
  sourceHeight?: number | null;
  audioBitrateBps?: number | null;
  postEncodeSec?: number | null;
  hwSignature?: string | null;
}

export class SafeShrinkDatabase {
  private db: DatabaseSync;
  private closed = false;
  private stmtIsHandled: ReturnType<DatabaseSync['prepare']> | null = null;
  public readonly dbPath: string;

  constructor(customDbPath?: string) {
    if (customDbPath) {
      this.dbPath = customDbPath;
    } else {
      this.dbPath = path.join(app.getPath('userData'), 'safeshrink.db');
    }

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        roots_json TEXT NOT NULL,
        quality_profile TEXT NOT NULL,
        speed_mode TEXT NOT NULL,
        disposal_mode TEXT NOT NULL,
        total_files INTEGER NOT NULL DEFAULT 0,
        replaced_count INTEGER NOT NULL DEFAULT 0,
        saved_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
        file_path TEXT NOT NULL,
        normalized_path TEXT NOT NULL,
        file_size_before INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        file_size_after INTEGER,
        saved_bytes INTEGER,
        saved_pct REAL,
        status TEXT NOT NULL,
        codec_before TEXT,
        codec_after TEXT,
        width INTEGER,
        height INTEGER,
        duration_sec REAL,
        encode_sec REAL,
        encoder_used TEXT,
        quality_profile TEXT,
        speed_mode TEXT,
        disposal_mode TEXT,
        notes TEXT,
        backup_path TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_file_records_norm_path ON file_records(normalized_path);
      CREATE INDEX IF NOT EXISTS idx_file_records_status ON file_records(status);
      CREATE INDEX IF NOT EXISTS idx_file_records_run_id ON file_records(run_id);
      CREATE INDEX IF NOT EXISTS idx_file_records_backup_path ON file_records(backup_path) WHERE backup_path IS NOT NULL;
    `);

    const migrations = [
      'ALTER TABLE file_records ADD COLUMN skip_cleared INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE file_records ADD COLUMN source_fps REAL',
      'ALTER TABLE file_records ADD COLUMN quality_value INTEGER',
      'ALTER TABLE file_records ADD COLUMN quiet_mode INTEGER',
      'ALTER TABLE file_records ADD COLUMN source_width INTEGER',
      'ALTER TABLE file_records ADD COLUMN source_height INTEGER',
      'ALTER TABLE file_records ADD COLUMN audio_bitrate_bps INTEGER',
      'ALTER TABLE file_records ADD COLUMN post_encode_sec REAL',
      'ALTER TABLE file_records ADD COLUMN hw_signature TEXT'
    ];

    for (const sql of migrations) {
      try {
        this.db.exec(sql);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes('duplicate column')) {
          throw err;
        }
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_file_records_calib
        ON file_records(encoder_used, speed_mode, status, id DESC);
    `);

    this.stmtIsHandled = this.db.prepare(
      `SELECT status, file_size_before, file_size_after, mtime_ms, notes, quality_profile, speed_mode, skip_cleared
       FROM file_records
       WHERE normalized_path = ?
       ORDER BY id DESC
       LIMIT 1`
    );
  }

  isClosed(): boolean {
    return this.closed;
  }

  recoverOrphanedRuns(): number {
    if (this.closed) return 0;
    const res = this.db
      .prepare(
        `UPDATE runs SET status = 'stopped', finished_at = ? WHERE status = 'running'`
      )
      .run(new Date().toISOString());
    return Number(res.changes ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
    } catch {
      // non-fatal on exit
    }
    this.db.close();
  }

  getSettings(): AppSettings {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get('app_settings') as { value: string } | undefined;

    if (!row) {
      return { ...DEFAULT_SETTINGS, customOptions: { ...DEFAULT_SETTINGS.customOptions } };
    }

    try {
      const parsed = JSON.parse(row.value) as Partial<AppSettings>;
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        customOptions: {
          ...DEFAULT_SETTINGS.customOptions,
          ...(parsed.customOptions ?? {})
        }
      };
    } catch {
      return { ...DEFAULT_SETTINGS, customOptions: { ...DEFAULT_SETTINGS.customOptions } };
    }
  }

  saveSettings(settings: AppSettings): AppSettings {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run('app_settings', JSON.stringify(settings));
    return settings;
  }

  getCachedHardwareProfile(): HardwareProfile | null {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get('hardware_profile') as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as HardwareProfile;
    } catch {
      return null;
    }
  }

  saveCachedHardwareProfile(profile: HardwareProfile): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run('hardware_profile', JSON.stringify(profile));
  }

  createRun(params: {
    roots: string[];
    qualityProfile: string;
    speedMode: string;
    disposalMode: string;
    totalFiles: number;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO runs (started_at, roots_json, quality_profile, speed_mode, disposal_mode, total_files, status)
         VALUES (?, ?, ?, ?, ?, ?, 'running')`
      )
      .run(
        new Date().toISOString(),
        JSON.stringify(params.roots),
        params.qualityProfile,
        params.speedMode,
        params.disposalMode,
        params.totalFiles
      );
    return Number(res.lastInsertRowid);
  }

  finishRun(
    runId: number,
    stats: { replacedCount: number; savedBytes: number; status: 'completed' | 'stopped' | 'error' }
  ): void {
    if (this.closed) return;
    this.db
      .prepare(
        `UPDATE runs
         SET finished_at = ?, replaced_count = ?, saved_bytes = ?, status = ?
         WHERE id = ?`
      )
      .run(
        new Date().toISOString(),
        stats.replacedCount,
        stats.savedBytes,
        stats.status,
        runId
      );
  }

  insertFileRecord(record: NewFileRecord): number {
    if (this.closed) return -1;
    const normalizedPath = normalizeMediaPath(record.filePath);
    const res = this.db
      .prepare(
        `INSERT INTO file_records (
          run_id, file_path, normalized_path, file_size_before, mtime_ms,
          file_size_after, saved_bytes, saved_pct, status,
          codec_before, codec_after, width, height, duration_sec, encode_sec,
          encoder_used, quality_profile, speed_mode, disposal_mode, notes, backup_path,
          source_fps, quality_value, quiet_mode, source_width, source_height,
          audio_bitrate_bps, post_encode_sec, hw_signature, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.runId,
        record.filePath,
        normalizedPath,
        record.fileSizeBefore,
        Math.round(record.mtimeMs),
        record.fileSizeAfter ?? null,
        record.savedBytes ?? null,
        record.savedPct ?? null,
        record.status,
        record.codecBefore ?? null,
        record.codecAfter ?? null,
        record.width ?? null,
        record.height ?? null,
        record.durationSec ?? null,
        record.encodeSec ?? null,
        record.encoderUsed ?? null,
        record.qualityProfile ?? null,
        record.speedMode ?? null,
        record.disposalMode ?? null,
        record.notes ?? null,
        record.backupPath ?? null,
        record.sourceFps ?? null,
        record.qualityValue ?? null,
        record.quietMode === null || record.quietMode === undefined
          ? null
          : record.quietMode
            ? 1
            : 0,
        record.sourceWidth ?? null,
        record.sourceHeight ?? null,
        record.audioBitrateBps ?? null,
        record.postEncodeSec ?? null,
        record.hwSignature ?? null,
        new Date().toISOString()
      );
    return Number(res.lastInsertRowid);
  }

  updateFileRecordBackupFailure(recordId: number, note: string): void {
    if (this.closed || recordId <= 0) return;
    this.db
      .prepare(
        `UPDATE file_records
         SET backup_path = NULL,
             notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || ' | ' || ? END
         WHERE id = ?`
      )
      .run(note, note, recordId);
  }

  getTrackedBackupPaths(): string[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT backup_path
         FROM file_records
         WHERE backup_path IS NOT NULL AND backup_path != ''`
      )
      .all() as Array<{ backup_path: string }>;
    return rows.map((r) => r.backup_path);
  }

  getCalibrationSamples(
    encoderUsed: string,
    speedMode: string,
    hwSignature: string | null,
    limit = 40
  ): CalibrationSample[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT
           file_size_before, file_size_after, width, height,
           source_width, source_height, duration_sec, encode_sec, post_encode_sec,
           source_fps, codec_before, codec_after, encoder_used, quality_profile,
           quality_value, speed_mode, quiet_mode, audio_bitrate_bps
         FROM file_records
         WHERE encoder_used = ?
           AND speed_mode = ?
           AND status IN ('REPLACED', 'KEPT_ORIGINAL')
           AND file_size_before > 0
           AND file_size_after IS NOT NULL AND file_size_after > 0
           AND duration_sec IS NOT NULL AND duration_sec >= 2
           AND encode_sec IS NOT NULL AND encode_sec >= 0.4
           AND width IS NOT NULL AND width > 0
           AND height IS NOT NULL AND height > 0
           AND (? IS NULL OR hw_signature IS NULL OR hw_signature = ?)
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(encoderUsed, speedMode, hwSignature, hwSignature, limit) as Array<{
      file_size_before: number;
      file_size_after: number;
      width: number;
      height: number;
      source_width: number | null;
      source_height: number | null;
      duration_sec: number;
      encode_sec: number;
      post_encode_sec: number | null;
      source_fps: number | null;
      codec_before: string | null;
      codec_after: string | null;
      encoder_used: string;
      quality_profile: string | null;
      quality_value: number | null;
      speed_mode: string;
      quiet_mode: number | null;
      audio_bitrate_bps: number | null;
    }>;

    return rows.map((r) => ({
      fileSizeBefore: r.file_size_before,
      fileSizeAfter: r.file_size_after,
      width: r.width,
      height: r.height,
      sourceWidth: r.source_width ?? r.width,
      sourceHeight: r.source_height ?? r.height,
      durationSec: r.duration_sec,
      encodeSec: r.encode_sec,
      postEncodeSec: r.post_encode_sec,
      sourceFps: r.source_fps && r.source_fps > 0 ? r.source_fps : 30,
      codecBefore: (r.codec_before ?? 'h264').toLowerCase(),
      codecAfter: r.codec_after,
      encoderUsed: r.encoder_used,
      qualityProfile: r.quality_profile ?? 'balanced',
      qualityValue: r.quality_value,
      speedMode: r.speed_mode,
      quietMode: r.quiet_mode === 1,
      audioBitrateBps: r.audio_bitrate_bps
    }));
  }

  allowRetry(normalizedPath: string): void {
    this.db
      .prepare('UPDATE file_records SET skip_cleared = 1 WHERE normalized_path = ?')
      .run(normalizedPath);
  }

  isAlreadyHandled(
    filePath: string,
    sizeBytes: number,
    mtimeMs: number,
    activeQualityProfile?: string,
    activeSpeedMode?: string
  ): boolean {
    const norm = normalizeMediaPath(filePath);
    const row = (
      this.stmtIsHandled ??
      this.db.prepare(
        `SELECT status, file_size_before, file_size_after, mtime_ms, notes, quality_profile, speed_mode, skip_cleared
         FROM file_records
         WHERE normalized_path = ?
         ORDER BY id DESC
         LIMIT 1`
      )
    ).get(norm) as
      | {
          status: FileStatus;
          file_size_before: number;
          file_size_after: number | null;
          mtime_ms: number;
          notes: string | null;
          quality_profile: string | null;
          speed_mode: string | null;
          skip_cleared: number;
        }
      | undefined;

    if (!row || row.skip_cleared === 1) return false;
    if (row.status !== 'REPLACED' && row.status !== 'KEPT_ORIGINAL' && row.status !== 'SKIP_CODEC') {
      return false;
    }

    if (row.status === 'KEPT_ORIGINAL') {
      if (
        activeQualityProfile &&
        activeSpeedMode &&
        (row.quality_profile !== activeQualityProfile || row.speed_mode !== activeSpeedMode)
      ) {
        return false;
      }
      return row.file_size_before === sizeBytes && Math.abs(row.mtime_ms - mtimeMs) <= 2000;
    }

    if (row.notes === 'Imported from legacy completed.txt') {
      return true;
    }

    if (row.file_size_after !== null && row.file_size_after === sizeBytes) {
      return true;
    }

    if (row.file_size_before === sizeBytes && Math.abs(row.mtime_ms - mtimeMs) <= 2000) {
      return true;
    }

    return false;
  }

  queryHistory(params: HistoryQueryParams = {}): HistoryResponse {
    const whereClauses: string[] = [];
    const args: Array<string | number> = [];

    if (params.search && params.search.trim().length > 0) {
      const q = `%${params.search.trim().toLowerCase()}%`;
      whereClauses.push('(lower(file_path) LIKE ? OR lower(coalesce(notes, \'\')) LIKE ?)');
      args.push(q, q);
    }

    if (params.statusFilter && params.statusFilter !== 'all') {
      if (params.statusFilter === 'replaced') {
        whereClauses.push("status = 'REPLACED'");
      } else if (params.statusFilter === 'kept_original') {
        whereClauses.push("status = 'KEPT_ORIGINAL'");
      } else if (params.statusFilter === 'skipped') {
        whereClauses.push(
          "status IN ('SKIP_CODEC', 'SKIP_CONFLICT', 'SKIP_CORRUPT', 'SKIP_CLOUD', 'SKIP_SMALL', 'SKIP_PROCESSED')"
        );
      } else if (params.statusFilter === 'failed') {
        whereClauses.push(
          "status IN ('FAILED_ENCODE', 'FAILED_VERIFY', 'FAILED_REPLACE', 'CANCELLED')"
        );
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    let orderBySql = 'ORDER BY id DESC';
    if (params.sortBy === 'biggest_savings') {
      orderBySql = 'ORDER BY coalesce(saved_bytes, 0) DESC, id DESC';
    } else if (params.sortBy === 'largest_original') {
      orderBySql = 'ORDER BY file_size_before DESC, id DESC';
    }

    const limit = Math.min(500, Math.max(1, params.limit ?? 200));
    const offset = Math.max(0, params.offset ?? 0);

    const countRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM file_records ${whereSql}`)
      .get(...args) as { cnt: number };

    const rows = this.db
      .prepare(`SELECT * FROM file_records ${whereSql} ${orderBySql} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as FileRecordRow[];

    const totals = this.getHistoryTotals();

    return {
      rows,
      totalCount: countRow.cnt,
      totals
    };
  }

  getHistoryTotals(): HistoryTotals {
    const agg = this.db
      .prepare(
        `SELECT
          COUNT(*) as totalProcessed,
          SUM(CASE WHEN status = 'REPLACED' THEN 1 ELSE 0 END) as totalReplaced,
          SUM(CASE WHEN status = 'REPLACED' AND saved_bytes IS NULL THEN 1 ELSE 0 END) as legacyImportedCount,
          COALESCE(SUM(CASE WHEN status = 'REPLACED' THEN COALESCE(saved_bytes, 0) ELSE 0 END), 0) as totalSavedBytes,
          COALESCE(AVG(CASE WHEN status = 'REPLACED' AND saved_pct IS NOT NULL THEN saved_pct ELSE NULL END), 0) as avgSavingsPct,
          SUM(CASE WHEN backup_path IS NOT NULL AND backup_path != '' THEN 1 ELSE 0 END) as backupCount
         FROM file_records`
      )
      .get() as {
      totalProcessed: number;
      totalReplaced: number;
      legacyImportedCount: number;
      totalSavedBytes: number;
      avgSavingsPct: number;
      backupCount: number;
    };

    return {
      totalProcessed: agg.totalProcessed ?? 0,
      totalReplaced: agg.totalReplaced ?? 0,
      legacyImportedCount: agg.legacyImportedCount ?? 0,
      totalSavedBytes: agg.totalSavedBytes ?? 0,
      avgSavingsPct: Number((agg.avgSavingsPct ?? 0).toFixed(1)),
      backupCount: agg.backupCount ?? 0
    };
  }

  importLegacyCompleted(filePath: string): LegacyImportResult {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

    const uniqueByNorm = new Map<string, string>();
    for (const line of lines) {
      const norm = normalizeMediaPath(line);
      if (!uniqueByNorm.has(norm)) {
        uniqueByNorm.set(norm, line);
      }
    }

    const existingRows = this.db
      .prepare(
        `SELECT DISTINCT normalized_path FROM file_records
         WHERE status IN ('REPLACED', 'KEPT_ORIGINAL', 'SKIP_CODEC')`
      )
      .all() as Array<{ normalized_path: string }>;
    const existingSet = new Set(existingRows.map((r) => r.normalized_path));

    let imported = 0;
    let skippedExisting = 0;
    const now = new Date().toISOString();

    const insertStmt = this.db.prepare(
      `INSERT INTO file_records (
        run_id, file_path, normalized_path, file_size_before, mtime_ms,
        status, notes, created_at
      ) VALUES (NULL, ?, ?, 0, 0, 'REPLACED', 'Imported from legacy completed.txt', ?)`
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [norm, originalLine] of uniqueByNorm.entries()) {
        if (existingSet.has(norm)) {
          skippedExisting += 1;
          continue;
        }
        insertStmt.run(originalLine, norm, now);
        existingSet.add(norm);
        imported += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      imported,
      skippedExisting,
      total: uniqueByNorm.size,
      filePath
    };
  }

  exportHistoryCsv(outputPath: string): { rowCount: number } {
    const rows = this.db
      .prepare('SELECT * FROM file_records ORDER BY id DESC')
      .all() as unknown as FileRecordRow[];

    const headers = [
      'id',
      'created_at',
      'status',
      'file_path',
      'file_size_before',
      'file_size_after',
      'saved_bytes',
      'saved_pct',
      'codec_before',
      'codec_after',
      'width',
      'height',
      'duration_sec',
      'encode_sec',
      'encoder_used',
      'quality_profile',
      'speed_mode',
      'disposal_mode',
      'backup_path',
      'notes'
    ];

    const escapeCsv = (val: unknown): string => {
      if (val === null || val === undefined) return '';
      let str = String(val);
      if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
      }
      if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.id,
          r.created_at,
          r.status,
          r.file_path,
          r.file_size_before,
          r.file_size_after,
          r.saved_bytes,
          r.saved_pct,
          r.codec_before,
          r.codec_after,
          r.width,
          r.height,
          r.duration_sec,
          r.encode_sec,
          r.encoder_used,
          r.quality_profile,
          r.speed_mode,
          r.disposal_mode,
          r.backup_path,
          r.notes
        ]
          .map(escapeCsv)
          .join(',')
      );
    }

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `\uFEFF${lines.join('\r\n')}`, 'utf8');
    return { rowCount: rows.length };
  }
}
