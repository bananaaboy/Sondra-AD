import type { CalendarFeed } from '../shared/releaseFeeds.mjs'
import type { AniworldLanguagePref, AudioFilePref, AudioOutputFormat, SavedLinkStatus, VideoFilePref } from '../shared/merklisteMerge.mjs'

export type { CalendarFeed, FeedFields, FeedMode } from '../shared/releaseFeeds.mjs'
export type { AniworldLanguagePref, AudioFilePref, AudioOutputFormat, SavedLinkItem, SavedLinkStatus, VideoFilePref } from '../shared/merklisteMerge.mjs'

export type PanelId = 'uebersicht' | 'merkliste' | 'kalender' | 'warteschlange' | 'speicher' | 'protokoll' | 'einstellungen'

export type SettingsPart =
  | 'verbindung'
  | 'downloads'
  | 'betrieb'
  | 'zeitplan'
  | 'meldungen'
  | 'darstellung'
  | 'erweitert'
  | 'ueber'

export type StorageTarget =
  | 'drive_only'
  | 'drive_and_local'
  | 'local_only'
  | 'webdav_only'
  | 'drive_and_webdav'
export type LocalNamingScheme = 'sondra' | 'jellyfin'
export type DownloadWindowMode = 'pause_outside' | 'throttle_outside'
export type BacklogMode = 'from_current' | 'new_only' | 'all_unwatched'
export type InactivityAction = 'drive_archive' | 'compress_archive' | 'offload_local' | 'pause_series' | 'delete'

export interface SeasonDownloadRule {
  enabled: boolean
  fromEpisode?: number | null
  toEpisode?: number | null
  maxEpisodes?: number | null
}

export interface SeriesOverride {
  enabled?: boolean
  language?: AniworldLanguagePref
  mode?: 'video' | 'audio'
  videoPref?: VideoFilePref
  backlogMode?: BacklogMode
  lookaheadLimit?: number
  maxStorageGb?: number | null
  /** Veraltet: früherer „Ausstrahlungstag“ des Wochenplans, wird beim Start in den Kalender übernommen. */
  airDay?: number | null
  seasonRules?: Record<string, SeasonDownloadRule>
}

export interface AdConfig {
  enabled: boolean
  autostartWindows: boolean
  closeToTray: boolean
  preventSuspend: boolean
  checkIntervalMinutes: number
  merkSyncIntervalMinutes: number
  concurrency: number
  maxBandwidthKbps: number
  downloadWindowEnabled: boolean
  downloadWindowStart: string
  downloadWindowEnd: string
  downloadWindowMode: DownloadWindowMode
  daytimeMaxBandwidthKbps: number

  language: AniworldLanguagePref
  languagePriority: AniworldLanguagePref[]
  autoUpgradeLanguage: boolean
  waitForPreferredLanguage: boolean
  languageWaitFallbackHours: number
  mode: 'video' | 'audio'
  videoPref: VideoFilePref
  audioPref: AudioFilePref
  audioFormat: AudioOutputFormat
  hosterPriority: string[]
  browserCookies: string
  cookiesFile: string
  bindAddress: string
  useGpuEncoding: boolean

  storageTarget: StorageTarget
  localDir: string
  localNamingScheme: LocalNamingScheme
  tempDir: string
  localArchiveDir: string
  webdavUrl: string
  webdavUsername: string
  webdavPassword: string
  webdavBasePath: string

  watchStatuses: SavedLinkStatus[]
  backlogMode: BacklogMode
  lookaheadLimit: number
  seriesOverrides: Record<string, SeriesOverride>

  maxRetries: number
  retryBaseMinutes: number
  autoRetryOnNetworkRestore: boolean

  cleanupEnabled: boolean
  pauseOnLowSpace: boolean
  maxSondraDriveGb: number
  minFreeDriveGb: number
  minFreeLocalGb: number
  emptyDriveTrashFirst: boolean
  deleteWatchedFirst: boolean
  keepRecentWatchedCount: number
  deleteArchivedWhenFull: boolean
  protectUnwatched: boolean

  inactivityEnabled: boolean
  inactivityDays: number
  inactivityActions: InactivityAction[]
  archiveCompressHeight: number
  archiveDeleteAfterDays: number

  deviceName: string
  registerInSondraDevices: boolean
  /** Eigene Downloads in Sondras Jahresrückblick mitzählen. */
  countInWrapped: boolean
  googleClientId: string
  googleClientSecret: string
  desktopNotifications: boolean
  notifyOnComplete: boolean
  notifyOnFailure: boolean
  notifyOnReminder: boolean
  discordWebhookUrl: string
  telegramBotToken: string
  telegramChatId: string
  ntfyUrl: string
  ntfyToken: string
  pushoverAppToken: string
  pushoverUserKey: string
  remoteAccessToken: string

  scheduledShutdownEnabled: boolean
  scheduledShutdownTime: string
  scheduledShutdownAction: ShutdownAction
  scheduledShutdownWaitForDownloads: boolean
  scheduledShutdownRepeatDaily: boolean
  shutdownAfterQueue: boolean
}

export type ShutdownAction = 'shutdown' | 'sleep' | 'hibernate'

export interface ShutdownState {
  enabled: boolean
  shutdownAfterQueue: boolean
  action: ShutdownAction
  scheduledAt: number | null
  waitingForDownloads: boolean
  countdownEndsAt: number | null
}

export interface DriveStatusInfo {
  configured: boolean
  hasClientSecret: boolean
  connected: boolean
  lasting: boolean
  expiresAt: number | null
  account: { name: string; email: string } | null
  pendingAuthUrl: string | null
  /** Gilt in Sondra eine Sperre für alle Geräte und fehlt sie hier (`shut`), sind die Listen in Drive nicht zu lesen. */
  accountLock?: { shut: boolean; method: 'pin' | 'password' | 'pattern' | null }
  localSondra: {
    found: boolean
    dataDir: string | null
    hasDriveKey: boolean
    hasDlSettings: boolean
    hasYtdlp: boolean
    cookies?: string | null
    bindAddress?: string | null
    downloadDir?: string | null
  }
}

export interface NetworkAdapterOption {
  id: string
  name: string
  rawName: string
  address: string | null
}

export interface ToolsStatusInfo {
  ytdlpAvailable: boolean
  ytdlpVersion: string | null
  ytdlpPath: string | null
  ffmpegAvailable: boolean
  ffmpegPath: string | null
  gpuEncoder: string | null
  adapters: NetworkAdapterOption[]
}

export type QueueStatus =
  | 'queued'
  | 'downloading'
  | 'uploading'
  | 'retrying'
  | 'waiting_language'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface QueueJob {
  id: string
  url: string
  title: string
  seriesId: string | null
  seriesTitle: string | null
  season: number
  episode: number
  language: AniworldLanguagePref | null
  mode: 'video' | 'audio' | null
  videoPref: VideoFilePref | null
  preferredHoster: string | null
  status: QueueStatus
  progress: number
  loadedBytes: number
  totalBytes: number
  speedBps: number
  etaSeconds: number | null
  attempts: number
  nextRetryAt: number | null
  activeHoster: string | null
  triedHosters: string[]
  driveFileId?: string | null
  drivePath?: string | null
  localPath?: string | null
  webdavPath?: string | null
  error: string | null
  /** Warum es gerade kein Video gibt, als Kürzel aus `engine/reasons.mjs`. Der Satz dazu steht in `error`. */
  reason?: string | null
  /** So oft hing er in Folge an diesem Grund – kein Fehlversuch, nur eine längere Wartezeit. */
  blockedCount?: number
  /** Wartet nicht auf die Wunschsprache, sondern nimmt die nächste aus der eigenen Reihenfolge. */
  anyLanguage?: boolean
  /** Ersetzt eine geladene Folge durch eine Fassung in besserer Sprache. */
  isUpgrade?: boolean
  createdAt: number
  updatedAt: number
  completedAt?: number
  /** Wann er zu laden anfing: Danach stehen die laufenden untereinander. */
  startedAt?: number
}

/** Wann zuletzt und wann als Nächstes nachgesehen wird – und welche Serien dabei nicht zu lesen waren. */
export interface MerkMeta {
  lastSyncAt: number
  lastCheckAt: number
  nextCheckAt: number
  unread?: Record<string, { reason: string; text: string; at: number }>
  /** Warum der Abgleich mit Google Drive gerade nicht geht. */
  syncProblem?: { code: string; text: string; at: number } | null
}

/** Was eine Prüfung ergab. `unread`: Serien, deren Seite nicht zu lesen war. */
export interface CheckResult {
  checkedSeries: number
  totalQueued: number
  unread: { id: string; text: string }[]
}

export interface EpisodeOffer {
  number: number
  name: string
  state: 'queued' | 'loaded' | 'watched' | null
}

export interface SeasonOffer {
  /** 0 sind die Filme. */
  number: number
  label: string
  count: number | null
  /** `null`, solange die Staffel noch nicht gelesen ist. */
  episodes: EpisodeOffer[] | null
}

/** Eine ganze Serie zum Auswählen: ihre Staffeln und Filme. */
export interface SeriesOffer {
  url: string
  /** Die Serie der Merkliste, zu der sie gehört. */
  seriesId: string | null
  title: string
  cover: string | null
  seasons: SeasonOffer[]
}

/** Ganze Staffeln (`null`) oder einzelne Folgen daraus. */
export interface SeasonPick {
  season: number
  episodes: Pick<EpisodeOffer, 'number' | 'name'>[] | null
}

/** Was aus einer eingeworfenen Adresse oder einer Auswahl wurde. */
export interface AddResult {
  /** Neu in der Warteschlange. */
  count: number
  /** Schon geladen, deshalb nicht noch einmal. */
  skipped?: number
  /** Stand schon in der Warteschlange. */
  already?: number
  /** Warum der Link erst einmal wartet. */
  note?: string
  /** Staffeln der Auswahl, die nicht zu lesen waren. */
  unread?: { season: number; text: string }[]
}

/** Eine eingebundene Quelle samt dem Stand ihres letzten Abrufs. */
export interface ReleaseFeed extends CalendarFeed {
  fetchedAt: number
  /** Warum der letzte Abruf scheiterte; die Termine davor bleiben stehen. */
  error: string | null
}

/** Ein Termin aus einem Release-Kalender, fertig zum Anzeigen. */
export interface ReleaseEntry {
  id: string
  feedId: string
  /** Die Serie der Merkliste, zu der er gehört. */
  seriesId: string | null
  title: string
  /** Folge und Sprache, sonst der Name der Quelle. */
  sub: string
  date: string
  time: string
  season: number | null
  episode: number | null
  released: boolean
  url: string
  seriesUrl: string
  coverUrl: string
}

export interface ReleaseSnapshot {
  refreshing: boolean
  feeds: ReleaseFeed[]
  entries: ReleaseEntry[]
}

/** Was eine Adresse liefert, bevor sie eingebunden ist. */
export interface ReleasePreview {
  provider: string
  label: string
  url: string
  count: number
  series: { key: string; title: string; count: number; languages: string[]; onMerkliste: boolean }[]
}

export interface LogRecord {
  id: string
  at: number
  level: 'info' | 'warn' | 'error'
  category: 'download' | 'retry' | 'sync' | 'storage' | 'archive' | 'system'
  title: string
  message: string
  seriesId?: string
  seriesTitle?: string
  season?: number
  episode?: number
  hoster?: string
  triedHosters?: string[]
  detail?: string
}

export interface EpisodeRecord {
  seriesId: string
  season: number
  episode: number
  at?: number
  archivedAt?: number
  fileName?: string
  sizeBytes?: number
  driveFileId?: string | null
  drivePath?: string | null
  localPath?: string | null
  localArchivePath?: string | null
  webdavPath?: string | null
  language?: AniworldLanguagePref | null
  hoster?: string
  /** Steht nicht mehr im Verlauf, gilt aber weiter als geladen. */
  hidden?: boolean
}

export interface DriveFileSummary {
  id: string
  name: string
  size: number
  modifiedTime: string | null
  path: string
  hint?: { series: string; season: number; episode: number } | null
}

export interface StorageReport {
  connected: boolean
  drive: {
    limitBytes: number
    usageBytes: number
    usageTrashBytes: number
    freeBytes: number | null
    sondraTotalBytes: number
    seriesBytes: number
    seriesFiles: number
    archiveBytes: number
    archiveFiles: number
    otherSondraBytes: number
    sondraTrashBytes: number
    sondraTrashFiles: number
    files: DriveFileSummary[]
    trashed: { id: string; name: string; size: number; modifiedTime: string | null }[]
  } | null
  local: {
    totalBytes: number
    freeBytes: number
    usedBytes: number
    path: string
    tempBytes: number
    savedBytes: number
    savedFiles: number
    archiveBytes: number
    archiveFiles: number
  }
}

export interface UpdateState {
  status: 'off' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'available' | 'error'
  version: string
  channel?: 'setup' | 'portable' | 'store'
  next?: string
  percent?: number
  download?: string
  message?: string
  /** Das Update wartet, bis fertig ist, was gerade lädt. */
  waiting?: boolean
}

declare global {
  interface Window {
    sondraAd?: {
      isDesktopApp: boolean
      pickFolder: (title?: string) => Promise<string | null>
      openFolder: (dirPath: string) => Promise<boolean>
      hideToTray: () => Promise<boolean>
      getAutostartState: () => Promise<boolean>
      setAutostartState: (enabled: boolean) => Promise<boolean>
      updateState?: () => Promise<UpdateState>
      checkForUpdates?: () => Promise<UpdateState>
      installUpdate?: () => Promise<boolean>
      onUpdate?: (cb: (state: UpdateState) => void) => () => void
    }
  }
}
