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
  leadsHome,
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
import { createBatchNotify } from './batchNotify.mjs'
import { extensionForKind, isFragmentedMp4, isNonMediaKind, mediaExt, sniffMediaFile } from './mediaCheck.mjs'
import { resolveBindIpv4 } from './mediaTools.mjs'
import { dispatchPushNotifications } from './pushNotify.mjs'
import { hosterMiss, isNoRoom, isSiteTrouble, MISS_TITLES, missText, noRoomReason, reasonOf, siteOf, waitFor } from './reasons.mjs'
import { createSpeedLimit, downloadToFile } from './transfer.mjs'
import { deleteWebdavFile, uploadFileToWebdav, webdavFileSize, webdavFolders } from './webdavClient.mjs'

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

/** Freier Platz dort, wo dieser Ordner liegt oder entstehen soll; `null`, wenn er sich nicht messen lässt. */
async function freeAt(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try {
      const st = await fs.promises.statfs(at)
      return st.blocks > 0 && st.bsize > 0 ? Number(st.bavail) * Number(st.bsize) : null
    } catch (err) {
      if (err?.code !== 'ENOENT' || at === path.dirname(at)) return null
    }
  }
}

/** Der knappste freie Platz unter diesen Ordnern. */
async function lowestFree(dirs) {
  const free = (await Promise.all(dirs.map(freeAt))).filter((bytes) => bytes !== null)
  return free.length > 0 ? Math.min(...free) : null
}

/**
 * Unter welchem Namen eine Datei abgelegt wird: „Film.mp4“, und liegt dort schon etwas anderes, „Film (2).mp4“ –
 * überschrieben wird nichts Fremdes. `sizeAt` sagt, wie groß die Datei dieses Namens ist, oder `null`.
 */
export async function freeName(name, size, sizeAt) {
  const { name: stem, ext } = path.parse(name)
  for (let nr = 1; nr < 100; nr += 1) {
    const candidate = nr === 1 ? name : `${stem} (${nr})${ext}`
    const there = await sizeAt(candidate)
    if (there === null || there === size) return candidate
  }
  // Manche Server sagen zu jedem Namen, dass es ihn schon gibt. Dieser ist sicher neu.
  return `${stem} (${Date.now()})${ext}`
}

/** Wie groß diese Datei auf der Festplatte ist, oder `null`, wenn es sie nicht gibt. */
export const sizeOnDisk = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? null

/** Legt eine fertige Datei ab. Auf ein anderes Laufwerk wird kopiert, und unter ihrem Namen steht sie dort erst, wenn sie ganz ist. */
async function moveFile(from, to) {
  const part = `${to}.part`
  try {
    await fs.promises.rename(from, to)
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err
    try {
      await fs.promises.copyFile(from, part)
      await fs.promises.rename(part, to)
    } finally {
      await fs.promises.rm(part, { force: true })
    }
  }
}

/** Mit weniger als dem gilt ein Ziel als voll: Eine übliche Folge passt dann nicht mehr hinein. */
const ROOM_FOR_ONE = 400 * 1024 * 1024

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
      if (/^(?:job-\d{13}-[a-z0-9]+|reparatur-[\w-]{20,}|arch-\d{13})$/.test(name)) fs.rmSync(path.join(tempDir, name), { recursive: true, force: true })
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
  /** Das volle Ziel, das schon im Protokoll steht. */
  let fullTold = null
  /**
   * Wo gerade ein Download etwas ablegt: Ort → Auftrag. Zwei gleich benannte kämen sich sonst in die Quere, und unter
   * Windows sind „Film.mp4“ und „film.mp4“ dieselbe Datei.
   */
  const claimed = new Map()
  const claim = (place, jobId) => {
    const key = place.toLowerCase()
    if ((claimed.get(key) ?? jobId) !== jobId) return false
    claimed.set(key, jobId)
    return true
  }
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

  /** Welche Sprachfassung zuerst zählt: die gewünschte, danach die eigene Reihenfolge. */
  function languageOrder(job) {
    const { language, languagePriority } = effectiveSettingsForJob(job)
    return [...new Set([language, ...(languagePriority ?? [])])].filter((code) => code && code !== 'auto')
  }

  /**
   * Ob ein Auftrag nur die gewünschte Fassung nimmt und bis dahin wartet. Eine bessere Sprachfassung ersetzt die alte
   * Datei: Da zählt immer nur genau diese.
   */
  function waitsForLanguage(job, settings = effectiveSettingsForJob(job)) {
    if (settings.language === 'auto') return false
    if (job.isUpgrade) return true
    if (!settings.waitForPreferredLanguage || job.anyLanguage) return false
    const hours = settings.languageWaitFallbackHours
    return !(hours > 0) || Date.now() - (job.createdAt || Date.now()) < hours * 3600_000
  }

  /**
   * Stellt sicher, dass am Ende eine abspielbare Datei hochgeladen wird:
   * - HTML-Fehlerseiten, m3u8-Listen und leere Dateien werden abgelehnt (→ nächster Hoster),
   * - MPEG-TS (HLS) und fragmentiertes MP4 werden verlustfrei in ein normales MP4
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
              : kind === 'program'
                ? 'ein Programm oder Archiv'
                : 'Text'
      throw new Error(`Hoster lieferte ${what} statt einer Videodatei.`)
    }

    const ext = path.extname(filePath).replace(/^\./, '').toLowerCase()
    const base = filePath.slice(0, filePath.length - path.extname(filePath).length)
    const wantsMp4Remux =
      mode !== 'audio' && (kind === 'ts' || (kind === 'mp4' && isFragmentedMp4(filePath)))

    if (wantsMp4Remux) {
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
    }

    const wantedExt = extensionForKind(kind) ?? (mediaExt(ext, '') ? null : mediaExt(kind, mode === 'audio' ? 'm4a' : 'mp4'))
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
    // MP3 und die anderen Formate kann nur FFmpeg. Fehlt es, bleibt wenigstens nur der Ton übrig.
    for (const ext of new Set([audioFormat === 'original' ? 'm4a' : audioFormat, 'm4a'])) {
      const target = `${base}.ton.${ext}`
      if (!(await mediaTools.extractAudio({ inputFile: filePath, outputFile: target, audioFormat: ext === 'm4a' ? 'original' : audioFormat, signal }))) continue
      fs.rmSync(filePath, { force: true })
      return rename(target, `${base}.${ext}`)
    }
    return filePath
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

  const notices = createBatchNotify({ store, send: sendNotification, tagOf: formatEpisodeTag })
  /** Zu einer Serie kommt eine Nachricht, wenn alles durch ist. Einzelne Links haben keine und melden sich gleich. */
  const inBatch = (job) => Boolean(job.seriesTitle) && !isAniworldSeasonUrl(job.url)
  const settleNotices = (options) => (stopping ? Promise.resolve() : notices.settle(options).catch(() => {}))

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

  /** Löscht die Folge in der alten Sprache überall, wo sie lag. Zurück kommt, was sich nicht löschen ließ. */
  async function removeOldCopies(job, { driveFile, savedLocalPath, webdavRelPath, webdav, isOurs }) {
    const left = []
    const attempt = async (place, run) => {
      try {
        await run()
      } catch {
        left.push(place)
      }
    }
    if (job.upgradeFromDriveFileId && job.upgradeFromDriveFileId !== driveFile?.id) {
      await attempt('Google Drive', async () => {
        if (!driveAuth.isConnected()) throw new Error('nicht verbunden')
        await driveService.setTrashed(job.upgradeFromDriveFileId, true).catch((err) => {
          if (err?.code !== 'missing') throw err
        })
      })
    }
    const oldLocal = job.upgradeFromLocalPath
    if (oldLocal && oldLocal !== savedLocalPath && fs.existsSync(oldLocal)) {
      await attempt(oldLocal, async () => {
        if (!isOurs(oldLocal, sizeOnDisk(oldLocal))) throw new Error('inzwischen eine andere Datei')
        fs.rmSync(oldLocal, { maxRetries: 5, retryDelay: 200 })
      })
    }
    const oldDav = job.upgradeFromWebdavPath
    if (oldDav && oldDav !== webdavRelPath) {
      await attempt(`WebDAV/${oldDav}`, async () => {
        if (!webdav.url) throw new Error('nicht eingerichtet')
        const size = await webdavFileSize({ ...webdav, relPath: oldDav })
        if (size === null) return
        if (!isOurs(oldDav, size)) throw new Error('inzwischen eine andere Datei')
        if (!(await deleteWebdavFile({ ...webdav, relPath: oldDav }))) throw new Error('abgelehnt')
      })
    }
    return left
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
    // SerienStream selbst oder am vollen Ziel, steht es dort einmal für alle (`noteSite`, `settleFull`).
    if ((isSiteTrouble(reason) && isAniworldUrl(job.url)) || isNoRoom(reason) || (again && !(gone && times === DENIALS))) return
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
    if (!gone) return
    if (inBatch(job)) notices.note(job, { kind: 'failed', gone: true, why: text })
    else if (settings.notifyOnFailure) await sendNotification(`Nicht gefunden: ${nameOf(job)}`, text, 'error')
  }

  /** Wohin ein fertiger Download kommt. Ohne Verbindung zu Google bleibt er vorerst auf der Festplatte. */
  function targetsOf({ storageTarget }) {
    const wantsDrive = storageTarget === 'drive_only' || storageTarget === 'drive_and_local' || storageTarget === 'drive_and_webdav'
    const webdav = storageTarget === 'webdav_only' || storageTarget === 'drive_and_webdav'
    const drive = wantsDrive && driveAuth.isConnected()
    const fellBack = wantsDrive && !drive && !webdav
    return { drive, webdav, local: fellBack || storageTarget === 'local_only' || storageTarget === 'drive_and_local', fellBack }
  }

  /** Alle Ordner, die für einen Download Platz brauchen. */
  const diskOf = (settings) => [settings.tempDir, ...(targetsOf(settings).local ? [settings.localDir] : [])]

  /** Wie viel in Google Drive frei ist. Die Antwort gilt kurz weiter, damit nicht jede wartende Folge einzeln fragt. */
  let driveRoom = { at: 0, bytes: null }
  async function driveFree(fresh) {
    if (fresh || Date.now() - driveRoom.at > 30_000) driveRoom = { at: Date.now(), bytes: await driveService.freeBytes().catch(() => null) }
    return driveRoom.bytes
  }

  /**
   * Welches Ziel voll ist, gefragt vor dem Laden: Sonst lüde jede wartende Folge ganz herunter und scheiterte erst beim
   * Ablegen. Wie viel eine braucht, ist erst bekannt, wenn es einmal nicht reichte; bis dahin zählt eine übliche Folge.
   */
  async function fullTarget(job, settings) {
    const disk = await lowestFree(diskOf(settings))
    if (disk !== null && disk < Math.max(ROOM_FOR_ONE, job.reason === 'disk-full' ? 2 * (job.loadedBytes || 0) : 0)) return 'disk-full'
    if (!targetsOf(settings).drive) return null
    const drive = await driveFree(job.manualForce)
    return drive !== null && drive < Math.max(ROOM_FOR_ONE, job.reason === 'drive-full' ? job.totalBytes || 0 : 0) ? 'drive-full' : null
  }

  /** Ein volles Ziel hält alle Downloads auf: Jeder wartet mit dem Grund, ins Protokoll und aufs Handy kommt er einmal. */
  async function settleFull(job, reason, settings) {
    const text = missText(reason)
    await settleMiss(job, { reason, text, settings })
    if (fullTold === reason) return
    fullTold = reason
    store.addLog({ category: 'storage', level: 'warn', title: MISS_TITLES[reason], message: text })
    if (settings.notifyOnFailure) await sendNotification(MISS_TITLES[reason], text, 'warn')
  }

  /** Es wurde Platz gemacht: Was darauf gewartet hat, kommt gleich dran. */
  function roomMade() {
    const waiting = store.getQueue().filter((job) => job.status === 'retrying' && isNoRoom(job.reason))
    for (const job of waiting) store.patchQueueItem(job.id, { status: 'queued', nextRetryAt: null })
    if (waiting.length > 0) void pumpQueue()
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
    /** Abgebrochen oder kein Platz: Da hilft auch der nächste Hoster nicht. */
    const hopeless = (err) => controller.signal.aborted || Boolean(noRoomReason(err))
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
      const full = await fullTarget(job, settings)
      if (controller.signal.aborted) throw new Error('Abgebrochen')
      if (full) {
        await settleFull(job, full, settings)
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
          languagePriority: settings.languagePriority,
          hosterPriority: effectiveHosterPriority,
          maxMirrors: 6,
          strictLanguage: waitsForLanguage(job, settings),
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
          // aufgelöst werden konnte, versuchen wir bis zu vier Embeds über yt-dlp (ohne Schutzprüfungen zu umgehen).
          // Was ein Hoster gelöscht hat oder wo keiner antwortet, bekommt auch yt-dlp nicht; zuerst kommt, was nur wir
          // nicht lesen können.
          const embeds = (extracted.fallbackEmbeds ?? [])
            .filter((embed) => embed.reason !== 'not-there' && embed.reason !== 'unreachable')
            .sort((a, b) => Number(b.reason === 'no-stream') - Number(a.reason === 'no-stream'))
          if (embeds.length > 0) {
            const ytdlpTool = await resolveYtdlp()
            if (ytdlpTool) {
              for (const embed of embeds.slice(0, 4)) {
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
                  if (hopeless(embedErr)) throw embedErr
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
                  : mediaExt(stream.ext)
              const candidateFile = path.join(stageDir, `${baseTitle}.${outExt}`)
              if (leadsHome(job.url, stream.url)) throw new Error('Der Link führt ins eigene Netz')
              try {
                downloadedPath = await loadFile(stream.url, candidateFile, stream.referer)
              } catch (err) {
                const isHls = Boolean(stream.isHls) || /\.m3u8(?:$|\?)/i.test(stream.url)
                if (!isHls || hopeless(err) || !mediaTools.findFfmpeg()) throw err
                // Eine andere Verschlüsselung oder ein seltenes Format: Das kann nur FFmpeg.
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
              if (hopeless(streamErr)) throw streamErr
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
              if (hopeless(ytdlpStreamErr)) throw ytdlpStreamErr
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
            if (hopeless(ytdlpErr)) throw ytdlpErr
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
            if (hopeless(hlsErr)) throw hlsErr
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
          const urlExt = mediaExt(new URL(job.url).pathname.split('.').pop())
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
            if (hopeless(ytdlpErr)) throw ytdlpErr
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
      const to = targetsOf(settings)
      const before = job.seriesId ? store.getEpisodeIndex().downloaded[store.episodeKey(job.seriesId, job.season, job.episode)] : null
      /** Liegt dort diese Folge von früher, wird sie ersetzt. Mit einer anderen Größe ist es inzwischen etwas Eigenes. */
      const isOurs = (place, size) => (place === before?.localPath || place === before?.webdavPath) && (size === before.sizeBytes || size === 0)
      /** Der Name, unter dem die Datei dorthin kommt. `placeOf` nennt den Ort zu einem Namen, `sizeAt`, wie groß dort eine ist. */
      const nameFor = (placeOf, sizeAt) =>
        freeName(finalFileName, fileSize, async (name) => {
          const place = placeOf(name)
          if (!claim(place, job.id)) return -1
          const size = await sizeAt(place)
          return isOurs(place, size) ? null : size
        })
      /** Ab jetzt zählt der Balken, was abgelegt ist. */
      const startUpload = () => {
        const startedAt = Date.now()
        store.patchQueueItem(
          job.id,
          { status: 'uploading', progress: 0, loadedBytes: 0, totalBytes: fileSize, speedBps: 0, etaSeconds: null },
          true,
        )
        return (loaded, total) => {
          const speedBps = Math.round(loaded / Math.max(0.2, (Date.now() - startedAt) / 1000))
          store.patchQueueItem(job.id, {
            progress: total > 0 ? Math.round((loaded / total) * 100) : 100,
            loadedBytes: loaded,
            totalBytes: total,
            speedBps,
            etaSeconds: total > loaded && speedBps > 0 ? Math.round((total - loaded) / speedBps) : 0,
          })
        }
      }

      let driveFile = null
      let driveRelPath = null

      if (to.drive) {
        const onUpload = startUpload()
        let targetSegments = ['Heruntergeladen']
        let targetFolderId = null
        let driveName = finalFileName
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
        } else {
          const folderId = await driveService.ensureFolderPath(targetSegments)
          targetFolderId = folderId
          driveName = await nameFor(
            (name) => `Google Drive/${name}`,
            async (place) => (await driveService.findFileInFolder(folderId, path.posix.basename(place)))?.size ?? null,
          )
        }
        const appProperties =
          job.seriesId && typeof job.season === 'number' && typeof job.episode === 'number'
            ? hintProperties({ series: job.seriesId, season: job.season, episode: job.episode })
            : undefined

        driveFile = await driveService.uploadFileToDrive(targetSegments, driveName, downloadedPath, {
          mime,
          appProperties,
          folderId: targetFolderId,
          signal: controller.signal,
          onProgress: onUpload,
        })
        driveRelPath = `${targetSegments.join('/')}/${driveName}`
      }

      let savedLocalPath = null
      if (to.local) {
        const subDir = job.seriesTitle
          ? resolveLocalSeasonDir(settings.localDir, job.seriesTitle, job.season ?? 1, settings.localNamingScheme).dir
          : settings.localDir
        fs.mkdirSync(subDir, { recursive: true })
        savedLocalPath = path.join(subDir, await nameFor((name) => path.join(subDir, name), sizeOnDisk))
        await moveFile(downloadedPath, savedLocalPath)
      }

      let webdavRelPath = null
      const webdav = { url: settings.webdavUrl, username: settings.webdavUsername, password: settings.webdavPassword }
      if (to.webdav) {
        const onUpload = startUpload()
        const segments = job.seriesTitle
          ? [localSeriesFolderName(job.seriesTitle), localSeasonDirName(job.season ?? 1, settings.localNamingScheme)]
          : ['Heruntergeladen']
        const folder = webdavFolders(settings.webdavBasePath, segments).join('/')
        const fileName = await nameFor(
          (name) => path.posix.join(folder, name),
          // Brach der letzte Versuch mitten im Hochladen ab, liegt dort noch die halbe Datei. Die wird ersetzt.
          async (relPath) => (relPath === job.webdavPart ? null : webdavFileSize({ ...webdav, relPath, signal: controller.signal })),
        )
        store.patchQueueItem(job.id, { webdavPart: path.posix.join(folder, fileName) }, true)
        const uploaded = await uploadFileToWebdav({
          ...webdav,
          basePath: settings.webdavBasePath,
          segments,
          fileName,
          localFilePath: downloadedPath,
          mime,
          onProgress: onUpload,
          signal: controller.signal,
        })
        webdavRelPath = uploaded.relPath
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
          // Wer eine Fassung selbst aussucht, behält sie auch, wenn es später die übliche Wunschsprache gibt.
          ...(job.manualForce && job.language && job.language !== 'auto' && !job.isUpgrade ? { languageChosen: true } : {}),
          hoster: usedHoster,
        })
      }

      // Erst jetzt, wo die neue Fassung liegt und vermerkt ist, geht die alte.
      if (job.isUpgrade) {
        const left = await removeOldCopies(job, { driveFile, savedLocalPath, webdavRelPath, webdav, isOurs })
        if (left.length > 0) {
          store.addLog({
            category: 'storage',
            level: 'warn',
            title: `Alte Fassung noch da: ${finalFileName}`,
            message: `Die neue Fassung ist geladen, die alte ließ sich nicht löschen: ${left.join(', ')}.`,
            seriesId: job.seriesId,
            seriesTitle: job.seriesTitle,
            season: job.season,
            episode: job.episode,
          })
        }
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
          webdavPath: webdavRelPath,
          webdavPart: null,
          completedAt: Date.now(),
          error: null,
        },
        true,
      )

      fullTold = null
      const locationLabel = driveRelPath
        ? `Sondra/${driveRelPath}`
        : webdavRelPath
          ? `WebDAV/${webdavRelPath}`
          : savedLocalPath
      store.addLog({
        category: 'download',
        level: 'info',
        title: job.isUpgrade ? `Sprache getauscht: ${finalFileName}` : `Geladen: ${finalFileName}`,
        message: `Gespeichert unter ${locationLabel} (${(fileSize / (1024 * 1024)).toFixed(1)} MB via ${usedHoster})${to.fellBack ? ' · Google Drive nicht verbunden, lokal gesichert' : ''}.`,
        seriesId: job.seriesId,
        seriesTitle: job.seriesTitle,
        season: job.season,
        episode: job.episode,
        hoster: usedHoster,
        ...(triedHosters.length > 0 ? { triedHosters } : {}),
      })

      const place = driveRelPath ? 'Google Drive' : webdavRelPath ? 'WebDAV' : 'den Zielordner'
      if (inBatch(job)) notices.note(job, { kind: job.isUpgrade ? 'better' : 'done', bytes: fileSize, place })
      else if (settings.notifyOnComplete) await sendNotification(`Fertig: ${path.parse(finalFileName).name}`, `Der Download wurde in ${place} geladen.`, 'info')
    } catch (error) {
      // Gemessen, solange der halbe Download noch daliegt; FFmpeg sagt nicht, dass ihm der Platz ausging.
      const outOfDisk = ((await lowestFree(diskOf(settings))) ?? Infinity) < 50 * 1024 * 1024
      const full = noRoomReason(error) ?? (outOfDisk ? 'disk-full' : null)
      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {}

      // Abgebrochen wird nur von Hand – oder weil Sondra AD beendet wird: Dann beginnt der Auftrag beim nächsten Start neu.
      if (controller.signal.aborted) {
        store.patchQueueItem(job.id, stopping ? { status: 'queued', progress: 0, speedBps: 0, etaSeconds: null } : CANCELLED, true)
        return
      }
      if (full) {
        await settleFull(job, full, settings)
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
        if (inBatch(job)) notices.note(job, { kind: 'failed', why: givenUp })
        else if (settings.notifyOnFailure) await sendNotification(`Download fehlgeschlagen: ${nameOf(job)}`, givenUp, 'error')
      }
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {}
      for (const [place, jobId] of claimed) if (jobId === job.id) claimed.delete(place)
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
          const due = item.nextRetryAt && item.nextRetryAt <= now
          // Wird nicht mehr gewartet, weil die Einstellung sich änderte oder die Frist um ist, kommt die Folge gleich dran.
          if ((item.status === 'retrying' && due) || (item.status === 'waiting_language' && (due || !waitsForLanguage(item)))) {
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
          const freeBytes = await lowestFree(diskOf(cfg))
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

        // Während der Messung eben kann jemand etwas abgebrochen oder Sondra AD beendet haben: Es zählt der Stand von jetzt.
        if (stopping || holding) break
        const concurrency = Math.max(1, Math.min(4, Number(cfg.concurrency) || 1))
        const activeCount = activeControllers.size
        if (activeCount >= concurrency) break

        const eligible = store.getQueue().filter((item) => {
          if (item.status !== 'queued' || activeControllers.has(item.id)) return false
          if ((!cfg.enabled || !bwState.allowed) && !item.manualForce) return false
          if (item.seriesId) {
            const ov = cfg.seriesOverrides?.[item.seriesId]
            // Das Budget bremst nur, was von selbst dazukommt. Was jemand selbst ausgesucht hat, lädt; ein Tausch belegt nicht mehr.
            const maxGb = item.manualForce || item.isUpgrade ? 0 : Number(ov?.maxStorageGb || 0)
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
            .finally(() => {
              void pumpQueue()
              void settleNotices()
            })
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

  /** `anyLanguage`: Diese Folge wartet nicht länger auf ihre Wunschsprache und nimmt, was es gibt. */
  function retryJob(jobId, preferredHoster = null, anyLanguage = false) {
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
        ...(anyLanguage ? { anyLanguage: true } : {}),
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
    void settleNotices()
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
    void settleNotices()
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
    languageOrder,
    noteSite,
    restingSite,
    askSitesAgain,
    retryWaiting,
    roomMade,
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
    settleNotices,
    setOnQueueIdle: (fn) => {
      onQueueIdle = typeof fn === 'function' ? fn : null
    },
    getActiveCount: () => activeControllers.size,
  }
}
