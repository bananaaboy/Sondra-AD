import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { isLocked, normalizeMerkItem, readSharedMerkliste, sharedSqliteBytes } from '../shared/merklisteMerge.mjs'

const MAX_LOGS = 3000
/** Seit 1.1.1 kennt die Merkliste auch „Laufend“, „Hiatus“ und „Angekündigt“ (Fassung 2 der Einstellungen). */
const CONFIG_VERSION = 3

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
    autoUpgradeLanguage: false,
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

/**
 * 2: Wer bisher „Am Schauen“ überwachte, bekam auch laufende, pausierende und angekündigte Serien
 *    geladen, denn die Merkliste kannte dafür nur diesen einen Status. Das soll so bleiben.
 * 3: „Auf Wunschsprache warten“ war ab Werk an, und zwar ohne Ende: Gab es eine Folge nur in einer anderen Sprache,
 *    lud sie nie. Jetzt kommt die nächste aus der eigenen Reihenfolge; wer warten will, schaltet es ein.
 */
function upgradeConfig(saved) {
  if (saved.configVersion >= CONFIG_VERSION) return saved
  const statuses = !(saved.configVersion >= 2) && Array.isArray(saved.watchStatuses) ? saved.watchStatuses : null
  return {
    ...saved,
    configVersion: CONFIG_VERSION,
    waitForPreferredLanguage: false,
    ...(statuses?.includes('watching')
      ? { watchStatuses: [...new Set([...statuses, 'ongoing', 'hiatus', 'upcoming'])] }
      : {}),
  }
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true })
  const events = new EventEmitter()
  events.setMaxListeners(100)

  const configFile = path.join(dataDir, 'config.json')
  const queueFile = path.join(dataDir, 'queue.json')
  const historyFile = path.join(dataDir, 'episodes-index.json')
  const merkSqliteFile = path.join(dataDir, 'Sondra-Merkliste.sqlite')
  const merkMetaFile = path.join(dataDir, 'merkliste-meta.json')
  const actsFile = path.join(dataDir, 'wrapped-downloads.json')
  const logsFile = path.join(dataDir, 'logs.jsonl')

  const defaults = defaultConfig(dataDir)
  let config = { ...defaults, ...upgradeConfig(readJsonSafe(configFile, {})) }
  fs.mkdirSync(config.tempDir, { recursive: true })

  let queue = Array.isArray(readJsonSafe(queueFile, [])) ? readJsonSafe(queueFile, []) : []
  for (const job of queue) {
    if (job.status === 'downloading' || job.status === 'uploading' || job.status === 'processing') {
      job.status = 'queued'
      job.progress = 0
      job.speedBps = 0
      job.etaSeconds = null
      job.updatedAt = Date.now()
    }
  }

  let episodeIndex = readJsonSafe(historyFile, { downloaded: {}, archived: {} })
  if (!episodeIndex.downloaded || typeof episodeIndex.downloaded !== 'object') episodeIndex.downloaded = {}
  if (!episodeIndex.archived || typeof episodeIndex.archived !== 'object') episodeIndex.archived = {}
  if (!episodeIndex.skipped || typeof episodeIndex.skipped !== 'object') episodeIndex.skipped = {}

  let merkItems = []
  let merkRemoved = {}
  let merkAppState = {}
  if (fs.existsSync(merkSqliteFile)) {
    const parsed = readSharedMerkliste(new Uint8Array(fs.readFileSync(merkSqliteFile)))
    if (parsed) {
      merkItems = parsed.items
      merkRemoved = parsed.removed
      merkAppState = parsed.appState
    }
  }
  const merkMeta = readJsonSafe(merkMetaFile, { lastSyncAt: 0, lastCheckAt: 0, nextCheckAt: 0 })

  let logs = []
  if (fs.existsSync(logsFile)) {
    try {
      const lines = fs.readFileSync(logsFile, 'utf8').split('\n').filter(Boolean)
      logs = lines
        .slice(-MAX_LOGS)
        .map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      logs = []
    }
  }

  let saveQueueTimer = null
  const flushQueue = () => {
    if (saveQueueTimer) {
      clearTimeout(saveQueueTimer)
      saveQueueTimer = null
    }
    writeAtomic(queueFile, JSON.stringify(queue, null, 2))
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
    writeAtomic(configFile, JSON.stringify(config, null, 2))
    events.emit('change', { type: 'config', config })
    return config
  }

  const airingKey = (items) => JSON.stringify(items.map((item) => [item.id, item.title, item.status, item.airing ?? null, isLocked(item)]))

  const saveMerkliste = (items, removed = merkRemoved, appState = merkAppState) => {
    const calendarBefore = airingKey(merkItems)
    merkItems = items.map((item) => normalizeMerkItem(item))
    merkRemoved = { ...removed }
    merkAppState = { ...appState }
    const bytes = sharedSqliteBytes(merkItems, merkRemoved, merkAppState)
    writeAtomic(merkSqliteFile, Buffer.from(bytes))
    events.emit('change', { type: 'merkliste', count: merkItems.length })
    // Sendetage stehen auf den Serien: der Kalender zeigt sie an.
    if (airingKey(merkItems) !== calendarBefore) events.emit('change', { type: 'calendar' })
    return merkItems
  }

  const updateMerkMeta = (patch) => {
    Object.assign(merkMeta, patch)
    writeAtomic(merkMetaFile, JSON.stringify(merkMeta, null, 2))
    events.emit('change', { type: 'meta', meta: { ...merkMeta } })
  }

  const saveEpisodeIndex = () => {
    writeAtomic(historyFile, JSON.stringify(episodeIndex, null, 2))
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
      try {
        writeAtomic(logsFile, logs.map((l) => JSON.stringify(l)).join('\n') + '\n')
      } catch {}
    } else {
      try {
        fs.appendFileSync(logsFile, JSON.stringify(record) + '\n')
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
      try {
        writeAtomic(logsFile, logs.length > 0 ? logs.map((l) => JSON.stringify(l)).join('\n') + '\n' : '')
      } catch {}
      events.emit('change', { type: 'logs-updated', id: target })
      return true
    }
    return false
  }

  const clearLogs = () => {
    logs = []
    writeAtomic(logsFile, '')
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
  const savedActs = readJsonSafe(actsFile, null)
  // Beim ersten Start mit dieser Funktion zählen die noch in der Warteschlange stehenden fertigen Folgen mit.
  let downloadActs = Array.isArray(savedActs) ? savedActs : queue.filter(countable).map(actOf)
  if (!Array.isArray(savedActs) && downloadActs.length > 0) writeAtomic(actsFile, JSON.stringify(downloadActs))

  const noteDownload = (job) => {
    if (!countable(job) || downloadActs.some((act) => act.id === `dl:ad:${job.id}`)) return
    const oldest = new Date(new Date().getFullYear() - 2, 0, 1).getTime()
    downloadActs = [...downloadActs.filter((act) => act.t >= oldest), actOf(job)]
    writeAtomic(actsFile, JSON.stringify(downloadActs))
    events.emit('change', { type: 'download-act' })
  }

  const dropDownloadActsBefore = (at) => {
    if (!at || !downloadActs.some((act) => act.t <= at)) return
    downloadActs = downloadActs.filter((act) => act.t > at)
    writeAtomic(actsFile, JSON.stringify(downloadActs))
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

  return {
    dataDir,
    events,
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
