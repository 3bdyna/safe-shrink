# SafeShrink

Zero-data-loss Windows desktop video compressor with GPU acceleration, live savings estimates, SQLite history, and native English/Arabic UI.

> **ملخص سريع بالعربية:** تطبيق ويندوز لضغط الفيديوهات بدون فقدان للبيانات، يسرّع الضغط بكرت الشاشة (NVIDIA / Intel / AMD)، يتحقق تلقائياً من سلامة الفيديو قبل استبدال الأصل، ويحفظ النسخ الأصلية في سلة المحذوفات أو مجلد نسخ احتياطي مخصص مع واجهة عربية كاملة (RTL) وإنجليزية (LTR).

![SafeShrink Compress Workspace](docs/screenshots/compress-en-dark.png)

## Why SafeShrink (Zero-Data-Loss Design)

Most batch compressors overwrite or delete originals too early. SafeShrink is built around strict safety invariants:

- **Staging-swap replacement + rollback:** Every video encodes to a temporary `.safeshrink.tmp` file first. Originals are only swapped after verification passes; if anything fails during swap, the original is automatically restored.
- **4-point `ffprobe` verification:** Checks valid container/streams, duration match, video resolution/codec integrity, and minimum savings threshold (if the output isn't meaningfully smaller, SafeShrink keeps the original untouched).
- **Safe original disposal:** Choose **Recycle Bin** (default), a **Backup Folder** (default or custom drive/path), or explicit **Permanent Delete** (requires confirmation).
- **System & cloud protection:** Hard-blocks `C:\Windows`, `Program Files`, and system folders, and skips OneDrive/cloud-only placeholder files so it never triggers surprise downloads.
- **Abrupt-close & crash cleanup:** Prompts safely if closed mid-batch, cleans up `.safeshrink.tmp` files on quit or next scan, and leaves originals intact.
- **Low-disk-space guard:** Verifies free space on the target drive before starting each encode.
- **Async cross-drive backups:** Moves originals to external or secondary backup drives asynchronously without stalling the queue.

## Key Features

- **Hardware auto-detect:** Automatically benchmarks and selects verified encoders — NVIDIA NVENC (`hevc_nvenc`, `av1_nvenc`, `h264_nvenc`), Intel QSV (`hevc_qsv`), AMD AMF (`hevc_amf`), or CPU fallback (`libx265`, `libx264`, `libsvtav1`).
- **Visual Match `%` presets:** Pick from **Archive**, **Balanced**, **Max Savings**, or **Custom** with clear Visual Match percentages and live size/time estimates before encoding.
- **10-second visual preview:** Encode a quick 10-second sample clip from any queued video to inspect quality and projected savings before running a batch.
- **VFR & high-framerate support:** Properly handles variable frame rate (VFR) recordings and 60fps / 144fps gameplay clips without audio desync or dropped timestamps.
- **SQLite History Explorer + CSV export:** Tracks every run, lifetime GB saved, per-file before/after sizes, encoder used, and one-click retry or CSV export.
- **Bilingual UI (English LTR / Arabic RTL):** Instant top-bar toggle between English and native Arabic RTL with dark and light themes.

## Screenshots

| Compress Workspace (English · Dark) | Compress Workspace (Arabic · RTL) |
| --- | --- |
| ![Compress English Dark](docs/screenshots/compress-en-dark.png) | ![Compress Arabic RTL](docs/screenshots/compress-ar-rtl.png) |

| History Explorer | Settings & Hardware Diagnostics |
| --- | --- |
| ![History Explorer](docs/screenshots/history-en.png) | ![Settings Panel](docs/screenshots/settings-en.png) |

## Download (For Non-Technical Users)

1. Open the **[Releases](../../releases/latest)** page and download **`SafeShrink-Windows-Portable.zip`**.
2. Right-click the ZIP → **Extract All…**
3. Open the extracted folder and double-click **`SafeShrink.exe`**.

No installer or separate FFmpeg setup required — FFmpeg and FFprobe are bundled inside the portable package.

## Build From Source

Requires **Node.js 22+** on Windows. Place `ffmpeg.exe` and `ffprobe.exe` in `resources/bin/` (or have them available on `PATH`).

```powershell
# Install dependencies
npm install

# Run in development mode
npm run dev

# Typecheck & run full E2E verification suite (12 checks)
npm run typecheck
npm run test:e2e

# Build unpacked Windows app + refresh Desktop shortcut
npm run ship

# Create portable ZIP in release/SafeShrink-Windows-Portable.zip
npm run dist:share
```

## License

[MIT](LICENSE)
