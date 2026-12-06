import type { AppLanguage, DisposalMode, FileStatus, PostJobAction, QualityProfileId, SpeedMode } from '../../../shared/types';

export interface TranslationDictionary {
  appName: string;
  tagline: string;
  navCompress: string;
  navHistory: string;
  navSettings: string;
  langToggle: string;
  hwDetecting: string;
  hwCpuOnly: string;

  // Compress tab - Target Picker
  dropTitle: string;
  dropSubtitle: string;
  addFolder: string;
  addFiles: string;
  selectDrive: string;
  drivePlaceholder: string;
  freeLabel: string;
  shieldTooltip: string;
  shieldShort: string;
  selectedTargets: string;
  rescan: string;
  clearTargets: string;

  // Scan progress
  scanningDiscovering: string;
  scanningCloud: string;
  scanningProbing: string;
  cancelScan: string;
  cleanedTempNotice: string;

  // Options bar
  qualityHeading: string;
  qualityProfiles: Record<QualityProfileId, { title: string; badge?: string; desc: string }>;
  visualMatchLabel: string;
  visualMatchArchive: string;
  visualMatchBalanced: string;
  visualMatchMax: string;
  visualMatchCustom: string;
  customCodec: string;
  customQuality: string;
  customMaxHeight: string;
  customMaxHeightOriginal: string;
  customAudio: string;
  audioCopyOrAac: string;
  audioAac160: string;
  audioAac128: string;
  customMinSavings: string;

  speedHeading: string;
  speedModes: Record<SpeedMode, { title: string; desc: string }>;

  disposalHeading: string;
  disposalModes: Record<DisposalMode, { title: string; desc: string }>;
  backupLocationLabel: string;
  backupDefaultPath: string;
  chooseFolderBtn: string;
  resetBtn: string;
  changeInSettings: string;

  // Summary cards & queue
  filesReady: string;
  estSpaceSaved: string;
  estTime: string;
  skippedBadge: string;
  startCompression: string;
  emptyQueueHint: string;
  colFile: string;
  colSize: string;
  colFormat: string;
  colStatus: string;
  colEstSaved: string;
  colActions: string;
  likelyKeptHint: string;
  showMoreRows: string;
  includeBtn: string;
  preview10s: string;
  generatingPreview: string;
  previewModalTitle: string;
  previewStartAt: string;
  previewOrigClip: string;
  previewNewClip: string;
  previewEstSavings: string;
  previewEncoder: string;
  openInPlayer: string;
  close: string;

  // Live Dashboard
  liveSpaceSaved: string;
  overallProgress: string;
  rollingEta: string;
  currentSpeed: string;
  calculatingEta: string;
  currentFileLabel: string;
  currentFileEta: string;
  fpsUnit: string;
  stopAfterCurrent: string;
  skipFile: string;
  stopImmediately: string;
  liveFeedHeading: string;
  postJobLabel: string;
  postJobActions: Record<PostJobAction, string>;
  preventLagLabel: string;
  preventLagTooltip: string;
  pendingBackupsBadge: string;
  batchLockedBanner: string;
  runCompletedTitle: string;
  runStoppedTitle: string;
  runErrorTitle: string;
  backToQueue: string;
  countdownBanner: string;
  postJobCountdown: {
    sleep: string;
    shutdown: string;
  };
  cancelAction: string;
  summaryReplaced: string;
  summaryKept: string;
  summaryFailed: string;

  // Status badges
  statuses: Record<FileStatus, string>;

  // History tab
  lifetimeSaved: string;
  totalCompressed: string;
  avgSavings: string;
  searchPlaceholder: string;
  filterAll: string;
  filterReplaced: string;
  filterKept: string;
  filterSkipped: string;
  filterFailed: string;
  sortNewest: string;
  sortBiggest: string;
  sortLargest: string;
  exportCsv: string;
  exportedCsvToast: string;
  openBackups: string;
  clearBackups: string;
  clearBackupsConfirm: string;
  colDate: string;
  colSizeFormat: string;
  colBeforeAfter: string;
  colSaved: string;
  legacyImportedSub: string;
  colCodec: string;
  colEncoder: string;
  colNotes: string;
  showInFolder: string;
  allowRetryBtn: string;
  retryAllowedToast: string;
  noHistoryRows: string;
  loadMoreHistory: string;

  // Settings tab
  appearanceSection: string;
  languageLabel: string;
  themeLabel: string;
  themeSystem: string;
  themeLight: string;
  themeDark: string;

  disposalSection: string;
  permDeleteTitle: string;
  permDeleteBody: string;
  permDeleteConfirmBtn: string;
  cancel: string;

  safetyPerfSection: string;
  minSavingsLabel: string;
  minSavingsDesc: string;
  minSizeLabel: string;
  minSizeDesc: string;
  includeHevcLabel: string;
  includeHevcDesc: string;
  reprocessLabel: string;
  reprocessDesc: string;
  preventSleepLabel: string;
  preventSleepDesc: string;

  legacySection: string;
  legacyDetected: string;
  legacyNotDetected: string;
  importDetectedBtn: string;
  browseLegacyBtn: string;
  legacyResultMsg: string;

  hardwareSection: string;
  cpuLabel: string;
  gpuLabel: string;
  ramLabel: string;
  encodersLabel: string;
  retestHardware: string;
  retesting: string;
  available: string;
  unavailable: string;
  coresThreadsFmt: string;
}

const EN: TranslationDictionary = {
  appName: 'SafeShrink',
  tagline: 'Zero-loss video compression',
  navCompress: 'Compress',
  navHistory: 'History',
  navSettings: 'Settings',
  langToggle: 'العربية',
  hwDetecting: 'Detecting hardware...',
  hwCpuOnly: 'CPU',

  dropTitle: 'Drop folders, videos, or pick a drive',
  dropSubtitle: 'Originals stay untouched until verified.',
  addFolder: 'Add Folder',
  addFiles: 'Add Files',
  selectDrive: 'Select Drive',
  drivePlaceholder: 'Select drive...',
  freeLabel: 'free',
  shieldShort: 'System & OneDrive cloud files auto-protected',
  shieldTooltip: 'Windows, Program Files, AppData, and cloud-only OneDrive files are automatically skipped.',
  selectedTargets: 'Targets',
  rescan: 'Re-scan',
  clearTargets: 'Clear',

  scanningDiscovering: 'Scanning...',
  scanningCloud: 'Checking cloud files...',
  scanningProbing: 'Inspecting videos',
  cancelScan: 'Cancel',
  cleanedTempNotice: 'Cleaned {count} leftover temp file(s).',

  qualityHeading: 'Quality',
  qualityProfiles: {
    archive: {
      title: 'Visually Lossless',
      desc: 'No visible change'
    },
    balanced: {
      title: 'Balanced',
      badge: 'Recommended',
      desc: 'Almost identical'
    },
    max_savings: {
      title: 'Max Space',
      desc: 'Slight softness up close'
    },
    custom: {
      title: 'Custom',
      desc: 'Manual codec & CRF/CQ'
    }
  },
  visualMatchLabel: 'Visual Match',
  visualMatchArchive: '~99%',
  visualMatchBalanced: '~97%',
  visualMatchMax: '~93%',
  visualMatchCustom: '~{pct}%',
  customCodec: 'Codec',
  customQuality: 'Quality',
  customMaxHeight: 'Max Height',
  customMaxHeightOriginal: 'Original',
  customAudio: 'Audio',
  audioCopyOrAac: 'Copy / AAC 160k',
  audioAac160: 'AAC 160k',
  audioAac128: 'AAC 128k',
  customMinSavings: 'Min Savings %',

  speedHeading: 'Speed',
  speedModes: {
    fast_gpu: {
      title: 'Fast (GPU)',
      desc: 'Quickest encode'
    },
    balanced_gpu: {
      title: 'Balanced (GPU)',
      desc: 'Lookahead efficiency'
    },
    max_cpu: {
      title: 'Max (CPU)',
      desc: 'Smallest file size'
    }
  },

  disposalHeading: 'Originals',
  disposalModes: {
    recycle_bin: {
      title: 'Recycle Bin',
      desc: 'Safe recovery via Recycle Bin'
    },
    backup_folder: {
      title: 'Backup Folder',
      desc: 'Keep originals in backup folder'
    },
    permanent_delete: {
      title: 'Permanent Delete',
      desc: 'Delete original after verify'
    }
  },
  backupLocationLabel: 'Backup folder',
  backupDefaultPath: 'Default (next to source)',
  chooseFolderBtn: 'Choose Folder',
  resetBtn: 'Reset',
  changeInSettings: 'Settings',

  filesReady: 'Files',
  estSpaceSaved: 'Est. Saved',
  estTime: 'Est. Time',
  skippedBadge: 'Skipped',
  startCompression: 'Start Compression',
  emptyQueueHint: 'Add folders, videos, or a drive to preview space savings.',
  colFile: 'File',
  colSize: 'Size',
  colFormat: 'Format',
  colStatus: 'Status',
  colEstSaved: 'Est. Saved',
  colActions: 'Actions',
  likelyKeptHint: 'Below {min}% min — likely kept',
  showMoreRows: 'Show {count} more files',
  includeBtn: 'Include',
  preview10s: '10s Preview',
  generatingPreview: 'Rendering...',
  previewModalTitle: '10-Second Preview',
  previewStartAt: 'Starts at',
  previewOrigClip: 'Original ~10s',
  previewNewClip: 'Compressed 10s',
  previewEstSavings: 'Reduction',
  previewEncoder: 'Encoder',
  openInPlayer: 'Open Video',
  close: 'Close',

  liveSpaceSaved: 'Saved So Far',
  overallProgress: 'Progress',
  rollingEta: 'ETA',
  currentSpeed: 'Speed',
  calculatingEta: 'Calculating...',
  currentFileLabel: 'Current Video',
  currentFileEta: 'left',
  fpsUnit: 'fps',
  stopAfterCurrent: 'Stop After Current',
  skipFile: 'Skip',
  stopImmediately: 'Stop Now',
  liveFeedHeading: 'Activity',
  postJobLabel: 'After finish',
  postJobActions: {
    none: 'Do Nothing',
    sleep: 'Sleep PC',
    shutdown: 'Shut Down'
  },
  preventLagLabel: 'Prevent PC lag (slower)',
  preventLagTooltip: 'Limits encoding priority so you can browse or game smoothly while compressing',
  pendingBackupsBadge: 'Moving {count} backup(s) to another drive...',
  batchLockedBanner: 'Batch in progress — disposal & scan settings unlock when finished.',
  runCompletedTitle: 'Compression Finished',
  runStoppedTitle: 'Stopped Safely',
  runErrorTitle: 'Ended With Error',
  backToQueue: 'Back to Queue',
  countdownBanner: 'PC will {action} in {sec}s.',
  postJobCountdown: {
    sleep: 'PC will sleep in {sec}s.',
    shutdown: 'PC will shut down in {sec}s.'
  },
  cancelAction: 'Cancel',
  summaryReplaced: 'Replaced',
  summaryKept: 'Kept Original',
  summaryFailed: 'Failed / Skipped',

  statuses: {
    QUEUED: 'Ready',
    ENCODING: 'Compressing',
    VERIFYING: 'Verifying',
    REPLACED: 'Replaced',
    KEPT_ORIGINAL: 'Kept Original',
    SKIP_CODEC: 'HEVC/AV1',
    SKIP_CONFLICT: 'Name Conflict',
    SKIP_CORRUPT: 'Unreadable',
    SKIP_CLOUD: 'Cloud-Only',
    SKIP_SMALL: 'Too Small',
    SKIP_PROCESSED: 'Already Done',
    FAILED_ENCODE: 'Encode Error',
    FAILED_VERIFY: 'Verify Failed',
    FAILED_REPLACE: 'Replace Failed',
    CANCELLED: 'Cancelled'
  },

  lifetimeSaved: 'Total Saved',
  totalCompressed: 'Compressed',
  avgSavings: 'Avg. Reduction',
  searchPlaceholder: 'Search filename or path...',
  filterAll: 'All',
  filterReplaced: 'Replaced',
  filterKept: 'Kept Original',
  filterSkipped: 'Skipped',
  filterFailed: 'Failed',
  sortNewest: 'Newest',
  sortBiggest: 'Most Saved',
  sortLargest: 'Largest',
  exportCsv: 'Export CSV',
  exportedCsvToast: 'Exported {count} rows to CSV.',
  openBackups: 'Open Backups',
  clearBackups: 'Clear Backups',
  clearBackupsConfirm: 'Delete backed-up originals ({size})? Cannot be undone.',
  colDate: 'Date',
  colSizeFormat: 'Size & Format',
  colBeforeAfter: 'Before → After',
  colSaved: 'Saved',
  legacyImportedSub: '{count} legacy imported',
  colCodec: 'Codec',
  colEncoder: 'Encoder',
  colNotes: 'Notes',
  showInFolder: 'Folder',
  allowRetryBtn: 'Allow Retry',
  retryAllowedToast: 'Retry enabled for {name}.',
  noHistoryRows: 'No history records found.',
  loadMoreHistory: 'Load more ({shown} of {total})',

  appearanceSection: 'Language & Theme',
  languageLabel: 'Language',
  themeLabel: 'Theme',
  themeSystem: 'System',
  themeLight: 'Light',
  themeDark: 'Dark',

  disposalSection: 'Original Disposal',
  permDeleteTitle: 'Enable Permanent Delete?',
  permDeleteBody: 'Verified originals will be permanently deleted instead of moved to Recycle Bin or Backup Folder.',
  permDeleteConfirmBtn: 'Enable Permanent Delete',
  cancel: 'Cancel',

  safetyPerfSection: 'Safety & Performance',
  minSavingsLabel: 'Min Savings %',
  minSavingsDesc: 'Keep original if savings are below this %',
  minSizeLabel: 'Min File Size (MB)',
  minSizeDesc: 'Skip smaller clips',
  includeHevcLabel: 'Re-encode HEVC / AV1',
  includeHevcDesc: 'Off by default',
  reprocessLabel: 'Re-process Completed Files',
  reprocessDesc: 'Allow re-scanning history files',
  preventSleepLabel: 'Prevent PC Sleep',
  preventSleepDesc: 'Keep Windows awake during runs',

  legacySection: 'Legacy Import',
  legacyDetected: 'Detected:',
  legacyNotDetected: 'Import legacy completed.txt paths to skip them.',
  importDetectedBtn: 'Import Detected Log',
  browseLegacyBtn: 'Browse...',
  legacyResultMsg: 'Imported {imported} new ({skipped} existing, {total} total).',

  hardwareSection: 'Hardware Diagnostics',
  cpuLabel: 'Processor',
  gpuLabel: 'GPU',
  ramLabel: 'Memory',
  encodersLabel: 'Verified Encoders',
  retestHardware: 'Re-test',
  retesting: 'Testing...',
  available: 'Ready',
  unavailable: 'Off',
  coresThreadsFmt: '{cores}C / {threads}T'
};

const AR: TranslationDictionary = {
  appName: 'سيف شرينك',
  tagline: 'ضغط فيديو آمن بدون فقدان البيانات',
  navCompress: 'الضغط',
  navHistory: 'السجل',
  navSettings: 'الإعدادات',
  langToggle: 'English',
  hwDetecting: 'فحص العتاد...',
  hwCpuOnly: 'المعالج',

  dropTitle: 'أسقط المجلدات أو الفيديوهات، أو اختر قرصاً',
  dropSubtitle: 'لا يُمس الأصل إلا بعد التحقق الكامل.',
  addFolder: 'إضافة مجلد',
  addFiles: 'إضافة ملفات',
  selectDrive: 'اختر قرصاً',
  drivePlaceholder: 'اختر القرص...',
  freeLabel: 'متاح',
  shieldShort: 'مجلدات النظام وملفات OneDrive محمية تلقائياً',
  shieldTooltip: 'يتم تخطي مجلدات النظام (Windows و Program Files و AppData) وملفات OneDrive السحابية تلقائياً.',
  selectedTargets: 'المسارات',
  rescan: 'إعادة الفحص',
  clearTargets: 'مسح',

  scanningDiscovering: 'جارٍ البحث...',
  scanningCloud: 'فحص الملفات السحابية...',
  scanningProbing: 'فحص الفيديوهات',
  cancelScan: 'إلغاء',
  cleanedTempNotice: 'تم تنظيف الملفات المؤقتة القديمة ({count}).',

  qualityHeading: 'الجودة',
  qualityProfiles: {
    archive: {
      title: 'جودة أرشيفية',
      desc: 'بدون فرق مرئي'
    },
    balanced: {
      title: 'متوازن',
      badge: 'موصى به',
      desc: 'مطابق للأصل تقريباً'
    },
    max_savings: {
      title: 'أقصى توفير',
      desc: 'نعومة طفيفة عن قرب'
    },
    custom: {
      title: 'مخصص',
      desc: 'تحكم يدوي بالترميز'
    }
  },
  visualMatchLabel: 'التطابق البصري',
  visualMatchArchive: '~99%',
  visualMatchBalanced: '~97%',
  visualMatchMax: '~93%',
  visualMatchCustom: '~{pct}%',
  customCodec: 'الترميز',
  customQuality: 'الجودة',
  customMaxHeight: 'أقصى دقة',
  customMaxHeightOriginal: 'الأصلية',
  customAudio: 'الصوت',
  audioCopyOrAac: 'نسخ / AAC 160k',
  audioAac160: 'AAC 160k',
  audioAac128: 'AAC 128k',
  customMinSavings: 'أقل توفير (%)',

  speedHeading: 'السرعة',
  speedModes: {
    fast_gpu: {
      title: 'سريع (كرت الشاشة)',
      desc: 'أسرع ضغط'
    },
    balanced_gpu: {
      title: 'متوازن (كرت الشاشة)',
      desc: 'كفاءة أعلى'
    },
    max_cpu: {
      title: 'أقصى ضغط (المعالج)',
      desc: 'أصغر حجم ملف'
    }
  },

  disposalHeading: 'الأصل',
  disposalModes: {
    recycle_bin: {
      title: 'سلة المحذوفات',
      desc: 'استرجاع سهل من السلة'
    },
    backup_folder: {
      title: 'مجلد نسخ احتياطي',
      desc: 'حفظ الأصل في مجلد نسخ احتياطي'
    },
    permanent_delete: {
      title: 'حذف نهائي',
      desc: 'حذف الأصل بعد التحقق'
    }
  },
  backupLocationLabel: 'مجلد النسخ',
  backupDefaultPath: 'افتراضي (بجانب المصدر)',
  chooseFolderBtn: 'اختيار مجلد',
  resetBtn: 'إعادة ضبط',
  changeInSettings: 'الإعدادات',

  filesReady: 'الملفات',
  estSpaceSaved: 'التوفير المتوقع',
  estTime: 'الوقت المتوقع',
  skippedBadge: 'متخطّى',
  startCompression: 'بدء الضغط',
  emptyQueueHint: 'أضف مجلداً أو فيديوهات أو قرصاً لمعاينة التوفير المتوقع.',
  colFile: 'الملف',
  colSize: 'الحجم',
  colFormat: 'الصيغة',
  colStatus: 'الحالة',
  colEstSaved: 'التوفير المتوقع',
  colActions: 'إجراءات',
  likelyKeptHint: 'أقل من {min}% — سيُبقى الأصل غالباً',
  showMoreRows: 'عرض {count} ملف إضافي',
  includeBtn: 'إدراج',
  preview10s: 'معاينة 10 ث',
  generatingPreview: 'جارٍ التجهيز...',
  previewModalTitle: 'معاينة 10 ثوانٍ',
  previewStartAt: 'تبدأ عند',
  previewOrigClip: 'الأصل (حوالي 10 ث)',
  previewNewClip: 'المضغوط (10 ث)',
  previewEstSavings: 'التقليص',
  previewEncoder: 'المُرمّز',
  openInPlayer: 'فتح الفيديو',
  close: 'إغلاق',

  liveSpaceSaved: 'المساحة الموفرة',
  overallProgress: 'التقدم',
  rollingEta: 'المتبقي',
  currentSpeed: 'السرعة',
  calculatingEta: 'جارٍ الحساب...',
  currentFileLabel: 'الفيديو الحالي',
  currentFileEta: 'متبقي',
  fpsUnit: 'إطار/ث',
  stopAfterCurrent: 'إيقاف بعد الحالي',
  skipFile: 'تخطي',
  stopImmediately: 'إيقاف فوري',
  liveFeedHeading: 'النشاط',
  postJobLabel: 'بعد الانتهاء',
  postJobActions: {
    none: 'لا شيء',
    sleep: 'سكون الجهاز',
    shutdown: 'إيقاف التشغيل'
  },
  preventLagLabel: 'منع بطء الجهاز (أبطأ)',
  preventLagTooltip: 'يقلل أولوية الضغط لتتمكن من التصفح أو اللعب بسلاسة',
  pendingBackupsBadge: 'جارٍ نقل النسخ الاحتياطية لقرص آخر ({count})...',
  batchLockedBanner: 'الدفعة قيد التشغيل — تُفتح إعدادات الحذف والفحص بعد الانتهاء.',
  runCompletedTitle: 'اكتمل الضغط',
  runStoppedTitle: 'تم الإيقاف بأمان',
  runErrorTitle: 'توقف بسبب خطأ',
  backToQueue: 'العودة للقائمة',
  countdownBanner: 'سيتم تنفيذ الإجراء خلال {sec} ثانية.',
  postJobCountdown: {
    sleep: 'سيدخل الجهاز في وضع السكون خلال {sec} ثانية.',
    shutdown: 'سيتم إيقاف تشغيل الجهاز خلال {sec} ثانية.'
  },
  cancelAction: 'إلغاء',
  summaryReplaced: 'تم الاستبدال',
  summaryKept: 'أُبقي الأصل',
  summaryFailed: 'فشل / متخطّى',

  statuses: {
    QUEUED: 'جاهز',
    ENCODING: 'قيد الضغط',
    VERIFYING: 'قيد التحقق',
    REPLACED: 'مستبدل',
    KEPT_ORIGINAL: 'أُبقي الأصل',
    SKIP_CODEC: 'HEVC/AV1',
    SKIP_CONFLICT: 'تعارض اسم',
    SKIP_CORRUPT: 'تالف',
    SKIP_CLOUD: 'سحابي',
    SKIP_SMALL: 'صغير جداً',
    SKIP_PROCESSED: 'مُعالج مسبقاً',
    FAILED_ENCODE: 'خطأ ضغط',
    FAILED_VERIFY: 'فشل التحقق',
    FAILED_REPLACE: 'فشل الاستبدال',
    CANCELLED: 'ملغى'
  },

  lifetimeSaved: 'إجمالي التوفير',
  totalCompressed: 'المضغوطة',
  avgSavings: 'متوسط التوفير',
  searchPlaceholder: 'ابحث بالاسم أو المسار...',
  filterAll: 'الكل',
  filterReplaced: 'المستبدلة',
  filterKept: 'أُبقي الأصل',
  filterSkipped: 'المتخطّاة',
  filterFailed: 'الفاشلة',
  sortNewest: 'الأحدث',
  sortBiggest: 'الأكبر توفيراً',
  sortLargest: 'الأكبر حجماً',
  exportCsv: 'تصدير CSV',
  exportedCsvToast: 'تم تصدير السجلات بنجاح ({count}).',
  openBackups: 'فتح النسخ',
  clearBackups: 'مسح النسخ',
  clearBackupsConfirm: 'حذف النسخ الاحتياطية ({size})؟ لا يمكن التراجع.',
  colDate: 'التاريخ',
  colSizeFormat: 'الحجم والصيغة',
  colBeforeAfter: 'قبل ← بعد',
  colSaved: 'التوفير',
  legacyImportedSub: '{count} مستوردة سابقاً',
  colCodec: 'الترميز',
  colEncoder: 'المُرمّز',
  colNotes: 'ملاحظات',
  showInFolder: 'المجلد',
  allowRetryBtn: 'السماح بالإعادة',
  retryAllowedToast: 'تم تفعيل إعادة المحاولة للملف: \u2068{name}\u2069.',
  noHistoryRows: 'لا توجد سجلات.',
  loadMoreHistory: 'عرض المزيد ({shown} من {total})',

  appearanceSection: 'اللغة والمظهر',
  languageLabel: 'اللغة',
  themeLabel: 'السمة',
  themeSystem: 'النظام',
  themeLight: 'فاتح',
  themeDark: 'داكن',

  disposalSection: 'التعامل مع الأصل',
  permDeleteTitle: 'تفعيل الحذف النهائي؟',
  permDeleteBody: 'سيتم حذف الملفات الأصلية نهائياً بدلاً من نقلها للسلة أو مجلد النسخ.',
  permDeleteConfirmBtn: 'تفعيل الحذف النهائي',
  cancel: 'إلغاء',

  safetyPerfSection: 'الأمان والأداء',
  minSavingsLabel: 'أقل نسبة توفير',
  minSavingsDesc: 'إبقاء الأصل إذا قل التوفير عن هذه النسبة',
  minSizeLabel: 'أقل حجم ملف (MB)',
  minSizeDesc: 'تجاوز المقاطع الأصغر',
  includeHevcLabel: 'إعادة ضغط HEVC / AV1',
  includeHevcDesc: 'معطل افتراضياً',
  reprocessLabel: 'إعادة معالجة الملفات المكتملة',
  reprocessDesc: 'السماح بإعادة ضغط الملفات المعالجة',
  preventSleepLabel: 'منع سكون الجهاز',
  preventSleepDesc: 'إبقاء الجهاز مستيقظاً أثناء الضغط',

  legacySection: 'استيراد السجل القديم',
  legacyDetected: 'مكتشف:',
  legacyNotDetected: 'استيراد مسارات completed.txt لتجاوزها تلقائياً.',
  importDetectedBtn: 'استيراد السجل المكتشف',
  browseLegacyBtn: 'استعراض...',
  legacyResultMsg: 'تم استيراد {imported} مسار جديد ({skipped} موجود مسبقاً، الإجمالي {total}).',

  hardwareSection: 'تشخيص العتاد',
  cpuLabel: 'المعالج',
  gpuLabel: 'كرت الشاشة',
  ramLabel: 'الذاكرة',
  encodersLabel: 'المُرمّزات الجاهزة',
  retestHardware: 'إعادة الفحص',
  retesting: 'جارٍ الفحص...',
  available: 'جاهز',
  unavailable: 'غير متاح',
  coresThreadsFmt: '{cores} نواة / {threads} مسار'
};

export function getTranslations(lang: AppLanguage): TranslationDictionary {
  return lang === 'ar' ? AR : EN;
}
