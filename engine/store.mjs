import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { isLocked, normalizeMerkItem, readSharedMerkliste, sharedSqliteBytes } from '../shared/merklisteMerge.mjs'
import { looksLikeCookies, openVault, writeAtomic } from './vault.mjs'

const MAX_LOGS = 3000
/** Was sich von Fassung zu Fassung geändert hat, steht bei `upgradeConfig`. */
const CONFIG_VERSION = 4

/** Zugangsdaten: Sie werden für sich verschlossen und verlassen den Dienst nie, auch nicht zur eigenen Oberfläche. */
export const SECRET_KEYS = [
  'webdavPassword',
  'googleClientSecret',
  'discordWebhookUrl',
  'telegramBotToken',
  'ntfyToken',
  'pushoverAppToken',
  'pushoverUserKey',
  'remoteAccessToken',
]
/** Steht in der Oberfläche für ein gespeichertes Geheimnis. */
export const HIDDEN = '••••••••'

/** Die Einstellungen, wie die Oberfläche sie sieht. */
export function visibleConfig(config) {
  return { ...config, ...Object.fromEntries(SECRET_KEYS.map((key) => [key, config[key] ? HIDDEN : ''])) }
}

export function defaultConfig(dataDir) {
  const downloadsBase = path.join(os.homedir(), 'Downloads')
  const host = os.hostname() || 'Rechner'
  return {
    configVersion: CONFIG_VERSION,
    enabled: true,
    autostartWindows: true,
    closeToTray: true,
    preventSuspend: true,
    checkIntervalMinutes: 30,
    merkSyncIntervalMinutes: 5,
    concurrency: 1,
    maxBandwidthKbps: 0,
    downloadWindowEnabled: false,
    downloadWindowStart: '23:00',
    downloadWindowEnd: '07:00',
    downloadWindowMode: 'throttle_outside',
    daytimeMaxBandwidthKbps: 1500,

    language: 'auto',
    languagePriority: ['ger_dub', 'ger_sub', 'eng_sub'],
    autoUpgradeLanguage: true,
    waitForPreferredLanguage: false,
    languageWaitFallbackHours: 0,
    mode: 'video',
    videoPref: 'best',
    audioPref: 'high',
    audioFormat: 'original',
    hosterPriority: ['voe', 'filemoon', 'vidmoly', 'streamtape', 'vidoza', 'doodstream'],
    browserCookies: '',
    cookiesFile: '',
    bindAddress: 'default',
    useGpuEncoding: true,

    storageTarget: 'drive_only',
    localDir: path.join(downloadsBase, 'Sondra-AD'),
    localNamingScheme: 'sondra',
    tempDir: path.join(dataDir, 'staging'),
    localArchiveDir: path.join(downloadsBase, 'Sondra-AD-Archiv'),
    webdavUrl: '',
    webdavUsername: '',
    webdavPassword: '',
    webdavBasePath: '/Sondra',

    watchStatuses: ['watching', 'ongoing', 'hiatus', 'upcoming', 'later', 'done'],
    backlogMode: 'from_current',
    lookaheadLimit: 0,
    seriesOverrides: {},

    maxRetries: 6,
    retryBaseMinutes: 5,
    autoRetryOnNetworkRestore: true,

    cleanupEnabled: true,
    pauseOnLowSpace: false,
    maxSondraDriveGb: 0,
    minFreeDriveGb: 2,
    minFreeLocalGb: 5,
    emptyDriveTrashFirst: true,
    deleteWatchedFirst: true,
    keepRecentWatchedCount: 1,
    deleteArchivedWhenFull: false,
    protectUnwatched: true,

    inactivityEnabled: true,
    inactivityDays: 45,
    inactivityActions: ['drive_archive', 'pause_series'],
    archiveCompressHeight: 720,
    archiveDeleteAfterDays: 0,

    deviceName: `Sondra AD · ${host}`.slice(0, 40),
    registerInSondraDevices: true,
    googleClientId: '',
    googleClientSecret: '',
    desktopNotifications: true,
    notifyOnComplete: true,
    notifyOnFailure: true,
    notifyOnReminder: true,
    discordWebhookUrl: '',
    telegramBotToken: '',
    telegramChatId: '',
    ntfyUrl: '',
    ntfyToken: '',
    pushoverAppToken: '',
    pushoverUserKey: '',
    remoteAccessToken: '',

    countInWrapped: true,

    scheduledShutdownEnabled: false,
    scheduledShutdownTime: '03:00',
    scheduledShutdownAction: 'shutdown',
    scheduledShutdownWaitForDownloads: true,
    scheduledShutdownRepeatDaily: false,
    shutdownAfterQueue: false,
  }
}

const DEFAULTS = defaultConfig('')
/** Das legt nur Sondra AD selbst fest. */
const OWN_KEYS = new Set(['configVersion', 'cookiesFile', 'tempDir'])

/** Was von außen als Änderung kommt: nur bekannte Einstellungen in ihrer Art. Ein unverändertes Geheimnis bleibt, wie es ist. */
export function cleanPatch(patch) {
  const kindOf = (value) => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value)
  return Object.fromEntries(
    Object.entries(patch && typeof patch === 'object' ? patch : {}).filter(
      ([key, value]) =>
        Object.hasOwn(DEFAULTS, key) &&
        !OWN_KEYS.has(key) &&
        kindOf(value) === kindOf(DEFAULTS[key]) &&
        !(SECRET_KEYS.includes(key) && value === HIDDEN),
    ),
  )
}

/**
 * 2: Wer bisher „Am Schauen“ überwachte, bekam auch laufende, pausierende und angekündigte Serien
 *    geladen, denn die Merkliste kannte dafür nur diesen einen Status. Das soll so bleiben.
 * 3: „Auf Wunschsprache warten“ war ab Werk an, und zwar ohne Ende: Gab es eine Folge nur in einer anderen Sprache,
 *    lud sie nie. Jetzt kommt die nächste aus der eigenen Reihenfolge; wer warten will, schaltet es ein.
 * 4: Gibt es eine geladene Folge später in der bevorzugten Sprache, ersetzt diese die alte. Das war ab Werk aus.
 */
function upgradeConfig(saved) {
  if (saved.configVersion >= CONFIG_VERSION) return saved
  const statuses = !(saved.configVersion >= 2) && Array.isArray(saved.watchStatuses) ? saved.watchStatuses : null
  return {
    ...saved,
    configVersion: CONFIG_VERSION,
    autoUpgradeLanguage: true,
    ...(saved.configVersion >= 3 ? {} : { waitForPreferredLanguage: false }),
    ...(statuses?.includes('watching')
      ? { watchStatuses: [...new Set([...statuses, 'ongoing', 'hiatus', 'upcoming'])] }
      : {}),
  }
}

export function createStore(dataDir, vaultOptions = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const { vault, sealer, openAuth } = openVault(dataDir, vaultOptions)
  const events = new EventEmitter()
  events.setMaxListeners(100)

  const configFile = 'config.json'
  const queueFile = 'queue.json'
  const historyFile = 'episodes-index.json'
  const merkSqliteFile = 'Sondra-Merkliste.sqlite'
  const merkMetaFile = 'merkliste-meta.json'
  const actsFile = 'wrapped-downloads.json'
  const logsFile = 'logs.jsonl'
  const cookiesFile = 'cookies.txt'

  const defaults = defaultConfig(dataDir)
  let secretsLost = false
  const readConfig = () => {
    const { geheim, ...saved } = vault.readJson(configFile, null) ?? {}
    if (!geheim) return saved
    try {
      return { ...saved, ...JSON.parse(sealer.open(configFile, Buffer.from(geheim, 'base64')).toString('utf8')) }
    } catch {
      secretsLost = true
      return saved
    }
  }
  const writeConfig = () => {
    const secrets = Object.fromEntries(SECRET_KEYS.filter((key) => config[key]).map((key) => [key, config[key]]))
    const open = Object.fromEntries(Object.entries(config).filter(([key]) => !SECRET_KEYS.includes(key)))
    vault.writeJson(configFile, { ...open, geheim: sealer.seal(configFile, JSON.stringify(secrets)).toString('base64') })
  }
  const saved = readConfig()
  let config = { ...defaults, ...upgradeConfig(saved) }

  /** Die Cookies für yt-dlp. In den Einstellungen steht nur, dass es sie gibt. */
  const getCookies = () => {
    try {
      const file = path.join(dataDir, cookiesFile)
      return config.cookiesFile && fs.existsSync(file) ? sealer.open(cookiesFile, fs.readFileSync(file)).toString('utf8') : ''
    } catch {
      return ''
    }
  }
  const writeCookies = (text) => {
    const file = path.join(dataDir, cookiesFile)
    if (text) writeAtomic(file, sealer.seal(cookiesFile, text))
    else fs.rmSync(file, { force: true })
  }
  // Bis 1.1.4 stand hier ein Pfad, und der konnte überallhin zeigen.
  if (config.cookiesFile && config.cookiesFile !== cookiesFile) {
    const before = config.cookiesFile
    config.cookiesFile = cookiesFile
    if (!getCookies()) {
      let text = ''
      try {
        text = fs.readFileSync(before, 'utf8')
      } catch {}
      if (looksLikeCookies(text)) writeCookies(text)
      else config.cookiesFile = ''
    }
  }
  if (Object.keys(saved).length > 0) writeConfig()
  fs.mkdirSync(config.tempDir, { recursive: true })

  let queue = vault.readJson(queueFile, [])
  if (!Array.isArray(queue)) queue = []
  for (const job of queue) {
    if (job.status === 'downloading' || job.status === 'uploading' || job.status === 'processing') {
      job.status = 'queued'
      job.progress = 0
      job.speedBps = 0
      job.etaSeconds = null
      job.updatedAt = Date.now()
    }
  }

  let episodeIndex = vault.readJson(historyFile, null) ?? {}
  if (!episodeIndex.downloaded || typeof episodeIndex.downloaded !== 'object') episodeIndex.downloaded = {}
  if (!episodeIndex.archived || typeof episodeIndex.archived !== 'object') episodeIndex.archived = {}
  if (!episodeIndex.skipped || typeof episodeIndex.skipped !== 'object') episodeIndex.skipped = {}

  let merkItems = []
  let merkRemoved = {}
  let merkAppState = {}
  const merkBytes = vault.read(merkSqliteFile)
  if (merkBytes?.length > 0) {
    const parsed = readSharedMerkliste(new Uint8Array(merkBytes))
    if (parsed) {
      merkItems = parsed.items
      merkRemoved = parsed.removed
      merkAppState = parsed.appState
    } else {
      vault.setAside(merkSqliteFile)
    }
  }
  const merkMeta = vault.readJson(merkMetaFile, null) ?? { lastSyncAt: 0, lastCheckAt: 0, nextCheckAt: 0 }

  let logs = vault
    .readLines(logsFile)
    .slice(-MAX_LOGS)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  const writeLogs = () => {
    try {
      vault.writeLines(logsFile, logs.map((entry) => JSON.stringify(entry)))
    } catch {}
  }

  let saveQueueTimer = null
  const flushQueue = () => {
    if (saveQueueTimer) {
      clearTimeout(saveQueueTimer)
      saveQueueTimer = null
    }
    vault.writeJson(queueFile, queue)
  }
  const scheduleSaveQueue = () => {
    if (saveQueueTimer) return
    saveQueueTimer = setTimeout(flushQueue, 250)
    saveQueueTimer.unref?.()
  }

  const saveConfig = (patch) => {
    config = { ...config, ...patch }
    if (config.tempDir) {
      try {
        fs.mkdirSync(config.tempDir, { recursive: true })
      } catch {}
    }
    writeConfig()
    events.emit('change', { type: 'config' })
    return config
  }

  const airingKey = (items) => JSON.stringify(items.map((item) => [item.id, item.title, item.status, item.airing ?? null, isLocked(item)]))

  const saveMerkliste = (items, removed = merkRemoved, appState = merkAppState) => {
    const calendarBefore = airingKey(merkItems)
    merkItems = items.map((item) => normalizeMerkItem(item))
    merkRemoved = { ...removed }
    merkAppState = { ...appState }
    const bytes = sharedSqliteBytes(merkItems, merkRemoved, merkAppState)
    vault.write(merkSqliteFile, Buffer.from(bytes))
    events.emit('change', { type: 'merkliste', count: merkItems.length })
    // Sendetage stehen auf den Serien: der Kalender zeigt sie an.
    if (airingKey(merkItems) !== calendarBefore) events.emit('change', { type: 'calendar' })
    return merkItems
  }

  const updateMerkMeta = (patch) => {
    Object.assign(merkMeta, patch)
    vault.writeJson(merkMetaFile, merkMeta)
    events.emit('change', { type: 'meta', meta: { ...merkMeta } })
  }

  const saveEpisodeIndex = () => {
    vault.writeJson(historyFile, episodeIndex)
    events.emit('change', { type: 'episodes' })
  }

  const addLog = (entry) => {
    const record = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      level: entry.level || 'info',
      category: entry.category || 'system',
      title: String(entry.title || ''),
      message: String(entry.message || ''),
      ...(entry.seriesId ? { seriesId: entry.seriesId } : {}),
      ...(entry.seriesTitle ? { seriesTitle: entry.seriesTitle } : {}),
      ...(typeof entry.season === 'number' ? { season: entry.season } : {}),
      ...(typeof entry.episode === 'number' ? { episode: entry.episode } : {}),
      ...(entry.hoster ? { hoster: entry.hoster } : {}),
      ...(Array.isArray(entry.triedHosters) ? { triedHosters: entry.triedHosters } : {}),
      ...(entry.detail ? { detail: String(entry.detail).slice(0, 600) } : {}),
    }
    logs.push(record)
    if (logs.length > MAX_LOGS) {
      logs = logs.slice(-MAX_LOGS)
      writeLogs()
    } else {
      try {
        vault.appendLine(logsFile, JSON.stringify(record))
      } catch {}
    }
    events.emit('log', record)
    return record
  }

  const removeLog = (id) => {
    const target = String(id || '')
    const before = logs.length
    logs = logs.filter((l) => l.id !== target)
    if (logs.length !== before) {
      writeLogs()
      events.emit('change', { type: 'logs-updated', id: target })
      return true
    }
    return false
  }

  const clearLogs = () => {
    logs = []
    writeLogs()
    events.emit('change', { type: 'logs-cleared' })
  }

  let batches = 0
  let batchChanged = false
  /** Zählt die Änderungen der Warteschlange. Beginnt mit der Uhrzeit, damit es nach einem Neustart weiter aufwärts geht. */
  let queueRev = Date.now()

  const setQueue = (nextQueue, immediate = false) => {
    queue = nextQueue
    if (batches > 0) {
      batchChanged = true
      return
    }
    if (immediate) flushQueue()
    else scheduleSaveQueue()
    queueRev += 1
    events.emit('queue', queue, queueRev)
  }

  /** Viele Änderungen an der Warteschlange auf einmal: ein Schreibvorgang und eine Meldung für alle. */
  const batchQueue = (work) => {
    batches += 1
    try {
      return work()
    } finally {
      batches -= 1
      if (batches === 0 && batchChanged) {
        batchChanged = false
        setQueue(queue, true)
      }
    }
  }

  const patchQueueItem = (id, patch, immediate = false) => {
    let updated = null
    queue = queue.map((item) => {
      if (item.id !== id) return item
      updated = { ...item, ...patch, updatedAt: Date.now() }
      return updated
    })
    if (batches > 0) {
      batchChanged = true
      return updated
    }
    if (immediate) flushQueue()
    else scheduleSaveQueue()
    queueRev += 1
    if (updated) events.emit('job', updated, queueRev)
    if (updated && patch.status === 'completed') noteDownload(updated)
    return updated
  }

  const episodeKey = (seriesId, season, episode) => `${seriesId}::S${season}E${episode}`

  const markEpisodeDownloaded = (seriesId, season, episode, info) => {
    const key = episodeKey(seriesId, season, episode)
    episodeIndex.downloaded[key] = {
      seriesId,
      season,
      episode,
      at: Date.now(),
      ...info,
    }
    delete episodeIndex.archived[key]
    saveEpisodeIndex()
  }

  /**
   * Übernimmt den Stand aus Google Drive in einem Rutsch. Was nur Sondra AD weiß (Sprache,
   * Hoster, lokale Kopie, Zeitpunkt), bleibt stehen; geschrieben wird nur bei Änderungen.
   */
  const syncDriveEpisodes = (entries) => {
    let changed = false
    const inSeries = new Set(entries.filter((e) => !e.archived).map((e) => episodeKey(e.seriesId, e.season, e.episode)))
    for (const { archived, seriesId, season, episode, info } of entries) {
      const key = episodeKey(seriesId, season, episode)
      if (archived && inSeries.has(key)) continue
      const bucket = archived ? episodeIndex.archived : episodeIndex.downloaded
      const other = archived ? episodeIndex.downloaded : episodeIndex.archived
      const before = bucket[key]
      const next = {
        ...(before ?? other[key] ?? {}),
        seriesId,
        season,
        episode,
        ...(archived ? { archivedAt: before?.archivedAt ?? Date.now() } : { at: before?.at ?? Date.now() }),
        ...info,
      }
      if (!other[key] && before && JSON.stringify(before) === JSON.stringify(next)) continue
      bucket[key] = next
      delete other[key]
      changed = true
    }
    if (changed) saveEpisodeIndex()
    return changed
  }

  /* Eigene Downloads für Sondra Wrapped: je Auftrag ein Eintrag, die letzten drei Jahre. */
  const actOf = (job) => ({
    id: `dl:ad:${job.id}`,
    t: job.completedAt,
    k: 'dl',
    ...(job.seriesTitle || job.title ? { s: String(job.seriesTitle || job.title).slice(0, 200) } : {}),
    ...(job.totalBytes > 0 ? { n: job.totalBytes } : {}),
  })
  const countable = (job) => job.status === 'completed' && !job.isUpgrade && typeof job.completedAt === 'number'
  const savedActs = vault.readJson(actsFile, null)
  // Beim ersten Start mit dieser Funktion zählen die noch in der Warteschlange stehenden fertigen Folgen mit.
  let downloadActs = Array.isArray(savedActs) ? savedActs : queue.filter(countable).map(actOf)
  if (!Array.isArray(savedActs) && downloadActs.length > 0) vault.writeJson(actsFile, downloadActs)

  const noteDownload = (job) => {
    if (!countable(job) || downloadActs.some((act) => act.id === `dl:ad:${job.id}`)) return
    const oldest = new Date(new Date().getFullYear() - 2, 0, 1).getTime()
    downloadActs = [...downloadActs.filter((act) => act.t >= oldest), actOf(job)]
    vault.writeJson(actsFile, downloadActs)
    events.emit('change', { type: 'download-act' })
  }

  const dropDownloadActsBefore = (at) => {
    if (!at || !downloadActs.some((act) => act.t <= at)) return
    downloadActs = downloadActs.filter((act) => act.t > at)
    vault.writeJson(actsFile, downloadActs)
  }

  const markEpisodeArchived = (seriesId, season, episode, info) => {
    const key = episodeKey(seriesId, season, episode)
    const prev = episodeIndex.downloaded[key] || {}
    episodeIndex.archived[key] = {
      ...prev,
      seriesId,
      season,
      episode,
      archivedAt: Date.now(),
      ...info,
    }
    delete episodeIndex.downloaded[key]
    saveEpisodeIndex()
  }

  const unmarkEpisode = (seriesId, season, episode) => {
    const key = episodeKey(seriesId, season, episode)
    delete episodeIndex.downloaded[key]
    delete episodeIndex.archived[key]
    saveEpisodeIndex()
  }

  /** Eine Kopie der Folge ist gelöscht, in Drive (`drive`) oder im Zielordner (`local`). Gibt es noch eine, bleibt die Folge geladen. */
  const forgetCopy = (seriesId, season, episode, where) => {
    const key = episodeKey(seriesId, season, episode)
    const archived = episodeIndex.archived[key]
    const before = archived ?? episodeIndex.downloaded[key]
    if (!before) return
    const left = { ...before, ...(where === 'local' ? { localPath: null } : { driveFileId: null, drivePath: null }) }
    const onDisk = (file) => Boolean(file) && fs.existsSync(file)
    delete episodeIndex.archived[key]
    delete episodeIndex.downloaded[key]
    if (archived && (left.driveFileId || onDisk(left.localArchivePath))) episodeIndex.archived[key] = left
    else if (left.driveFileId || left.webdavPath || onDisk(left.localPath)) episodeIndex.downloaded[key] = left
    saveEpisodeIndex()
  }

  /**
   * Nimmt Folgen nur aus der Anzeige des Verlaufs. Geladen bleiben sie: Vergäße Sondra AD das, lüde es alles noch einmal
   * und hielte die eigenen Dateien beim Aufräumen für fremde.
   */
  const clearDownloadHistory = (keys = Object.keys(episodeIndex.downloaded)) => {
    const shown = keys.filter((key) => episodeIndex.downloaded[key] && !episodeIndex.downloaded[key].hidden)
    if (shown.length === 0) return
    for (const key of shown) episodeIndex.downloaded[key] = { ...episodeIndex.downloaded[key], hidden: true }
    saveEpisodeIndex()
  }

  const hasEpisode = (seriesId, season, episode) => {
    const key = episodeKey(seriesId, season, episode)
    return Boolean(episodeIndex.downloaded[key] || episodeIndex.archived[key])
  }

  /** Folgen, deren Download von Hand abgebrochen wurde: Die Automatik reiht sie nicht wieder ein. */
  const skipEpisodes = (episodes, on = true) => {
    const keys = episodes.map(({ seriesId, season, episode }) => episodeKey(seriesId, season, episode)).filter((key) => Boolean(episodeIndex.skipped[key]) !== on)
    if (keys.length === 0) return
    for (const key of keys) {
      if (on) episodeIndex.skipped[key] = Date.now()
      else delete episodeIndex.skipped[key]
    }
    saveEpisodeIndex()
  }

  /** „Jetzt prüfen“ bei einer Serie holt auch zurück, was dort abgebrochen wurde. */
  const clearSkipped = (seriesId) => {
    const before = Object.keys(episodeIndex.skipped)
    const kept = before.filter((key) => !key.startsWith(`${seriesId}::`))
    if (kept.length === before.length) return
    episodeIndex.skipped = Object.fromEntries(kept.map((key) => [key, episodeIndex.skipped[key]]))
    saveEpisodeIndex()
  }

  flushQueue()
  vault.onLost((name) =>
    addLog({
      category: 'system',
      level: 'warn',
      title: 'Datei beschädigt',
      message: `${name} ließ sich nicht lesen und liegt jetzt im Ordner „Unlesbar“ bei den Daten. Sondra AD hat an dieser Stelle neu angefangen.`,
    }),
  )
  if (secretsLost) {
    addLog({
      category: 'system',
      level: 'warn',
      title: 'Zugangsdaten bitte neu eingeben',
      message: 'Passwörter und Schlüssel sind an den PC gebunden, an dem Sie sie eingegeben haben. Hier lassen sie sich nicht öffnen.',
    })
  }

  return {
    dataDir,
    vault,
    sealer,
    openAuth,
    events,
    getCookies,
    renewCookies: writeCookies,
    /** Leerer Text nimmt die Cookies weg. */
    setCookies: (text) => {
      writeCookies(text)
      return saveConfig({ cookiesFile: text ? cookiesFile : '' })
    },
    getConfig: () => ({ ...config }),
    saveConfig,
    getQueue: () => queue.map((item) => ({ ...item })),
    /** Die Warteschlange für eine Antwort, samt ihrem Stand: Die Oberfläche erkennt daran, ob sie schon weiter ist. */
    queueNow: () => ({ queue, queueRev }),
    setQueue,
    batchQueue,
    patchQueueItem,
    flushQueue,
    getMerkItems: () => merkItems.map((item) => ({ ...item })),
    getMerkRemoved: () => ({ ...merkRemoved }),
    getMerkAppState: () => ({ ...merkAppState }),
    getMerkSqliteBytes: () => sharedSqliteBytes(merkItems, merkRemoved, merkAppState),
    saveMerkliste,
    getMerkMeta: () => ({ ...merkMeta }),
    updateMerkMeta,
    getLogs: (limit = 500) => logs.slice(-limit).reverse(),
    getAllLogs: () => [...logs],
    addLog,
    removeLog,
    clearLogs,
    getEpisodeIndex: () => ({
      downloaded: { ...episodeIndex.downloaded },
      archived: { ...episodeIndex.archived },
    }),
    markEpisodeDownloaded,
    markEpisodeArchived,
    syncDriveEpisodes,
    getDownloadActs: () => [...downloadActs],
    dropDownloadActsBefore,
    unmarkEpisode,
    forgetCopy,
    clearDownloadHistory,
    skipEpisodes,
    clearSkipped,
    isSkipped: (seriesId, season, episode) => Boolean(episodeIndex.skipped[episodeKey(seriesId, season, episode)]),
    hasEpisode,
    episodeKey,
  }
}
