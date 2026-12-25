import fs from 'node:fs'
import path from 'node:path'
import { resolveYoutube, verify, youtubeId } from '../api/_shared.js'
import {
  aniworldLanguageList,
  extractDirectMedia,
  is9AnimeUrl,
  isAnimeKaizenUrl,
  isAniworldSeasonUrl,
  isAniworldUrl,
  isBilibiliUrl,
  isGoogleDriveUrl,
  isHosterUrl,
  isMvflixUrl,
  isPodcastOrRssUrl,
  isSpotifyUrl,
} from '../api/extractors.js'
import {
  aniworldSeriesPath,
  folderMatchKey,
  hintProperties,
  isArchivedInSondra,
  localSeriesFolderName,
  maskLocked,
  seasonFolderName,
  seasonNumberFromFolderName,
} from '../shared/merklisteMerge.mjs'
import { extensionForKind, isFragmentedMp4, isNonMediaKind, sniffMediaFile } from './mediaCheck.mjs'
import { resolveBindIpv4 } from './mediaTools.mjs'
import { dispatchPushNotifications } from './pushNotify.mjs'
import { hosterMiss, isSiteTrouble, MISS_TITLES, missText, reasonOf, siteOf, waitFor } from './reasons.mjs'
import { createSpeedLimit, downloadToFile } from './transfer.mjs'
import { deleteWebdavFile, uploadFileToWebdav } from './webdavClient.mjs'

function parseMinutesOfDay(timeStr) {
  const m = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 60 + min
}

export function isInsideTimeWindow(startStr, endStr, nowMs = Date.now()) {
  const start = parseMinutesOfDay(startStr)
  const end = parseMinutesOfDay(endStr)
  if (start === null || end === null || start === end) return true
  const d = new Date(nowMs)
  const cur = d.getHours() * 60 + d.getMinutes()
  if (start < end) {
    return cur >= start && cur < end
  }
  return cur >= start || cur < end
}

export function resolveEffectiveBandwidthKbps(cfg, nowMs = Date.now()) {
  const baseLimit = Math.max(0, Number(cfg?.maxBandwidthKbps) || 0)
  if (!cfg?.downloadWindowEnabled) {
    return { allowed: true, maxBandwidthKbps: baseLimit, inWindow: true }
  }
  const inWindow = isInsideTimeWindow(cfg.downloadWindowStart, cfg.downloadWindowEnd, nowMs)
  if (inWindow) {
    return { allowed: true, maxBandwidthKbps: baseLimit, inWindow: true }
  }
  if (cfg.downloadWindowMode === 'pause_outside') {
    return { allowed: false, maxBandwidthKbps: 0, inWindow: false }
  }
  const dayLimit = Math.max(50, Number(cfg.daytimeMaxBandwidthKbps) || 1500)
  return { allowed: true, maxBandwidthKbps: dayLimit, inWindow: false }
}

export function getLocalFreeBytes(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true })
    const st = fs.statfsSync(dirPath)
    if (Number(st.blocks) <= 0 || Number(st.bsize) <= 0) return null
    const avail = st.bavail ?? st.bfree
    return Number(avail) * Number(st.bsize)
  } catch {
    return null
  }
}

export function getSeriesUsedBytes(store, seriesId) {
  if (!seriesId) return 0
  const idx = store.getEpisodeIndex()?.downloaded || {}
  let total = 0
  for (const rec of Object.values(idx)) {
    if (rec && rec.seriesId === seriesId && typeof rec.sizeBytes === 'number') {
      total += rec.sizeBytes
    }
  }
  return total
}

function seriesSlugOf(rawUrl) {
  return aniworldSeriesPath(rawUrl)?.slug.toLowerCase() ?? null
}

/**
 * Sucht unter `baseDir` einen bereits vorhandenen Ordner mit gleichem Namen
 * (unabhängig von Groß-/Kleinschreibung und Sonderzeichen) und gibt dessen Namen zurück.
 */
function findExistingLocalDir(baseDir, wantedName, matcher) {
  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true }).filter((e) => e.isDirectory())
    const exact = entries.find((e) => e.name === wantedName)
    if (exact) return exact.name
    const hit = entries.find((e) => matcher(e.name))
    return hit ? hit.name : null
  } catch {
    return null
  }
}

function resolveLocalSeasonDir(baseDir, seriesTitle, season, scheme) {
  const wantedSeries = localSeriesFolderName(seriesTitle)
  const key = folderMatchKey(wantedSeries)
  const seriesName =
    findExistingLocalDir(baseDir, wantedSeries, (n) => Boolean(key) && folderMatchKey(n) === key) || wantedSeries
  const seriesDir = path.join(baseDir, seriesName)
  const wantedSeason = localSeasonDirName(season, scheme)
  const seasonNum = Number(season)
  const seasonName =
    findExistingLocalDir(seriesDir, wantedSeason, (n) => seasonNumberFromFolderName(n) === seasonNum) || wantedSeason
  return { dir: path.join(seriesDir, seasonName), segments: [seriesName, seasonName] }
}

function localSeasonDirName(season, scheme) {
  if (scheme === 'jellyfin') {
    if (Number(season) === 0) return 'Specials'
    return `Season ${String(season).padStart(2, '0')}`
  }
  return seasonFolderName(season)
}

function sanitizeFileName(raw) {
  return (
    String(raw || 'Episode')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160) || 'Episode'
  )
}

export function formatEpisodeTag(season, episode) {
  if (Number(season) === 0) return `Film ${episode}`
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
}

/** Wie ein Auftrag im Protokoll und in Meldungen heißt: „Orion S02E03“; ohne Serie oder für eine ganze Staffel sein Titel. */
const nameOf = (job) =>
  job.seriesTitle && !isAniworldSeasonUrl(job.url) ? `${job.seriesTitle} ${formatEpisodeTag(job.season ?? 1, job.episode ?? 1)}` : job.title

function mimeForExt(ext, mode) {
  const clean = String(ext || '').toLowerCase().replace(/^\./, '')
  const map = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    ts: 'video/mp2t',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    flac: 'audio/flac',
    opus: 'audio/ogg',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
  }
  return map[clean] || (mode === 'audio' ? 'audio/mp4' : 'video/mp4')
}

export function computeRetryDelayMs(attempt, baseMinutes = 5) {
  const baseMs = Math.max(0.1, Number(baseMinutes) || 5) * 60_000
  const mult = Math.pow(3, Math.max(0, attempt - 1))
  return Math.min(12 * 60 * 60_000, Math.round(baseMs * mult))
}

const OPEN_STATUSES = ['queued', 'downloading', 'uploading', 'retrying', 'waiting_language']
const CANCELLED = { status: 'cancelled', speedBps: 0, etaSeconds: null, nextRetryAt: null, reason: null, error: 'Von Hand abgebrochen' }

/** So oft darf eine Seite eine Folge abstreiten, die sie eben noch selbst genannt hat, bevor Sondra AD aufgibt. */
const DENIALS = 3

/** Angefangenes vom letzten Mal: Nach einem Stromausfall oder harten Beenden lägen die halben Dateien sonst für immer da. */
function clearLeftovers(tempDir) {
  try {
    for (const name of fs.readdirSync(tempDir)) {
      if (/^(?:job-\d+-[a-z0-9]+|reparatur-.+|arch-\d+)$/.test(name)) fs.rmSync(path.join(tempDir, name), { recursive: true, force: true })
    }
  } catch {}
}

export function createDownloaderWorker({ store, driveAuth, driveService, mediaTools, onNotify = null }) {
  clearLeftovers(store.getConfig().tempDir)
  const activeControllers = new Map()
  const speedLimit = createSpeedLimit(() => resolveEffectiveBandwidthKbps(store.getConfig()).maxBandwidthKbps)
  let pumping = false
  let pumpAgain = false
  let stopping = false
  let holding = false
  let onQueueIdle = null
  let lastLowSpaceLogAt = 0
  const budgetLogAt = new Map()
  /** Seiten, die zuletzt nicht antworteten oder ablehnten: `{ reason, count, at, logged }`. */
  const troubledSites = new Map()
  const siteLoggedAt = new Map()

  function effectiveSettingsForJob(job) {
    const cfg = store.getConfig()
    const override = (job.seriesId && cfg.seriesOverrides?.[job.seriesId]) || {}
    // Eine Serien-Regel in Sondra AD sticht die in der Merkliste gespeicherte Sprache;
    // nur ein gezieltes Sprach-Upgrade oder ein von Hand gestarteter Auftrag mit eigener
    // Sprachwahl hat Vorrang.
    const language =
      job.isUpgrade || (job.manualForce && job.language)
        ? job.language || override.language || cfg.language || 'auto'
        : override.language || job.language || cfg.language || 'auto'
    return {
      ...cfg,
      language,
      mode: override.mode || job.mode || cfg.mode || 'video',
      videoPref: override.videoPref || job.videoPref || cfg.videoPref || 'best',
      audioPref: override.audioPref || job.audioPref || cfg.audioPref || 'high',
      audioFormat: override.audioFormat || job.audioFormat || cfg.audioFormat || 'original',
    }
  }

  /**
   * Stellt sicher, dass am Ende eine abspielbare Datei hochgeladen wird:
   * - HTML-Fehlerseiten, m3u8-Listen und leere Dateien werden abgelehnt (→ nächster Hoster),
   * - MPEG-TS (HLS) und fragmentiertes MP4 werden mit FFmpeg verlustfrei in ein normales MP4
   *   mit vorgezogenem Index umgepackt, das Drive, Browser und Windows-Player direkt abspielen,
   * - stimmt die Dateiendung nicht zum Inhalt, wird sie korrigiert.
   * Gibt den (ggf. neuen) Pfad zurück.
   */
  async function ensurePlayableMedia(filePath, { mode = 'video', signal } = {}) {
    const kind = sniffMediaFile(filePath)
    if (isNonMediaKind(kind)) {
      try {
        fs.rmSync(filePath, { force: true })
      } catch {}
      const what =
        kind === 'html'
          ? 'eine Webseite'
          : kind === 'playlist'
            ? 'nur eine Wiedergabeliste'
            : kind === 'empty'
              ? 'eine leere Datei'
              : 'Text'
      throw new Error(`Hoster lieferte ${what} statt einer Videodatei.`)
    }

    const ext = path.extname(filePath).replace(/^\./, '').toLowerCase()
    const base = filePath.slice(0, filePath.length - path.extname(filePath).length)
    const wantsMp4Remux =
      mode !== 'audio' && (kind === 'ts' || (kind === 'mp4' && isFragmentedMp4(filePath)))

    if (wantsMp4Remux && mediaTools.findFfmpeg()) {
      const target = `${base}${ext === 'mp4' ? '.remux' : ''}.mp4`
      const ok = await mediaTools.remuxToMp4({ inputFile: filePath, outputFile: target, signal })
      if (ok && sniffMediaFile(target) === 'mp4') {
        if (target !== filePath) {
          try {
            fs.rmSync(filePath, { force: true })
          } catch {}
        }
        const finalPath = `${base}.mp4`
        if (target !== finalPath) fs.renameSync(target, finalPath)
        return finalPath
      }
      try {
        fs.rmSync(target, { force: true })
      } catch {}
      if (signal?.aborted) throw new Error('Abgebrochen')
      store.addLog({
        category: 'download',
        level: 'warn',
        title: 'Umwandlung in MP4 fehlgeschlagen',
        message: `${path.basename(filePath)} konnte nicht in ein normales MP4 umgepackt werden und wird im Originalformat gespeichert.`,
      })
    } else if (kind === 'ts' && mode !== 'audio') {
      store.addLog({
        category: 'download',
        level: 'warn',
        title: 'FFmpeg fehlt — Folge bleibt im TS-Format',
        message: `${path.basename(filePath)} ist ein HLS-Mitschnitt (MPEG-TS). Ohne FFmpeg kann Sondra AD ihn nicht in MP4 umpacken; Google Drive und Browser spielen .ts-Dateien meist nicht ab. Bitte FFmpeg installieren.`,
      })
    }

    const wantedExt = extensionForKind(kind)
    const audioContainer = ['mp3', 'aac', 'flac', 'ogg', 'wav'].includes(kind)
    if (wantedExt && wantedExt !== ext && !(audioContainer && mode === 'audio' && ext)) {
      const renamed = `${base}.${wantedExt}`
      fs.renameSync(filePath, renamed)
      return renamed
    }
    return filePath
  }

  /** „Nur Ton“: nimmt den Ton aus der geladenen Folge. Eine Tondatei im gewünschten Format bleibt, wie sie ist. */
  async function keepOnlyAudio(filePath, audioFormat, signal) {
    const kind = sniffMediaFile(filePath)
    if (isNonMediaKind(kind)) return filePath
    const base = filePath.slice(0, filePath.length - path.extname(filePath).length)
    const isSound = ['mp3', 'aac', 'flac', 'ogg', 'wav'].includes(kind)
    const rename = (from, to) => {
      if (from !== to) fs.renameSync(from, to)
      return to
    }
    if (isSound && (audioFormat === 'original' || audioFormat === kind)) return rename(filePath, `${base}.${kind}`)
    const ext = audioFormat === 'original' ? 'm4a' : audioFormat
    const target = `${base}.ton.${ext}`
    if (!(await mediaTools.extractAudio({ inputFile: filePath, outputFile: target, audioFormat, signal }))) return filePath
    fs.rmSync(filePath, { force: true })
    return rename(target, `${base}.${ext}`)
  }

  function isDirectSupportedUrl(target) {
    return (
      isAniworldUrl(target) ||
      isHosterUrl(target) ||
      isPodcastOrRssUrl(target) ||
      isBilibiliUrl(target) ||
      isSpotifyUrl(target) ||
      isMvflixUrl(target) ||
      is9AnimeUrl(target) ||
      isAnimeKaizenUrl(target) ||
      isGoogleDriveUrl(target)
    )
  }

  /** Meldungen sieht jeder, der auf den Bildschirm oder das Handy schaut: Gesperrte Serien bleiben ungenannt. */
  async function sendNotification(rawTitle, rawMessage, level = 'info') {
    const cfg = store.getConfig()
    const items = store.getMerkItems()
    const title = maskLocked(rawTitle, items)
    const body = maskLocked(rawMessage, items)
    if (cfg.desktopNotifications && onNotify) {
      try {
        onNotify({ title, body })
      } catch {}
    }
    await dispatchPushNotifications(cfg, { title, body, level }).catch(() => {})
  }

  /**
   * Ordnet einen Auftrag der passenden Serie aus der Merkliste zu, damit die Folge im
   * bestehenden Serienordner landet – auch wenn der Link manuell eingeworfen wurde und
   * der Titel nur aus der Adresse abgeleitet ist („Frieren Beyond Journeys End“ statt
   * „Frieren: Beyond Journey's End“).
   */
  function withSeriesIdentity(job) {
    const items = store.getMerkItems()
    if (job.seriesId) {
      const item = items.find((i) => i.id === job.seriesId)
      return item?.title && item.title !== job.seriesTitle ? { ...job, seriesTitle: item.title } : job
    }
    if (typeof job.season !== 'number' || typeof job.episode !== 'number') return job
    const slug = seriesSlugOf(job.url)
    const key = job.seriesTitle ? folderMatchKey(job.seriesTitle) : ''
    const match =
      (slug && items.find((i) => seriesSlugOf(i.url) === slug)) ||
      (key && items.find((i) => i.title && folderMatchKey(i.title) === key)) ||
      null
    return match ? { ...job, seriesId: match.id, seriesTitle: match.title || job.seriesTitle } : job
  }

  /**
   * Ob eine Seite gerade überhaupt antwortet; der Planer sagt es hier genauso wie der Arbeiter. Ging es zweimal
   * hintereinander nicht, liegt es an der Seite und nicht an der einen Folge: Das steht dann einmal im Protokoll, und
   * bis sie wieder antwortet, fragt kaum jemand nach.
   */
  function noteSite(address, reason) {
    const site = siteOf(address)
    const before = troubledSites.get(site)
    if (isSiteTrouble(reason)) {
      const trouble = { reason, count: (before?.count ?? 0) + 1, at: Date.now(), logged: before?.logged ?? false }
      troubledSites.set(site, trouble)
      if (trouble.count !== 2 || Date.now() - (siteLoggedAt.get(site) ?? 0) < 60 * 60_000) return
      trouble.logged = true
      siteLoggedAt.set(site, Date.now())
      store.addLog({
        category: 'sync',
        level: 'warn',
        title: `${MISS_TITLES[reason]}: ${site}`,
        message: `${missText(reason, new URL(address).origin)} Sondra AD sieht von selbst wieder nach und holt dann nach, was fehlt.`,
      })
      return
    }
    if (!before) return
    troubledSites.delete(site)
    if (before.count < 2) return
    // Sie antwortet wieder: Was nur auf sie gewartet hat, kommt gleich dran.
    for (const job of store.getQueue()) {
      if (job.status === 'retrying' && isSiteTrouble(job.reason) && siteOf(job.url) === site) store.patchQueueItem(job.id, { nextRetryAt: Date.now() })
    }
    if (before.logged) {
      store.addLog({ category: 'sync', title: `Wieder da: ${site}`, message: 'Die Seite antwortet wieder. Was auf sie gewartet hat, kommt jetzt dran.' })
    }
    void pumpQueue()
  }

  /** Solange eine Seite nicht antwortet, fragt niemand weiter: 25 wartende Folgen klopften sonst 25-mal an. */
  function restingSite(address) {
    const trouble = troubledSites.get(siteOf(address))
    return trouble && trouble.count >= 2 && Date.now() - trouble.at < waitFor(trouble.reason) / 2 ? trouble : null
  }

  /** Von Hand gestartet oder wieder online: Jede Seite wird noch einmal gefragt. Ob sie zuletzt schwieg, bleibt gemerkt. */
  const askSitesAgain = () => {
    for (const trouble of troubledSites.values()) trouble.at = 0
  }

  /** Die Verbindung ist wieder da: Alles, was auf einen neuen Versuch wartet, sofort noch einmal. */
  function retryWaiting() {
    askSitesAgain()
    const waiting = store.getQueue().filter((job) => job.status === 'retrying')
    for (const job of waiting) store.patchQueueItem(job.id, { status: 'queued', nextRetryAt: null })
    if (waiting.length > 0) void pumpQueue()
  }

  /**
   * Es gibt gerade kein Video, und der Grund ist bekannt. Das ist kein Fehlversuch: Der Auftrag wartet und sieht wieder
   * nach, erst bald, dann seltener. Aufgegeben wird nur, was die Seite nicht kennt – eine von Hand eingeworfene Adresse
   * sofort; eine Folge, die die Seite in ihrer Liste führt, erst nach dem dritten Mal.
   */
  async function settleMiss(job, { reason, text, settings, tried = [], detail = '' }) {
    const again = job.reason === reason
    const times = again ? (job.blockedCount || 0) + 1 : 1
    const gone = reason === 'not-there' && (job.manualForce || times >= DENIALS)
    if (gone && job.isUpgrade) {
      // Die geladene Folge bleibt, wie sie ist; nur die bessere Fassung kommt nicht.
      store.setQueue(store.getQueue().filter((q) => q.id !== job.id), true)
      return
    }
    const waitMs = waitFor(reason, times)
    store.patchQueueItem(
      job.id,
      {
        status: gone ? 'failed' : 'retrying',
        reason,
        blockedCount: times,
        nextRetryAt: gone ? null : Date.now() + waitMs,
        progress: 0,
        speedBps: 0,
        etaSeconds: null,
        activeHoster: null,
        triedHosters: tried,
        error: text,
      },
      true,
    )
    // Ins Protokoll und aufs Handy nur, was neu ist, sonst stünde es dort bei jedem Nachsehen. Liegt es an AniWorld oder
    // SerienStream selbst, steht es dort einmal für alle (`noteSite`).
    if ((isSiteTrouble(reason) && isAniworldUrl(job.url)) || (again && !(gone && times === DENIALS))) return
    store.addLog({
      category: 'retry',
      level: gone ? 'error' : 'warn',
      title: `${MISS_TITLES[reason] ?? 'Kein Video'}: ${nameOf(job)}`,
      message: `${text}${gone ? '' : ` Sondra AD sieht von selbst wieder nach, erst nach ${Math.round(waitMs / 60_000)} Minuten, dann seltener.`}`,
      seriesId: job.seriesId,
      seriesTitle: job.seriesTitle,
      season: job.season,
      episode: job.episode,
      ...(tried.length > 0 ? { triedHosters: tried } : {}),
      ...(detail ? { detail } : {}),
    })
    if (gone && settings.notifyOnFailure) await sendNotification(`Nicht gefunden: ${nameOf(job)}`, text, 'error')
  }

  async function executeSingleJob(rawJob) {
    let job = rawJob
    try {
      job = withSeriesIdentity(rawJob)
      // Ein Auftrag für eine ganze Staffel ist keine Folge: Mit der Serie daran zählte er als deren erste.
      if (!isAniworldSeasonUrl(job.url) && (job.seriesId !== rawJob.seriesId || job.seriesTitle !== rawJob.seriesTitle)) {
        store.patchQueueItem(job.id, { seriesId: job.seriesId, seriesTitle: job.seriesTitle })
      }
    } catch {
      job = rawJob
    }
    const controller = new AbortController()
    activeControllers.set(job.id, controller)
    const settings = effectiveSettingsForJob(job)
    const localAddress = resolveBindIpv4(settings.bindAddress)
    const stageDir = path.join(settings.tempDir, job.id)

    const triedHosters = []
    /** Was yt-dlp dazu sagte, fürs Protokoll. */
    const said = []
    const noteYtdlp = (who, failure) => said.push(`${who}: ${failure?.message ?? failure}`)
    const ytdlpDetail = () => (said.length > 0 ? `yt-dlp meldet: ${said.join(' · ')}` : '')
    let usedHoster = null
    let downloadedPath = null
    let finalFileName = null
    let resolvedLanguage = settings.language !== 'auto' ? settings.language : null

    try {
      const resting = isAniworldUrl(job.url) ? restingSite(job.url) : null
      // Von Hand gestartet, wird noch einmal gefragt – außer die Seite hat auch danach schon nicht geantwortet.
      if (resting && !(job.manualForce && job.updatedAt > resting.at)) {
        await settleMiss(job, { reason: resting.reason, text: missText(resting.reason, job.url), settings })
        return
      }
      fs.mkdirSync(stageDir, { recursive: true })
      // `job` behält den alten Grund: Bleibt es dabei, steht er nicht noch einmal im Protokoll.
      store.patchQueueItem(
        job.id,
        {
          status: 'downloading',
          progress: 0,
          speedBps: 0,
          etaSeconds: null,
          error: null,
          reason: null,
          startedAt: Date.now(),
        },
        true,
      )

      const maxHeight =
        settings.videoPref === '1080p'
          ? 1080
          : settings.videoPref === '720p'
            ? 720
            : settings.videoPref === '480p'
              ? 480
              : settings.videoPref === '360p'
                ? 360
                : 0

      // Eine bessere Sprachfassung ersetzt die alte Datei: Da zählt nur genau diese Fassung.
      const shouldStrictWaitLanguage =
        settings.language !== 'auto' &&
        (job.isUpgrade ||
          (settings.waitForPreferredLanguage &&
            (settings.languageWaitFallbackHours <= 0 ||
              Date.now() - (job.createdAt || Date.now()) < settings.languageWaitFallbackHours * 3600_000)))

      const effectiveBw = resolveEffectiveBandwidthKbps(settings)
      const onProgress = (p) =>
        store.patchQueueItem(job.id, {
          progress: p.pct,
          loadedBytes: p.loaded,
          totalBytes: p.total,
          speedBps: p.speedBps,
          etaSeconds: p.etaSeconds,
        })
      const loadFile = (url, destFile, referer) =>
        downloadToFile(url, destFile, { referer, localAddress, limit: speedLimit, maxHeight, onProgress, signal: controller.signal })

      const resolveYtdlp = async () => {
        if (typeof mediaTools.ensureYtdlp === 'function') {
          return mediaTools.ensureYtdlp({ autoInstall: true }).catch(() => null)
        }
        if (typeof mediaTools.locateYtdlp === 'function') {
          return mediaTools.locateYtdlp().catch(() => null)
        }
        return null
      }

      if (isDirectSupportedUrl(job.url)) {
        const effectiveHosterPriority = job.preferredHoster
          ? [
              String(job.preferredHoster).toLowerCase(),
              ...(Array.isArray(settings.hosterPriority) ? settings.hosterPriority : []).filter(
                (h) => String(h).toLowerCase() !== String(job.preferredHoster).toLowerCase(),
              ),
            ]
          : settings.hosterPriority

        const report = {}
        const extracted = await extractDirectMedia(job.url, {
          report,
          localAddress,
          language: settings.language,
          languagePriority: settings.language === 'auto' ? settings.languagePriority : undefined,
          hosterPriority: effectiveHosterPriority,
          maxMirrors: 6,
          strictLanguage: shouldStrictWaitLanguage,
          reportBlocked: true,
          signal: controller.signal,
        })
        if (controller.signal.aborted) throw new Error('Abgebrochen')
        const onSeriesSite = isAniworldUrl(job.url)
        if (onSeriesSite) {
          const reason = reasonOf(report)
          noteSite(job.url, extracted ? null : reason)
          if (!extracted) {
            await settleMiss(job, { reason, text: missText(reason, job.url), settings })
            return
          }
        }
        if (!resolvedLanguage && extracted?.selectedLanguage) {
          resolvedLanguage = extracted.selectedLanguage
        }
        if (job.unnamed && extracted?.title) {
          job = { ...job, title: String(extracted.title), unnamed: false }
          store.patchQueueItem(job.id, { title: job.title, unnamed: false })
        }

        if (extracted?.isPlaylist && Array.isArray(extracted.items) && extracted.items.length > 0) {
          // Der Auftrag für die Sammlung geht zuerst: Er zählt als Folge 1 und hielte sonst die echte auf.
          store.setQueue(store.getQueue().filter((q) => q.id !== job.id), true)
          const entries = extracted.items
            .map((ep, i) => ({
              url: ep?.url,
              title: ep?.title || `${extracted.title || job.title} - ${i + 1}`,
              seriesId: job.seriesId || null,
              seriesTitle: job.seriesId
                ? job.seriesTitle || extracted.seriesTitle || extracted.title || null
                : extracted.seriesTitle || job.seriesTitle || extracted.title || null,
              season: typeof ep?.seasonNumber === 'number' ? ep.seasonNumber : job.season ?? 1,
              episode: typeof ep?.episodeNumber === 'number' ? ep.episodeNumber : i + 1,
              language: job.language,
              mode: job.mode,
              videoPref: job.videoPref,
              manualForce: Boolean(job.manualForce),
            }))
            .filter((ep) => ep.url && !(onSeriesSite && job.seriesId && isLoaded(job.seriesId, ep.season, ep.episode, job.language)))
          const addedCount = enqueueJobs(entries).filter((res) => res.added).length
          store.addLog({
            category: 'download',
            level: 'info',
            title: `Sammlung aufgelöst: ${extracted.title || job.title}`,
            message: `${addedCount} ${addedCount === 1 ? 'Eintrag kam' : 'Einträge kamen'} in die Warteschlange.`,
          })
          return
        }

        if (extracted?.languageMissing) {
          const available = (extracted.availableLanguages || []).map((l) => l.label).join(', ')
          const reason = available ? `Bisher nur auf ${available} verfügbar.` : 'Noch in keiner Sprache verfügbar.'
          const nextCheckAt = Date.now() + Math.max(15, settings.checkIntervalMinutes || 30) * 60_000
          store.patchQueueItem(
            job.id,
            {
              status: 'waiting_language',
              nextRetryAt: nextCheckAt,
              error: reason,
            },
            true,
          )
          // Ins Protokoll nur, wenn sich etwas geändert hat – sonst stünde es dort bei jedem Nachsehen.
          if (job.error !== reason) {
            store.addLog({
              category: 'download',
              level: 'info',
              title: `Wartet auf Wunschsprache: ${nameOf(job)}`,
              message: `${reason} Sondra AD sieht von selbst wieder nach.`,
              seriesId: job.seriesId,
              seriesTitle: job.seriesTitle,
              season: job.season,
              episode: job.episode,
            })
          }
          return
        }

        const epTag = formatEpisodeTag(job.season ?? 1, job.episode ?? 1)
        const baseTitle = sanitizeFileName(
          job.seriesTitle ? `${job.seriesTitle} - ${epTag}` : extracted?.title || job.title || 'Episode',
        )

        if (extracted?.blocked) {
          // Wenn unsere JS-Leser an geänderten Hoster-Seiten scheiterten, aber die Embed-Adresse
          // aufgelöst werden konnte, versuchen wir bis zu zwei Embeds über yt-dlp (ohne Schutzprüfungen zu umgehen).
          // Was ein Hoster gelöscht hat oder wo keiner antwortet, bekommt auch yt-dlp nicht; zuerst kommt, was nur wir
          // nicht lesen können.
          const embeds = (extracted.fallbackEmbeds ?? [])
            .filter((embed) => embed.reason !== 'not-there' && embed.reason !== 'unreachable')
            .sort((a, b) => Number(b.reason === 'no-stream') - Number(a.reason === 'no-stream'))
          if (embeds.length > 0) {
            const ytdlpTool = await resolveYtdlp()
            if (ytdlpTool) {
              for (const embed of embeds.slice(0, 2)) {
                if (controller.signal.aborted) throw new Error('Abgebrochen')
                if (!embed?.embedUrl) continue
                const providerName = embed.provider || 'Stream'
                store.patchQueueItem(job.id, { activeHoster: `${providerName} · yt-dlp` })
                try {
                  downloadedPath = await mediaTools.downloadViaYtdlp({
                    url: embed.embedUrl,
                    outputPathNoExt: path.join(stageDir, baseTitle),
                    mode: settings.mode,
                    videoPref: settings.videoPref,
                    audioFormat: settings.audioFormat,
                    referer: embed.referer || undefined,
                    maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
                    signal: controller.signal,
                    onProgress,
                  })
                  if (settings.mode === 'audio') {
                    downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
                  }
                  downloadedPath = await ensurePlayableMedia(downloadedPath, {
                    mode: settings.mode,
                    signal: controller.signal,
                  })
                  usedHoster = `${providerName} · yt-dlp`
                  if (embed.langKey) resolvedLanguage = aniworldLanguageList([embed.langKey])[0].code
                  finalFileName = path.basename(downloadedPath)
                  break
                } catch (embedErr) {
                  if (downloadedPath) {
                    try {
                      fs.rmSync(downloadedPath, { force: true })
                    } catch {}
                  }
                  downloadedPath = null
                  if (controller.signal.aborted) throw embedErr
                  noteYtdlp(providerName, embedErr)
                }
              }
            }
          }

          if (!downloadedPath) {
            await settleMiss(job, {
              ...hosterMiss(extracted.hosterReasons, job.url),
              settings,
              tried: extracted.blockedHosters,
              detail: ytdlpDetail(),
            })
            return
          }
        }

        const candidateStreams = []
        if (extracted && Array.isArray(extracted.streams) && extracted.streams.length > 0) {
          candidateStreams.push(...extracted.streams)
        } else if (extracted && extracted.url) {
          candidateStreams.push({
            provider: extracted.hoster || 'Direkt',
            url: extracted.url,
            isHls: Boolean(extracted.isHls),
            referer: extracted.referer || null,
            ext: extracted.ext || 'mp4',
          })
        }

        const orderedStreams = job.preferredHoster
          ? [
              ...candidateStreams.filter((s) =>
                String(s?.provider || '').toLowerCase().includes(String(job.preferredHoster).toLowerCase()),
              ),
              ...candidateStreams.filter(
                (s) => !String(s?.provider || '').toLowerCase().includes(String(job.preferredHoster).toLowerCase()),
              ),
            ]
          : candidateStreams

        let lastStreamError = null
        if (!downloadedPath && extracted?.isSpotifyTrack && extracted.searchQuery) {
          try {
            downloadedPath = await mediaTools.downloadViaYtdlp({
              url: extracted.searchQuery,
              outputPathNoExt: path.join(stageDir, baseTitle),
              mode: 'audio',
              videoPref: settings.videoPref,
              audioFormat: settings.audioFormat === 'original' ? 'mp3' : settings.audioFormat,
              maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
              signal: controller.signal,
              onProgress,
            })
            usedHoster = 'Spotify · yt-dlp'
            finalFileName = path.basename(downloadedPath)
          } catch (spotErr) {
            if (extracted.previewUrl) {
              const previewDest = path.join(stageDir, `${baseTitle}.mp3`)
              await loadFile(extracted.previewUrl, previewDest)
              downloadedPath = previewDest
              usedHoster = 'Spotify · Vorschau'
              finalFileName = path.basename(previewDest)
            } else {
              lastStreamError = spotErr
            }
          }
        }

        if (!downloadedPath) {
          for (const stream of orderedStreams) {
            if (controller.signal.aborted) throw new Error('Abgebrochen')
            if (!stream?.url) continue
            const providerName = stream.provider || 'Stream'
            store.patchQueueItem(job.id, { activeHoster: providerName })
            try {
              const outExt =
                settings.mode === 'audio'
                  ? settings.audioFormat === 'original'
                    ? 'm4a'
                    : settings.audioFormat
                  : stream.ext || 'mp4'
              const candidateFile = path.join(stageDir, `${baseTitle}.${outExt}`)
              try {
                downloadedPath = await loadFile(stream.url, candidateFile, stream.referer)
              } catch (err) {
                const isHls = Boolean(stream.isHls) || /\.m3u8(?:$|\?)/i.test(stream.url)
                if (!isHls || controller.signal.aborted || !mediaTools.findFfmpeg()) throw err
                // Getrennte Tonspur oder eine andere Verschlüsselung: Das kann nur FFmpeg.
                const ok = await mediaTools.remuxHlsWithFfmpeg({
                  m3u8Url: stream.url,
                  referer: stream.referer,
                  outputFile: candidateFile,
                  mode: settings.mode,
                  audioFormat: settings.audioFormat,
                  signal: controller.signal,
                })
                if (!ok) throw err
                downloadedPath = candidateFile
              }
              if (settings.mode === 'audio') {
                downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
              }
              downloadedPath = await ensurePlayableMedia(downloadedPath, {
                mode: settings.mode,
                signal: controller.signal,
              })
              usedHoster = providerName
              // Ausweich-Hoster können eine andere Fassung haben als gewünscht: Gemerkt wird die geladene.
              if (stream.langKey) resolvedLanguage = aniworldLanguageList([stream.langKey])[0].code
              finalFileName = path.basename(downloadedPath)
              break
            } catch (streamErr) {
              if (downloadedPath) {
                try {
                  fs.rmSync(downloadedPath, { force: true })
                } catch {}
              }
              downloadedPath = null
              if (controller.signal.aborted) throw streamErr
              lastStreamError = streamErr
              triedHosters.push(`${providerName} (${streamErr?.message || 'Fehler'})`)
              store.addLog({
                category: 'retry',
                level: 'warn',
                title: `Hoster-Wechsel bei ${nameOf(job)}`,
                message: `${providerName} fehlgeschlagen (${streamErr?.message || 'Fehler'}) — versuche nächsten Hoster.`,
                seriesId: job.seriesId,
                seriesTitle: job.seriesTitle,
                season: job.season,
                episode: job.episode,
                hoster: providerName,
              })
            }
          }
        }

        if (!downloadedPath && orderedStreams.length > 0 && (await resolveYtdlp())) {
          for (const stream of orderedStreams.slice(0, 2)) {
            if (controller.signal.aborted) throw new Error('Abgebrochen')
            const targetStreamUrl = stream.embedUrl || stream.url
            if (!targetStreamUrl) continue
            try {
              const templateBase = path.join(stageDir, baseTitle)
              downloadedPath = await mediaTools.downloadViaYtdlp({
                url: targetStreamUrl,
                outputPathNoExt: templateBase,
                mode: settings.mode,
                videoPref: settings.videoPref,
                audioFormat: settings.audioFormat,
                referer: stream.referer || undefined,
                maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
                signal: controller.signal,
                onProgress,
              })
              if (settings.mode === 'audio') {
                downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
              }
              downloadedPath = await ensurePlayableMedia(downloadedPath, {
                mode: settings.mode,
                signal: controller.signal,
              })
              usedHoster = `${stream.provider || 'Stream'} · yt-dlp`
              if (stream.langKey) resolvedLanguage = aniworldLanguageList([stream.langKey])[0].code
              finalFileName = path.basename(downloadedPath)
              break
            } catch (ytdlpStreamErr) {
              if (downloadedPath) {
                try {
                  fs.rmSync(downloadedPath, { force: true })
                } catch {}
              }
              downloadedPath = null
              if (controller.signal.aborted) throw ytdlpStreamErr
              noteYtdlp(stream.provider || 'Stream', ytdlpStreamErr)
              if (!lastStreamError) lastStreamError = ytdlpStreamErr
            }
          }
        }

        if (!downloadedPath && /^https?:\/\//i.test(job.url) && !onSeriesSite) {
          try {
            const templateBase = path.join(stageDir, baseTitle)
            downloadedPath = await mediaTools.downloadViaYtdlp({
              url: job.url,
              outputPathNoExt: templateBase,
              nameFromPage: job.unnamed,
              mode: settings.mode,
              videoPref: settings.videoPref,
              audioFormat: settings.audioFormat,
              maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
              signal: controller.signal,
              onProgress,
            })
            usedHoster = 'yt-dlp'
            finalFileName = path.basename(downloadedPath)
          } catch (ytdlpErr) {
            if (controller.signal.aborted) throw ytdlpErr
            noteYtdlp(siteOf(job.url), ytdlpErr)
            const reason = extracted ? 'no-stream' : reasonOf(report)
            // Sperrt der Hoster, ist die Datei weg oder antwortet niemand, sagt unser Satz mehr als der englische von yt-dlp.
            if (reason !== 'no-stream') {
              await settleMiss(job, { reason, text: missText(reason, job.url), settings, detail: ytdlpDetail() })
              return
            }
            if (!lastStreamError) lastStreamError = ytdlpErr
          }
        }

        if (!downloadedPath) {
          throw lastStreamError || new Error('Kein funktionierender Stream bei den verfügbaren Hostern gefunden.')
        }
      } else {
        const epTag = formatEpisodeTag(job.season ?? 1, job.episode ?? 1)
        const baseTitle = sanitizeFileName(job.seriesTitle ? `${job.seriesTitle} - ${epTag}` : job.title || 'Download')
        if (/\.m3u8(?:$|\?)/i.test(job.url)) {
          const outExt =
            settings.mode === 'audio'
              ? settings.audioFormat === 'original'
                ? 'm4a'
                : settings.audioFormat
              : 'mp4'
          const candidateFile = path.join(stageDir, `${baseTitle}.${outExt}`)
          try {
            downloadedPath = await loadFile(job.url, candidateFile)
            usedHoster = 'HLS · Direkt'
          } catch (hlsErr) {
            if (controller.signal.aborted) throw hlsErr
            if (mediaTools.findFfmpeg()) {
              const ok = await mediaTools.remuxHlsWithFfmpeg({
                m3u8Url: job.url,
                referer: null,
                outputFile: candidateFile,
                mode: settings.mode,
                audioFormat: settings.audioFormat,
                signal: controller.signal,
              })
              if (ok) {
                downloadedPath = candidateFile
                usedHoster = 'HLS · FFmpeg'
              }
            }
            if (!downloadedPath) {
              downloadedPath = await mediaTools.downloadViaYtdlp({
                url: job.url,
                outputPathNoExt: path.join(stageDir, baseTitle),
                mode: settings.mode,
                videoPref: settings.videoPref,
                audioFormat: settings.audioFormat,
                maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
                signal: controller.signal,
                onProgress,
              })
              usedHoster = 'HLS · yt-dlp'
            }
          }
          if (settings.mode === 'audio') {
            downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
          }
          finalFileName = path.basename(downloadedPath)
        } else if (/\.(?:mp4|m4v|webm|mkv|ts|mp3|m4a|flac|ogg|opus|wav)(?:$|\?)/i.test(job.url)) {
          const urlExt = new URL(job.url).pathname.split('.').pop() || 'mp4'
          const directDest = path.join(stageDir, `${baseTitle}.${urlExt}`)
          downloadedPath = await loadFile(job.url, directDest)
          if (settings.mode === 'audio') {
            downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
          }
          usedHoster = 'Direkt'
          finalFileName = path.basename(downloadedPath)
        } else {
          try {
            downloadedPath = await mediaTools.downloadViaYtdlp({
              url: job.url,
              outputPathNoExt: path.join(stageDir, baseTitle),
              nameFromPage: job.unnamed,
              mode: settings.mode,
              videoPref: settings.videoPref,
              audioFormat: settings.audioFormat,
              maxBandwidthKbps: effectiveBw.maxBandwidthKbps,
              signal: controller.signal,
              onProgress,
            })
            usedHoster = 'yt-dlp'
            finalFileName = path.basename(downloadedPath)
          } catch (ytdlpErr) {
            if (controller.signal.aborted) throw ytdlpErr
            const ytId = youtubeId(job.url)
            if (!ytId) throw ytdlpErr
            const ytInfo = await resolveYoutube(ytId).catch(() => null)
            const ytStreams = Array.isArray(ytInfo?.streams) ? ytInfo.streams : []
            let picked = null
            if (settings.mode === 'audio') {
              picked = ytStreams.find((s) => !s.hasVideo && s.hasAudio) || ytStreams.find((s) => s.hasAudio)
            } else {
              const muxed = ytStreams.filter((s) => s.hasVideo && s.hasAudio)
              picked =
                (maxHeight > 0 ? muxed.find((s) => (s.height || 0) <= maxHeight) : null) ||
                muxed[0] ||
                ytStreams.find((s) => s.hasVideo)
            }
            const directYtUrl = picked?.token ? verify(picked.token)?.u : null
            if (!directYtUrl) throw ytdlpErr
            let ytTitle = baseTitle
            if (job.unnamed && ytInfo?.title) {
              job = { ...job, title: String(ytInfo.title), unnamed: false }
              store.patchQueueItem(job.id, { title: job.title, unnamed: false })
              ytTitle = sanitizeFileName(job.seriesTitle ? `${job.seriesTitle} - ${epTag}` : job.title)
            }
            const ytDest = path.join(stageDir, `${ytTitle}.${picked.ext || (settings.mode === 'audio' ? 'm4a' : 'mp4')}`)
            downloadedPath = await loadFile(directYtUrl, ytDest)
            if (settings.mode === 'audio') {
              downloadedPath = await keepOnlyAudio(downloadedPath, settings.audioFormat, controller.signal)
            }
            usedHoster = 'YouTube · Direkt'
            finalFileName = path.basename(downloadedPath)
          }
        }
      }

      // Für alle Wege (yt-dlp, Direkt-Link, Spotify …) noch einmal sicherstellen,
      // dass eine abspielbare Datei mit passender Endung hochgeladen wird.
      downloadedPath = await ensurePlayableMedia(downloadedPath, { mode: settings.mode, signal: controller.signal })
      finalFileName = path.basename(downloadedPath)
      if (job.unnamed) store.patchQueueItem(job.id, { title: path.parse(finalFileName).name, unnamed: false })

      const fileSize = fs.statSync(downloadedPath).size
      const ext = path.extname(finalFileName)
      const mime = mimeForExt(ext, settings.mode)
      const wantsDrive =
        settings.storageTarget === 'drive_only' ||
        settings.storageTarget === 'drive_and_local' ||
        settings.storageTarget === 'drive_and_webdav'
      const wantsLocal = settings.storageTarget === 'local_only' || settings.storageTarget === 'drive_and_local'
      const wantsWebdav = settings.storageTarget === 'webdav_only' || settings.storageTarget === 'drive_and_webdav'

      let effectiveWantsDrive = wantsDrive
      let effectiveWantsLocal = wantsLocal
      let fellBackToLocal = false
      if (effectiveWantsDrive && !driveAuth.isConnected()) {
        effectiveWantsDrive = false
        if (!wantsWebdav) {
          effectiveWantsLocal = true
          fellBackToLocal = true
        }
      }

      let driveFile = null
      let driveRelPath = null

      if (effectiveWantsDrive) {
        store.patchQueueItem(
          job.id,
          {
            status: 'uploading',
            progress: 0,
            speedBps: 0,
            etaSeconds: null,
          },
          true,
        )
        let targetSegments = ['Heruntergeladen']
        let targetFolderId = null
        if (job.seriesTitle) {
          // Bestehenden Serien-/Staffelordner wiederverwenden (über Serien-ID der vorhandenen
          // Folgen oder tolerant verglichenen Namen) statt blind einen neuen anzulegen.
          const resolved = await driveService.resolveSeasonFolder({
            seriesId: job.seriesId || null,
            seriesTitle: job.seriesTitle,
            season: job.season ?? 1,
          })
          targetSegments = resolved.segments
          targetFolderId = resolved.folderId
        }
        const appProperties =
          job.seriesId && typeof job.season === 'number' && typeof job.episode === 'number'
            ? hintProperties({ series: job.seriesId, season: job.season, episode: job.episode })
            : undefined

        const upStart = Date.now()
        driveFile = await driveService.uploadFileToDrive(targetSegments, finalFileName, downloadedPath, {
          mime,
          appProperties,
          folderId: targetFolderId,
          signal: controller.signal,
          onProgress: (loaded, total) => {
            const elapsed = Math.max(0.2, (Date.now() - upStart) / 1000)
            const speedBps = Math.round(loaded / elapsed)
            store.patchQueueItem(job.id, {
              progress: total > 0 ? Math.round((loaded / total) * 100) : 100,
              loadedBytes: loaded,
              totalBytes: total,
              speedBps,
              etaSeconds: total > loaded && speedBps > 0 ? Math.round((total - loaded) / speedBps) : 0,
            })
          },
        })
        driveRelPath = `${targetSegments.join('/')}/${finalFileName}`
      }

      let savedLocalPath = null
      if (effectiveWantsLocal) {
        const subDir = job.seriesTitle
          ? resolveLocalSeasonDir(settings.localDir, job.seriesTitle, job.season ?? 1, settings.localNamingScheme).dir
          : settings.localDir
        fs.mkdirSync(subDir, { recursive: true })
        savedLocalPath = path.join(subDir, finalFileName)
        if (!wantsWebdav) {
          try {
            await fs.promises.rename(downloadedPath, savedLocalPath)
          } catch (moveErr) {
            if (moveErr?.code !== 'EXDEV') throw moveErr
            await fs.promises.copyFile(downloadedPath, savedLocalPath)
          }
        } else {
          await fs.promises.copyFile(downloadedPath, savedLocalPath)
        }
      }

      let webdavRelPath = null
      if (wantsWebdav) {
        store.patchQueueItem(
          job.id,
          {
            status: 'uploading',
            progress: 50,
            speedBps: 0,
            etaSeconds: null,
          },
          true,
        )
        const targetSegments = job.seriesTitle
          ? [localSeriesFolderName(job.seriesTitle), localSeasonDirName(job.season ?? 1, settings.localNamingScheme)]
          : ['Heruntergeladen']
        const uploaded = await uploadFileToWebdav({
          url: settings.webdavUrl,
          username: settings.webdavUsername,
          password: settings.webdavPassword,
          basePath: settings.webdavBasePath,
          segments: targetSegments,
          fileName: finalFileName,
          localFilePath: downloadedPath,
          mime,
          signal: controller.signal,
        })
        webdavRelPath = uploaded.relPath
      }

      if (job.isUpgrade) {
        if (job.upgradeFromDriveFileId && driveFile?.id && job.upgradeFromDriveFileId !== driveFile.id && driveAuth.isConnected()) {
          await driveService.setTrashed(job.upgradeFromDriveFileId, true).catch(() => {})
        }
        if (job.upgradeFromLocalPath && job.upgradeFromLocalPath !== savedLocalPath) {
          try {
            fs.rmSync(job.upgradeFromLocalPath, { force: true })
          } catch {}
        }
        if (job.upgradeFromWebdavPath && job.upgradeFromWebdavPath !== webdavRelPath && settings.webdavUrl) {
          await deleteWebdavFile({
            url: settings.webdavUrl,
            username: settings.webdavUsername,
            password: settings.webdavPassword,
            relPath: job.upgradeFromWebdavPath,
          }).catch(() => {})
        }
      }

      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {}

      if (job.seriesId && typeof job.season === 'number' && typeof job.episode === 'number') {
        store.markEpisodeDownloaded(job.seriesId, job.season, job.episode, {
          fileName: finalFileName,
          sizeBytes: fileSize,
          driveFileId: driveFile?.id || null,
          drivePath: driveRelPath,
          localPath: savedLocalPath,
          webdavPath: webdavRelPath,
          language: resolvedLanguage,
          hoster: usedHoster,
        })
      }

      store.patchQueueItem(
        job.id,
        {
          status: 'completed',
          progress: 100,
          loadedBytes: fileSize,
          totalBytes: fileSize,
          speedBps: 0,
          etaSeconds: 0,
          activeHoster: usedHoster,
          triedHosters,
          driveFileId: driveFile?.id || null,
          drivePath: driveRelPath,
          localPath: savedLocalPath,
          completedAt: Date.now(),
          error: null,
        },
        true,
      )

      const locationLabel = driveRelPath
        ? `Sondra/${driveRelPath}`
        : webdavRelPath
          ? `WebDAV/${webdavRelPath}`
          : savedLocalPath
      store.addLog({
        category: 'download',
        level: 'info',
        title: job.isUpgrade ? `Sprach-Upgrade: ${finalFileName}` : `Geladen: ${finalFileName}`,
        message: `Gespeichert unter ${locationLabel} (${(fileSize / (1024 * 1024)).toFixed(1)} MB via ${usedHoster})${fellBackToLocal ? ' · Google Drive nicht verbunden, lokal gesichert' : ''}.`,
        seriesId: job.seriesId,
        seriesTitle: job.seriesTitle,
        season: job.season,
        episode: job.episode,
        hoster: usedHoster,
        ...(triedHosters.length > 0 ? { triedHosters } : {}),
      })

      if (settings.notifyOnComplete) {
        const place = driveRelPath ? 'Google Drive' : 'den Zielordner'
        await (job.seriesTitle
          ? sendNotification(`Folge bereit: ${job.seriesTitle}`, `${formatEpisodeTag(job.season ?? 1, job.episode ?? 1)} wurde automatisch in ${place} geladen.`, 'info')
          : sendNotification(`Fertig: ${path.parse(finalFileName).name}`, `Der Download wurde in ${place} geladen.`, 'info'))
      }
    } catch (error) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {}

      // Abgebrochen wird nur von Hand – oder weil Sondra AD beendet wird: Dann beginnt der Auftrag beim nächsten Start neu.
      if (controller.signal.aborted) {
        store.patchQueueItem(job.id, stopping ? { status: 'queued', progress: 0, speedBps: 0, etaSeconds: null } : CANCELLED, true)
        return
      }

      const attempts = (job.attempts || 0) + 1
      const maxRetries = settings.maxRetries
      const errMsg = String(error?.message ?? error).slice(0, 300)
      const canRetry = maxRetries === -1 || attempts <= maxRetries

      if (canRetry) {
        const delayMs = computeRetryDelayMs(attempts, settings.retryBaseMinutes)
        const nextRetryAt = Date.now() + delayMs
        store.patchQueueItem(
          job.id,
          {
            status: 'retrying',
            attempts,
            nextRetryAt,
            progress: 0,
            speedBps: 0,
            etaSeconds: null,
            triedHosters,
            error: errMsg,
          },
          true,
        )
        store.addLog({
          category: 'retry',
          level: 'warn',
          title: `Fehlversuch ${attempts}${maxRetries > 0 ? `/${maxRetries}` : ''}: ${nameOf(job)}`,
          message: `${errMsg} — Nächster Versuch in ${Math.max(1, Math.round(delayMs / 60_000))} Min.`,
          seriesId: job.seriesId,
          seriesTitle: job.seriesTitle,
          season: job.season,
          episode: job.episode,
          triedHosters,
          detail: ytdlpDetail(),
        })
      } else {
        const givenUp = `Nach ${attempts} ${attempts === 1 ? 'Versuch' : 'Versuchen'} aufgegeben: ${errMsg}`
        store.patchQueueItem(
          job.id,
          {
            status: 'failed',
            attempts,
            nextRetryAt: null,
            progress: 0,
            speedBps: 0,
            etaSeconds: null,
            triedHosters,
            error: errMsg,
          },
          true,
        )
        store.addLog({
          category: 'retry',
          level: 'error',
          title: `Dauerhaft fehlgeschlagen: ${nameOf(job)}`,
          message: givenUp,
          seriesId: job.seriesId,
          seriesTitle: job.seriesTitle,
          season: job.season,
          episode: job.episode,
          triedHosters,
          detail: ytdlpDetail(),
        })
        if (settings.notifyOnFailure) await sendNotification(`Download fehlgeschlagen: ${nameOf(job)}`, givenUp, 'error')
      }
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {}
      activeControllers.delete(job.id)
    }
  }

  /** Belegt die freien Plätze. Jeder fertige Download ruft das wieder auf, niemand wartet auf den anderen. */
  async function pumpQueue() {
    if (stopping || holding) return
    if (pumping) {
      pumpAgain = true
      return
    }
    pumping = true
    try {
      do {
        pumpAgain = false
        const cfg = store.getConfig()
        const now = Date.now()
        const bwState = resolveEffectiveBandwidthKbps(cfg, now)

        let wokeAny = false
        const currentQueue = store.getQueue()
        for (const item of currentQueue) {
          if (
            (item.status === 'retrying' || item.status === 'waiting_language') &&
            item.nextRetryAt &&
            item.nextRetryAt <= now
          ) {
            store.patchQueueItem(item.id, { status: 'queued', nextRetryAt: null })
            wokeAny = true
          }
        }
        const refreshed = wokeAny ? store.getQueue() : currentQueue
        const hasForced = refreshed.some(
          (item) => item.status === 'queued' && item.manualForce && !activeControllers.has(item.id),
        )

        if ((!cfg.enabled || !bwState.allowed) && !hasForced) break

        if (cfg.pauseOnLowSpace && Number(cfg.minFreeLocalGb) > 0) {
          const freeBytes = getLocalFreeBytes(cfg.tempDir)
          const minBytes = Number(cfg.minFreeLocalGb) * 1024 * 1024 * 1024
          if (freeBytes !== null && freeBytes < minBytes) {
            if (now - lastLowSpaceLogAt > 15 * 60_000) {
              lastLowSpaceLogAt = now
              const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(2)
              store.addLog({
                category: 'storage',
                level: 'warn',
                title: 'Downloads pausiert: Wenig freier Speicher',
                message: `Nur noch ${freeGb} GB frei (Puffer: ${cfg.minFreeLocalGb} GB). Downloads starten wieder, sobald Platz frei wird.`,
              })
              await sendNotification(
                'Speicher knapp — Downloads pausiert',
                `Lokal sind nur noch ${freeGb} GB frei (Minimum: ${cfg.minFreeLocalGb} GB).`,
                'warn',
              )
            }
            break
          }
        }

        const concurrency = Math.max(1, Math.min(4, Number(cfg.concurrency) || 1))
        const activeCount = activeControllers.size
        if (activeCount >= concurrency) break

        const eligible = refreshed.filter((item) => {
          if (item.status !== 'queued' || activeControllers.has(item.id)) return false
          if ((!cfg.enabled || !bwState.allowed) && !item.manualForce) return false
          if (item.seriesId) {
            const ov = cfg.seriesOverrides?.[item.seriesId]
            const maxGb = Number(ov?.maxStorageGb || 0)
            if (maxGb > 0) {
              const used = getSeriesUsedBytes(store, item.seriesId)
              if (used >= maxGb * 1024 * 1024 * 1024) {
                const prevLog = budgetLogAt.get(item.seriesId) || 0
                if (now - prevLog > 15 * 60_000) {
                  budgetLogAt.set(item.seriesId, now)
                  store.addLog({
                    category: 'storage',
                    level: 'warn',
                    title: `Speicherbudget erreicht: ${item.seriesTitle || item.title}`,
                    message: `Belegt ${(used / (1024 * 1024 * 1024)).toFixed(2)} GB von maximal ${maxGb} GB.`,
                    seriesId: item.seriesId,
                    seriesTitle: item.seriesTitle,
                  })
                }
                return false
              }
            }
          }
          return true
        })

        if (eligible.length === 0) break

        for (const job of eligible.slice(0, concurrency - activeCount)) {
          void executeSingleJob(job)
            .catch(() => {})
            .finally(() => void pumpQueue())
        }
      } while (pumpAgain)
    } finally {
      pumping = false
      const remaining = store
        .getQueue()
        .some((j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'uploading')
      if (!remaining && activeControllers.size === 0 && onQueueIdle) {
        try {
          onQueueIdle()
        } catch {}
      }
    }
  }

  /** Liegt die Folge schon da – und in der gewünschten Sprache, wenn eine genannt ist? */
  function isLoaded(seriesId, season, episode, language = null) {
    if (!store.hasEpisode(seriesId, season, episode)) return false
    const key = store.episodeKey(seriesId, season, episode)
    const has = store.getEpisodeIndex().downloaded[key]?.language
    return !language || language === 'auto' || !has || has === language
  }

  /** Viele auf einmal, etwa eine ganze Staffel. */
  function enqueueJobs(inputs) {
    const results = store.batchQueue(() => inputs.map((input) => enqueueJob(input, { pump: false })))
    void pumpQueue()
    return results
  }

  function enqueueJob(input, { pump = true } = {}) {
    const queue = store.getQueue()
    // Ein Auftrag für eine ganze Staffel zählt nicht als deren erste Folge.
    const same = queue.filter((q) =>
      input.seriesId
        ? q.seriesId === input.seriesId && q.season === input.season && q.episode === input.episode && !isAniworldSeasonUrl(q.url)
        : q.url === input.url,
    )
    const dup = same.find((q) => OPEN_STATUSES.includes(q.status))
    if (dup) {
      // Von Hand gewollt heißt: gleich, auch wenn der Auftrag schon von selbst dastand und das Laden pausiert ist.
      const waits = dup.status === 'retrying' || dup.status === 'waiting_language' || (input.manualForce && dup.status === 'queued' && !dup.manualForce)
      if ((input.manualForce || input.retryFailed) && waits) {
        const woken = store.patchQueueItem(
          dup.id,
          {
            status: 'queued',
            ...(input.manualForce ? { manualForce: true } : {}),
            nextRetryAt: null,
            blockedCount: 0,
            reason: null,
            error: null,
            ...(input.language ? { language: input.language } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
            ...(input.videoPref ? { videoPref: input.videoPref } : {}),
          },
          true,
        )
        if (pump) void pumpQueue()
        return { added: false, woken: true, job: woken || dup }
      }
      return { added: false, job: dup }
    }
    // Endgültig gescheitert: von selbst frühestens nach einem Tag wieder, nicht bei jeder Prüfung.
    const failed = same.find((q) => q.status === 'failed')
    if (failed && !input.manualForce && !input.retryFailed && Date.now() - failed.updatedAt < 24 * 60 * 60_000) {
      return { added: false, job: failed }
    }
    if (input.seriesId) store.skipEpisodes([input], false)

    const job = {
      id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      url: String(input.url).trim(),
      title: String(input.title || 'Episode'),
      unnamed: Boolean(input.unnamed),
      seriesId: input.seriesId || null,
      seriesTitle: input.seriesTitle || null,
      season: typeof input.season === 'number' ? input.season : 1,
      episode: typeof input.episode === 'number' ? input.episode : 1,
      language: input.language || null,
      mode: input.mode || null,
      videoPref: input.videoPref || null,
      preferredHoster: input.preferredHoster || null,
      manualForce: Boolean(input.manualForce),
      isUpgrade: Boolean(input.isUpgrade),
      upgradeFromDriveFileId: input.upgradeFromDriveFileId || null,
      upgradeFromLocalPath: input.upgradeFromLocalPath || null,
      upgradeFromWebdavPath: input.upgradeFromWebdavPath || null,
      status: 'queued',
      progress: 0,
      loadedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      attempts: 0,
      // Ein neuer Tag, derselbe Grund: Der steht schon im Protokoll und kam schon aufs Handy.
      blockedCount: (!input.manualForce && failed?.blockedCount) || 0,
      reason: (!input.manualForce && failed?.reason) || null,
      nextRetryAt: null,
      activeHoster: null,
      triedHosters: [],
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    // Je Folge nur eine Zeile: Der neue Auftrag löst den abgebrochenen oder gescheiterten ab.
    const old = new Set(same.filter((q) => q.status === 'failed' || q.status === 'cancelled').map((q) => q.id))
    store.setQueue([...queue.filter((q) => !old.has(q.id)), job], true)
    if (pump) void pumpQueue()
    return { added: true, job }
  }

  function retryJob(jobId, preferredHoster = null) {
    const queue = store.getQueue()
    const target = queue.find((j) => j.id === jobId)
    if (!target) return null
    skip([target], false)
    const updated = store.patchQueueItem(
      jobId,
      {
        status: 'queued',
        manualForce: true,
        attempts: 0,
        blockedCount: 0,
        reason: null,
        nextRetryAt: null,
        error: null,
        progress: 0,
        ...(preferredHoster !== null ? { preferredHoster } : {}),
      },
      true,
    )
    void pumpQueue()
    return updated
  }

  function retryAllFailed() {
    const again = store.getQueue().filter((j) => ['failed', 'retrying', 'cancelled', 'waiting_language'].includes(j.status))
    const count = again.length
    if (count > 0) {
      skip(again, false)
      const ids = new Set(again.map((j) => j.id))
      const fresh = { status: 'queued', manualForce: true, attempts: 0, blockedCount: 0, reason: null, nextRetryAt: null, error: null, progress: 0, updatedAt: Date.now() }
      store.setQueue(store.getQueue().map((j) => (ids.has(j.id) ? { ...j, ...fresh } : j)), true)
      store.addLog({
        category: 'retry',
        title: 'Wiederholung gestartet',
        message: `${count} ausstehende oder fehlgeschlagene Einträge wurden neu eingereiht.`,
      })
      void pumpQueue()
    }
    return count
  }

  /** Von Hand abgebrochen heißt: nicht von selbst wieder einreihen, bis sie jemand neu startet. */
  function skip(jobs, on = true) {
    store.skipEpisodes(
      jobs.filter((job) => job.seriesId && typeof job.season === 'number' && typeof job.episode === 'number' && !job.isUpgrade),
      on,
    )
  }

  function cancelJob(jobId) {
    const target = store.getQueue().find((j) => j.id === jobId)
    if (!target) return false
    if (OPEN_STATUSES.includes(target.status)) {
      skip([target])
      store.patchQueueItem(jobId, CANCELLED, true)
    }
    activeControllers.get(jobId)?.abort()
    return true
  }

  function cancelAllJobs() {
    const open = store.getQueue().filter((j) => OPEN_STATUSES.includes(j.status))
    if (open.length === 0) return 0
    const ids = new Set(open.map((j) => j.id))
    const now = Date.now()
    store.setQueue(
      store.getQueue().map((j) => (ids.has(j.id) ? { ...j, ...CANCELLED, updatedAt: now } : j)),
      true,
    )
    skip(open)
    for (const job of open) activeControllers.get(job.id)?.abort()
    store.addLog({
      category: 'download',
      title: 'Alle Downloads abgebrochen',
      message: `${open.length} aktive oder wartende Aufträge wurden abgebrochen.`,
    })
    return open.length
  }

  /** Automatisch eingereihte Folgen archivierter Serien fallen aus der Warteschlange; von Hand gestartete laufen weiter. */
  function cancelArchivedJobs() {
    const archived = new Set(store.getMerkItems().filter(isArchivedInSondra).map((item) => item.id))
    if (archived.size === 0) return 0
    const jobs = store
      .getQueue()
      .filter((j) => j.seriesId && archived.has(j.seriesId) && !j.manualForce && ['queued', 'retrying', 'waiting_language'].includes(j.status))
      .filter((j) => !activeControllers.has(j.id))
    for (const job of jobs) {
      store.patchQueueItem(job.id, { status: 'cancelled', nextRetryAt: null, error: 'In Sondra archiviert – wird nicht mehr automatisch geladen' }, true)
    }
    if (jobs.length > 0) {
      store.addLog({
        category: 'archive',
        title: `${jobs.length} ${jobs.length === 1 ? 'Folge' : 'Folgen'} aus der Warteschlange genommen`,
        message: 'Die Serie ist in Sondra archiviert. Wird sie dort aus dem Archiv geholt, lädt Sondra AD sie wieder.',
      })
    }
    return jobs.length
  }

  /** Vor einem Update: lädt fertig, was gerade lädt, und fängt bis `resume` nichts Neues an. */
  async function finishActive() {
    holding = true
    while (activeControllers.size > 0) await new Promise((resolve) => setTimeout(resolve, 500))
  }

  /** Aus dem Beenden oder dem Update wurde nichts: lädt normal weiter. */
  function resume() {
    holding = false
    stopping = false
    void pumpQueue()
  }

  /** Sondra AD wird beendet: Was lädt, hört auf, mitsamt den Hilfsprogrammen, und kommt beim nächsten Start wieder dran. */
  async function stop(waitMs = 3_000) {
    stopping = true
    for (const controller of activeControllers.values()) controller.abort()
    const until = Date.now() + waitMs
    while (activeControllers.size > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
  }

  function removeJob(jobId) {
    cancelJob(jobId)
    const next = store.getQueue().filter((j) => j.id !== jobId)
    store.setQueue(next, true)
    return true
  }

  function clearCompletedJobs() {
    const next = store.getQueue().filter((j) => j.status !== 'completed' && j.status !== 'cancelled')
    store.setQueue(next, true)
  }

  // Was beim letzten Mal nur auf eine Seite wartete, bekommt nach dem Start gleich eine neue Gelegenheit.
  for (const job of store.getQueue()) {
    if (job.status === 'retrying' && isSiteTrouble(job.reason)) store.patchQueueItem(job.id, { nextRetryAt: Date.now() })
  }

  return {
    pumpQueue,
    enqueueJob,
    enqueueJobs,
    isLoaded,
    noteSite,
    restingSite,
    askSitesAgain,
    retryWaiting,
    retryJob,
    retryAllFailed,
    cancelJob,
    cancelAllJobs,
    cancelArchivedJobs,
    removeJob,
    clearCompletedJobs,
    finishActive,
    resume,
    stop,
    sendNotification,
    setOnQueueIdle: (fn) => {
      onQueueIdle = typeof fn === 'function' ? fn : null
    },
    getActiveCount: () => activeControllers.size,
  }
}
