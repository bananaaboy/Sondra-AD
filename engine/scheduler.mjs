import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  checkAniworldOnlineUpdates,
  extractAnimeKaizen,
  extractAniworldSeason,
  extractDirectMedia,
  extractGoogleDrive,
  extractPodcast,
  fewAtOnce,
  isAnimeKaizenUrl,
  isAniworldSeasonUrl,
  isAniworldUrl,
  isGoogleDriveUrl,
  isPodcastOrRssUrl,
} from '../api/extractors.js'
import { windowsTool } from './programs.mjs'
import {
  archiveSeasonPath,
  buildAniworldEpisodeUrl,
  deriveLinkTitle,
  aniworldSeriesPath,
  hintProperties,
  isArchivedInSondra,
  isEpisodeWatched,
  lastActivityAt,
  mergeOnlineSeasons,
  seasonFolderName,
  seasonPath,
  localSeriesFolderName,
  upgradeStoredSeriesUrl,
  urlsMatchSeries,
} from '../shared/merklisteMerge.mjs'
import { restsOn, todayYmd } from '../shared/calendarRules.mjs'
import { sniffMediaFile } from './mediaCheck.mjs'
import { reachedCheck } from './releaseCalendar.mjs'
import { dispatchPushNotifications } from './pushNotify.mjs'
import { resolveBindIpv4 } from './mediaTools.mjs'
import { formatEpisodeTag, freeName, sizeOnDisk } from './downloaderWorker.mjs'
import { isSiteTrouble, MISS_TITLES, missText, reasonOf, waitFor } from './reasons.mjs'

export function normalizeInputUrl(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[:/?#].*)?$/i.test(trimmed)) {
    return `https://${trimmed}`
  }
  return trimmed
}

export function computeNextShutdownAt(timeStr, nowMs = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '').trim())
  if (!m) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null
  }
  const d = new Date(nowMs)
  d.setHours(hour, minute, 0, 0)
  if (d.getTime() <= nowMs) {
    d.setDate(d.getDate() + 1)
  }
  return d.getTime()
}

function defaultExecuteSystemPowerAction(action) {
  if (process.platform === 'win32') {
    if (action === 'hibernate') {
      spawn(windowsTool('shutdown.exe'), ['/h'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
      return
    }
    if (action === 'sleep') {
      spawn(windowsTool('rundll32.exe'), ['powrprof.dll,SetSuspendState', '0,1,0'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref()
      return
    }
    spawn(windowsTool('shutdown.exe'), ['/s', '/t', '0'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    return
  }
  if (process.platform === 'darwin') {
    const cmd = action === 'sleep' ? 'tell application "System Events" to sleep' : 'tell application "System Events" to shut down'
    spawn('osascript', ['-e', cmd], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  const verb = action === 'sleep' ? 'suspend' : action === 'hibernate' ? 'hibernate' : 'poweroff'
  spawn('systemctl', [verb], { detached: true, stdio: 'ignore' }).unref()
}

const HOUR = 60 * 60_000
const GB = 1024 ** 3

/** „812,4 MB“, ab einem Gigabyte „3,25 GB“. */
const sizeText = (bytes) => (bytes >= GB ? `${(bytes / GB).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`).replace('.', ',')

const amount = (count, one, many) => `${count} ${count === 1 ? one : many}`

/** Abstand zwischen zwei Runden durch die Merkliste. */
const checkEvery = (cfg) => Math.max(5, Number(cfg.checkIntervalMinutes) || 30) * 60_000

/** Der Takt. Bei jedem fragt Sondra AD Google Drive kurz, ob sich an den Serien etwas geändert hat. */
const TICK = 15_000
/** Antwortet Drive nicht, wird der Blick dorthin seltener: höchstens so lange. */
const LOOK_REST = 5 * 60_000
/** Kein einzelner Schritt darf die Prüfung aufhalten: Danach geht es ohne ihn weiter. */
const STEP_LIMIT = 3 * 60_000
const SERIES_LIMIT = 5 * 60_000
/** Welche Folgen schon in Drive liegen, muss vor einer Prüfung bekannt sein: Darauf wartet sie länger. */
const TREE_LIMIT = 10 * 60_000

/** Ist es wieder so weit? Auch, wenn `last` in der Zukunft liegt, weil jemand die Uhr zurückgestellt hat. */
const elapsed = (now, last, every) => last > now || now - last >= every

/** Wartet höchstens `ms` auf einen Schritt. */
async function limited(step, ms) {
  let timer = null
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Hat zu lange gedauert und wird später wiederholt.'), { code: 'timeout' })), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([step, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Woran eine Prüfung scheiterte, das bald vorbei sein kann. */
const isPassing = (reason) => isSiteTrouble(reason) || reason === 'error'

/** Was sich nicht prüfen ließ, in Sätzen; gleiche Gründe zusammengefasst. */
function unreadLine(unread) {
  const groups = new Map()
  for (const { title, text } of unread) groups.set(text, [...(groups.get(text) ?? []), title])
  return [...groups]
    .map(([text, titles]) => `${titles.length > 3 ? `${titles.length} Serien` : titles.map((title) => `„${title}“`).join(', ')} nicht geprüft: ${text}`)
    .join(' ')
}

/**
 * Wie lange eine Serie nach einer Prüfung ruht, wenn sie von selbst an der Reihe ist: In der Pause
 * oder vor dem Start kommt nichts Neues, bei fertigen Serien selten. Alles andere jedes Mal.
 */
export function restAfterCheck(item, now = Date.now()) {
  if (restsOn(item, todayYmd(new Date(now)))) return 24 * HOUR
  return item.status === 'done' ? 6 * HOUR : 0
}

/** So viele geladene Folgen fragt eine Runde höchstens nach einer besseren Sprachfassung. */
const UPGRADE_ASKS = 8
/** So heißen die Fassungen in Meldungen. */
const LANGUAGE_NAMES = { ger_dub: 'Deutsch', ger_sub: 'Deutsch mit Untertiteln', eng_sub: 'Englisch mit Untertiteln' }
/** Wann welche Folge zuletzt nach ihrer Sprache gefragt wurde. */
const ASKED_FILE = 'sprachen.json'

const MEDIA_FILE = /([^/]+)\.(?:mp4|m4v|mkv|webm|mov|avi|mp3|m4a|flac|ogg|opus|wav)$/i

/** Wie ein Link ohne Serie heißt: wie seine Datei. Eine Seite verrät ihren Titel erst beim Laden (`unnamed`). */
export function nameOfLink(url, mode) {
  const { hostname, pathname } = new URL(url)
  const file = MEDIA_FILE.exec(pathname)?.[1]
  if (!file) return { title: `${mode === 'audio' ? 'Audio' : 'Video'} von ${hostname.replace(/^www\./, '')}`, unnamed: true }
  let title = file
  try {
    title = decodeURIComponent(file)
  } catch {}
  return { title: title.replace(/[-_+\s]+/g, ' ').trim() || file, unnamed: false }
}

export function createScheduler({
  store,
  driveAuth,
  driveService,
  mediaTools,
  worker,
  calendarStore = null,
  releases = null,
  sharedFiles = null,
  onNotify = null,
  onPowerAction = defaultExecuteSystemPowerAction,
}) {
  let checkRunning = false
  let pendingFullCheck = false
  /** Serien, die sofort dran sind: neu aus Sondra, dort geändert, oder ihre Folge ist eben erschienen. */
  const urgent = new Set()
  /** Was gerade läuft. Jede Aufgabe hat ihre eigene Spur, damit eine langsame keine andere aufhält. */
  const lanes = new Set()
  /** Der Abgleich mit Drive, der gerade läuft. Wer ihn braucht, wartet auf ihn, statt einen zweiten zu beginnen. */
  let treeSync = null
  /** Kam eben eine Serie dazu, können Folgen von ihr schon in Drive liegen. */
  let treeStale = false
  let upgradeRunning = false
  let cleanupRunning = false
  let archiveRunning = false
  let tickTimer = null
  /** So oft hintereinander antwortete in einer Runde eine Seite nicht. */
  let troubledRounds = 0
  /** Wann eine Serie hier zuletzt geprüft wurde, und wann zuletzt versucht (auch ohne Antwort). */
  const checkedAt = new Map()
  const triedAt = new Map()
  const askedUpgradeAt = new Map(Object.entries(store.vault.readJson(ASKED_FILE, null) ?? {}))
  /** Die letzte vollständige Staffelliste je Serie, siehe `readOnline`. */
  const lastOnline = new Map()

  function shouldWatchSeries(item, cfg) {
    // In Sondra archiviert: keine automatischen Downloads mehr, auch nicht bei eigener Regel hier.
    if (isArchivedInSondra(item)) return false
    const override = cfg.seriesOverrides?.[item.id]
    if (override && typeof override.enabled === 'boolean') return override.enabled
    if (!item.url) return false
    const status = item.status || 'watching'
    if (status === 'dropped') return false
    return Array.isArray(cfg.watchStatuses) ? cfg.watchStatuses.includes(status) : status === 'watching'
  }

  function selectEpisodesForSeries(item, discoveredSeasons, cfg) {
    const override = cfg.seriesOverrides?.[item.id] || {}
    const seasonRules = override.seasonRules && typeof override.seasonRules === 'object' ? override.seasonRules : null
    const backlogMode = override.backlogMode || cfg.backlogMode || 'from_current'
    const lookahead =
      typeof override.lookaheadLimit === 'number' ? override.lookaheadLimit : Number(cfg.lookaheadLimit) || 0

    // Was Sondra AD selbst zuletzt gesehen hat. Der Stand auf der Serie reicht nicht: Prüft Sondra
    // auf einem anderen Gerät zuerst, stünde die neue Folge dort schon und gälte hier nie als neu.
    const prevOnline = store.getMerkMeta().seenOnline?.[item.id] ?? item.onlineAvailable
    const status = item.status || 'watching'
    const curSeason = typeof item.season === 'number' ? item.season : 1
    const curEpisode = typeof item.episode === 'number' && item.episode > 0 ? item.episode : 1

    const hasRegularSeasons = discoveredSeasons.some((s) => s.number > 0 && typeof s.episodes === 'number' && s.episodes > 0)
    const allowSeasonZero =
      curSeason === 0 ||
      seasonRules?.['0']?.enabled === true ||
      !hasRegularSeasons ||
      (backlogMode === 'all_unwatched' && seasonRules?.['0']?.enabled !== false)

    const candidates = []
    const sortedSeasons = [...discoveredSeasons]
      .filter((s) => (s.number > 0 || (s.number === 0 && allowSeasonZero)) && typeof s.episodes === 'number' && s.episodes > 0)
      .sort((a, b) => a.number - b.number)

    for (const s of sortedSeasons) {
      const sRule = seasonRules ? (seasonRules[String(s.number)] ?? seasonRules[s.number] ?? null) : null
      if (sRule && sRule.enabled === false) continue

      const fromEp = typeof sRule?.fromEpisode === 'number' && sRule.fromEpisode > 0 ? sRule.fromEpisode : null
      const toEp = typeof sRule?.toEpisode === 'number' && sRule.toEpisode > 0 ? sRule.toEpisode : null
      const maxEp = typeof sRule?.maxEpisodes === 'number' && sRule.maxEpisodes > 0 ? sRule.maxEpisodes : null
      // Nur eine explizite Folgen-Spanne (oder gezielt aktivierte Filme) überschreibt „Ab aktuellem Stand“;
      // ein reines maxEpisodes-Limit begrenzt nur die Anzahl ab dem aktuellen Stand.
      const hasExplicitSeasonRule = Boolean(sRule && sRule.enabled === true && (fromEp || toEp || s.number === 0))

      let existingInSeason = 0
      if (maxEp) {
        for (let epCheck = 1; epCheck <= s.episodes; epCheck += 1) {
          if (store.hasEpisode(item.id, s.number, epCheck)) existingInSeason += 1
        }
      }
      let addedInSeason = 0

      for (let ep = 1; ep <= s.episodes; ep += 1) {
        if (fromEp && ep < fromEp) continue
        if (toEp && ep > toEp) continue
        if (maxEp && existingInSeason + addedInSeason >= maxEp) break
        if (isEpisodeWatched(item, s.number, ep)) continue
        if (store.hasEpisode(item.id, s.number, ep) || store.isSkipped(item.id, s.number, ep)) continue

        const isBrandNewOnline = prevOnline
          ? s.number > prevOnline.maxSeason ||
            (s.number === prevOnline.maxSeason && ep > prevOnline.maxEpisode)
          : false

        if (!hasExplicitSeasonRule) {
          if (status === 'done') {
            const knownSeasons = Array.isArray(item.seasons) ? item.seasons : []
            if (knownSeasons.length > 0) {
              const knownSeason = knownSeasons.find((ks) => ks.number === s.number)
              const beyondKnown =
                !knownSeason ||
                (typeof knownSeason.episodes === 'number' && ep > knownSeason.episodes) ||
                isBrandNewOnline
              if (!beyondKnown) continue
            } else {
              const beyondKnown = prevOnline
                ? isBrandNewOnline
                : s.number > curSeason || (s.number === curSeason && ep > curEpisode)
              if (!beyondKnown) continue
            }
          } else if (backlogMode === 'new_only') {
            if (!prevOnline) continue
            if (!isBrandNewOnline) continue
          } else if (backlogMode === 'from_current') {
            if (s.number < curSeason) continue
            if (s.number === curSeason && ep < curEpisode) continue
          }
        }

        candidates.push({ season: s.number, episode: ep })
        addedInSeason += 1
      }
    }

    if (lookahead > 0 && candidates.length > lookahead) {
      return candidates.slice(0, lookahead)
    }
    return candidates
  }

  /**
   * Was es online gibt. Alle Staffeln zu zählen kostet je eine Seite; von selbst wird deshalb nur
   * die neueste angesehen, solange keine weitere dazukommt und die volle Liste jünger als ein
   * halber Tag ist.
   */
  async function readOnline(item, { full, localAddress, report }) {
    const targetUrl = normalizeInputUrl(item.url)
    const had = lastOnline.get(item.id)
    if (!full && had?.url === targetUrl && Date.now() - had.at < 12 * HOUR) {
      const quick = await checkAniworldOnlineUpdates(targetUrl, { localAddress, report })
      if (!quick) return null
      if (quick.maxSeason === had.maxSeason) {
        const seasons = had.seasons.map((s) =>
          s.number === quick.maxSeason ? { ...s, episodes: Math.max(s.episodes, quick.maxEpisode) } : s,
        )
        return { ...quick, seasons }
      }
    }
    const online = await checkAniworldOnlineUpdates(targetUrl, { fullMetadata: true, localAddress, report })
    if (online?.seasons?.length > 0 && online.seasons.every((s) => typeof s.episodes === 'number' && s.episodes > 0)) {
      const url = upgradeStoredSeriesUrl(targetUrl, online.canonicalUrl)
      lastOnline.set(item.id, { url, at: Date.now(), maxSeason: online.maxSeason, seasons: online.seasons })
    }
    return online
  }

  /** Reiht ein, was eine Adresse hat, und sagt, wie viele dadurch neu dran sind. */
  const enqueueAll = (jobs) => worker.enqueueJobs(jobs.filter((job) => job.url)).filter((res) => res.added || res.woken).length

  /** Die Sprache einer Serie laut Merkliste; „Automatisch“ heißt dort: wie in den Einstellungen. */
  const wishOf = (item) => (item.language !== 'auto' ? item.language : undefined)
  const languageOrderOf = (item) => worker.languageOrder({ seriesId: item.id, language: wishOf(item) })

  /** Ließ sich die Seite einer Serie nicht lesen, sagt `text` in einem Satz, warum. */
  async function checkSingleSeries(item, cfg, { full = true, retryFailed = false } = {}) {
    const localAddress = resolveBindIpv4(cfg.bindAddress)
    const itemUrl = normalizeInputUrl(item.url)
    const report = {}
    const unread = (reason = report.reason ?? report.last ?? 'no-episodes') => ({ checked: false, queued: 0, reason, text: missText(reason, itemUrl) })
    if (!itemUrl) return { checked: false, queued: 0 }
    if (!/^https?:\/\//i.test(itemUrl) || !URL.canParse(itemUrl)) {
      return { checked: false, queued: 0, reason: 'no-link', text: 'Der Link dieser Serie ist keine Adresse, die sich öffnen lässt.' }
    }
    const itemMode = item.mode === 'audio' ? 'audio' : undefined

    if (isAniworldUrl(itemUrl)) {
      const online = await readOnline({ ...item, url: itemUrl }, { full, localAddress, report })
      if (!online || !Array.isArray(online.seasons)) {
        const missed = unread(reasonOf(report))
        worker.noteSite(itemUrl, missed.reason)
        return missed
      }
      worker.noteSite(itemUrl, null)

      const toDownload = selectEpisodesForSeries(item, online.seasons, cfg)

      const updatedOnlineInfo = {
        maxSeason: online.maxSeason,
        maxEpisode: online.maxEpisode,
        checkedAt: Date.now(),
        hasNew: toDownload.length > 0,
      }

      let metadataChanged = false
      let seriesUrl = itemUrl
      const nextItems = store.getMerkItems().map((entry) => {
        if (entry.id !== item.id) return entry
        // Den Stand von jetzt nehmen: Während der Prüfung kann ein Abgleich die Serie geändert haben.
        const { seasons, changed } = mergeOnlineSeasons(entry, online.seasons)
        const reopen = entry.status === 'done' && toDownload.length > 0
        const newCover = Boolean(online.coverUrl && !entry.cover)
        // Umgezogene Seiten und umbenannte Serien: Der Link in der Merkliste zieht mit um.
        seriesUrl = online.canonicalUrl ? upgradeStoredSeriesUrl(itemUrl, online.canonicalUrl) : itemUrl
        metadataChanged = changed || reopen || newCover || seriesUrl !== entry.url
        return {
          ...entry,
          url: seriesUrl,
          ...(changed ? { seasons } : {}),
          onlineAvailable: updatedOnlineInfo,
          status: reopen ? 'watching' : entry.status,
          ...(newCover ? { cover: online.coverUrl } : {}),
          // Nur eine Winzigkeit neuer: Eine Änderung von Hand in Sondra muss immer gewinnen.
          ...(metadataChanged ? { updatedAt: entry.updatedAt + 1 } : {}),
        }
      })
      store.saveMerkliste(nextItems)
      const seenBefore = store.getMerkMeta().seenOnline ?? {}
      const had = seenBefore[item.id]
      const later = had && (online.maxSeason > had.maxSeason || (online.maxSeason === had.maxSeason && online.maxEpisode > had.maxEpisode))
      store.updateMerkMeta({
        seenOnline: {
          ...seenBefore,
          [item.id]: {
            maxSeason: online.maxSeason,
            maxEpisode: online.maxEpisode,
            ...(later ? { newAt: Date.now() } : had?.newAt ? { newAt: had.newAt } : {}),
          },
        },
      })

      const queued = enqueueAll(
        toDownload.map(({ season, episode }) => ({
          url: buildAniworldEpisodeUrl(seriesUrl, season, episode),
          title: `${item.title} - ${formatEpisodeTag(season, episode)}`,
          seriesId: item.id,
          seriesTitle: item.title,
          season,
          episode,
          language: wishOf(item),
          mode: itemMode,
          videoPref: item.videoPref !== 'untouched' ? item.videoPref : undefined,
          retryFailed,
        })),
      )
      return { checked: true, queued, metadataChanged }
    }

    if (isPodcastOrRssUrl(itemUrl)) {
      const feed = await extractPodcast(itemUrl, { localAddress, report })
      if (!feed || !Array.isArray(feed.items)) return unread()
      const ordered = [...feed.items].reverse()
      const discovered = [{ number: 1, episodes: ordered.length }]
      const queued = enqueueAll(
        selectEpisodesForSeries(item, discovered, cfg).map(({ episode }) => ({
          url: ordered[episode - 1]?.url,
          title: ordered[episode - 1]?.title || `${item.title} - Folge ${episode}`,
          seriesId: item.id,
          seriesTitle: item.title,
          season: 1,
          episode,
          mode: itemMode || 'audio',
          retryFailed,
        })),
      )
      return { checked: true, queued, metadataChanged: false }
    }

    if (/[?&]list=|\/playlist\b|\/sets\//i.test(itemUrl)) {
      const pl = await mediaTools.listPlaylistEntries(itemUrl)
      if (!pl || !Array.isArray(pl.entries)) return unread()
      const discovered = [{ number: item.season || 1, episodes: pl.entries.length }]
      const queued = enqueueAll(
        selectEpisodesForSeries(item, discovered, cfg).map(({ season, episode }) => ({
          url: pl.entries[episode - 1]?.url,
          title: pl.entries[episode - 1]?.title || `${item.title} - Folge ${episode}`,
          seriesId: item.id,
          seriesTitle: item.title,
          season,
          episode,
          mode: itemMode,
          retryFailed,
        })),
      )
      return { checked: true, queued, metadataChanged: false }
    }

    const season = item.season || 1
    const episode = item.episode || 1
    const wanted = !isEpisodeWatched(item, season, episode) && !store.hasEpisode(item.id, season, episode) && !store.isSkipped(item.id, season, episode)
    const queued = wanted
      ? enqueueAll([{ url: itemUrl, title: item.title, seriesId: item.id, seriesTitle: item.title, season, episode, mode: itemMode, retryFailed }])
      : 0
    return { checked: true, queued, metadataChanged: false }
  }

  async function resolveDriveTarget(root, seriesId, title, season) {
    if (typeof driveService.resolveSeasonFolder === 'function') {
      return driveService.resolveSeasonFolder({ root, seriesId: seriesId || null, seriesTitle: title, season })
    }
    const segments = root === 'Archiv' ? archiveSeasonPath(title, season) : seasonPath(title, season)
    return { segments, folderId: null }
  }

  let mediaRepairRunning = false

  /**
   * Repariert bereits hochgeladene, nicht abspielbare Folgen:
   * MPEG-TS unter ".mp4" wird verlustfrei in echtes MP4 umgepackt und an
   * derselben Stelle ersetzt; HTML-/Text-Müll kommt in den Papierkorb und wird neu geladen.
   */
  async function repairBrokenDriveMedia() {
    if (mediaRepairRunning || !driveAuth.isConnected()) return { repaired: 0, requeued: 0 }
    const tree = driveService.getLastSyncedTree?.()
    if (!tree) return { repaired: 0, requeued: 0 }
    mediaRepairRunning = true
    let repaired = 0
    let requeued = 0
    try {
      const broken = await driveService.findBrokenDriveMedia(tree).catch(() => [])
      for (const f of broken) {
        const where = f.path || f.name
        if (f.kind === 'ts') {
          const workDir = path.join(store.getConfig().tempDir, `reparatur-${f.id}`)
          try {
            fs.mkdirSync(workDir, { recursive: true })
            const src = path.join(workDir, 'quelle.ts')
            const out = path.join(workDir, 'fertig.mp4')
            await driveService.downloadFileToLocal(f, src)
            const ok = await mediaTools.remuxToMp4({ inputFile: src, outputFile: out })
            if (ok && sniffMediaFile(out) === 'mp4') {
              const updated = await driveService.uploadFileToDrive([], f.name, out, {
                folderId: (f.parents ?? [])[0],
                mime: 'video/mp4',
                replaceExisting: true,
              })
              driveService.markMediaChecked(updated)
              repaired += 1
              store.addLog({
                category: 'download',
                title: `Folge repariert: ${f.name}`,
                message: `${where} war ein HLS-Mitschnitt (MPEG-TS) mit .mp4-Endung und wurde verlustfrei in ein abspielbares MP4 umgepackt.`,
              })
              continue
            }
            driveService.markMediaChecked(f)
            store.addLog({
              category: 'download',
              level: 'warn',
              title: `Reparatur nicht möglich: ${f.name}`,
              message: `${where} ist ein HLS-Mitschnitt, der sich nicht in ein MP4 umpacken ließ. Die Datei bleibt, wie sie ist.`,
            })
          } catch (err) {
            store.addLog({
              category: 'download',
              level: 'warn',
              title: `Reparatur fehlgeschlagen: ${f.name}`,
              message: String(err?.message ?? err),
            })
          } finally {
            try {
              fs.rmSync(workDir, { recursive: true, force: true })
            } catch {}
          }
          // Darin ist ein Video, also bleibt es liegen, auch wenn das Umpacken nicht ging.
          continue
        }
        if (!f.hint) {
          driveService.markMediaChecked(f)
          continue
        }
        try {
          await driveService.setTrashed(f.id, true)
          store.unmarkEpisode(f.hint.series, f.hint.season, f.hint.episode)
          requeued += 1
          store.addLog({
            category: 'download',
            level: 'warn',
            title: `Defekte Folge entfernt: ${f.name}`,
            message: `${where} enthielt kein abspielbares Video und liegt jetzt im Google-Drive-Papierkorb. Die Folge wird bei der nächsten Prüfung neu geladen.`,
            seriesId: f.hint.series,
            season: f.hint.season,
            episode: f.hint.episode,
          })
        } catch {}
      }
    } finally {
      mediaRepairRunning = false
    }
    return { repaired, requeued }
  }

  /**
   * Merkt sich je Serie, warum ihre Seite nicht zu lesen war – die Merkliste zeigt es dort. Ins Protokoll kommt es nur
   * beim ersten Mal, und nur, was an der Serie liegt: Antwortet eine ganze Seite nicht, steht das dort schon.
   */
  function noteUnread(checkedIds, unread, { log }) {
    const before = store.getMerkMeta().unread ?? {}
    const still = new Set(store.getMerkItems().filter((item) => shouldWatchSeries(item, store.getConfig())).map((item) => item.id))
    const next = Object.fromEntries(Object.entries(before).filter(([id]) => still.has(id) && !checkedIds.has(id)))
    for (const { id, title, reason, text } of unread) {
      next[id] = { reason, text, at: Date.now() }
      if (!log || before[id]?.reason === reason || isSiteTrouble(reason)) continue
      store.addLog({
        category: 'sync',
        level: 'warn',
        title: `${MISS_TITLES[reason] ?? 'Nicht geprüft'}: ${title}`,
        message: text,
        seriesId: id,
        seriesTitle: title,
      })
    }
    if (unread.length > 0 || Object.keys(next).length < Object.keys(before).length) store.updateMerkMeta({ unread: next })
  }

  /** `only`: Nur diese Serien sind dran, weil ihre Seite in der letzten Runde nicht antwortete. */
  async function runCheckCycle({ reason = 'auto', seriesId = null, only = null } = {}) {
    // Nur ein Teil der Serien: Die nächste große Runde bleibt, wo sie war.
    const partial = Boolean(only) || reason === 'arrived'
    if (checkRunning) return { ok: false, busy: true }
    checkRunning = true
    store.events.emit('status', { checking: true })
    try {
      const cfg = store.getConfig()
      const byHand = reason === 'manual'
      // Zur Erscheinungszeit geht es nur um diese eine Serie, und das bis zu sechsmal hintereinander.
      if (driveAuth.isConnected() && reason !== 'release' && reason !== 'arrived') {
        // Räumt eben jemand auf, zählte ein Blick in die Ordner mit, was gerade gelöscht wird. Klappt der Abgleich nicht,
        // steht der Grund bei den Serien (`noteSync`), und geprüft wird mit dem Stand von hier.
        await syncTree({ tree: !cleanupRunning && !archiveRunning })
        await limited(repairBrokenDriveMedia(), STEP_LIMIT).catch(() => null)
      }

      if (byHand && seriesId) store.clearSkipped(seriesId)
      // Von Hand angestoßen heißt: wirklich noch einmal fragen, auch wenn eine Seite eben nicht antwortete.
      if (byHand) worker.askSitesAgain()
      const items = store.getMerkItems()
      const targets = seriesId
        ? items.filter((i) => i.id === seriesId && i.url && !isArchivedInSondra(i))
        : items.filter(
            (i) =>
              reason !== 'arrived' &&
              shouldWatchSeries(i, cfg) &&
              (!only || only.has(i.id)) &&
              (byHand || elapsed(Date.now(), checkedAt.get(i.id) ?? 0, restAfterCheck(i))),
          )

      let totalQueued = 0
      let merkChanged = false
      let asked = false
      const checked = new Set()
      /** Serien, deren Seite nicht zu lesen war: `{ id, title, reason, text }`. */
      const unread = []

      const todo = targets.map((item) => item.id)
      /** Eilige zuerst, auch wenn sie erst während der Runde dazukommen. */
      const nextId = () => {
        if (seriesId || urgent.size === 0) return todo.shift()
        const [id] = urgent
        urgent.delete(id)
        if (todo.includes(id)) todo.splice(todo.indexOf(id), 1)
        return id
      }
      // Was von einer neuen Serie schon in Drive liegt, soll nicht noch einmal laden.
      const knowTree = async () => {
        if (!treeStale || !driveAuth.isConnected() || cleanupRunning || archiveRunning) return
        treeStale = false
        await syncTree()
      }

      for (let id = nextId(); id; id = nextId()) {
        const current = store.getMerkItems().find((i) => i.id === id)
        if (!current?.url || isArchivedInSondra(current)) continue
        await knowTree()
        const link = normalizeInputUrl(current.url)
        // Antwortet eine Seite gerade nicht, kostete jede weitere Serie dort nur Zeit.
        const resting = isAniworldUrl(link) ? worker.restingSite(link) : null
        if (resting) {
          unread.push({ id: current.id, title: current.title, reason: resting.reason, text: missText(resting.reason, link) })
          continue
        }
        if (asked) await new Promise((r) => setTimeout(r, 800))
        asked = true
        triedAt.set(current.id, Date.now())
        try {
          const res = await limited(checkSingleSeries(current, cfg, { full: byHand, retryFailed: Boolean(byHand && seriesId) }), SERIES_LIMIT)
          if (res.checked) {
            checked.add(current.id)
            checkedAt.set(current.id, Date.now())
          } else if (res.reason) {
            unread.push({ id: current.id, title: current.title, reason: res.reason, text: res.text })
          }
          totalQueued += res.queued
          if (res.metadataChanged) merkChanged = true
        } catch (err) {
          const slow = err?.code === 'timeout'
          unread.push({ id: current.id, title: current.title, reason: slow ? 'unreachable' : 'error', text: slow ? missText('unreachable', link) : String(err?.message ?? err) })
        }
      }
      const checkedSeries = checked.size
      // Von Hand geprüft, steht es unten schon im Ergebnis.
      noteUnread(checked, unread, { log: !byHand })

      if (merkChanged && driveAuth.isConnected()) {
        await limited(driveService.pushMerkliste(), STEP_LIMIT).catch(() => {})
      }

      if (!seriesId) {
        const now = Date.now()
        const hasMonitored = items.some((i) => shouldWatchSeries(i, cfg))
        // Wenn noch keine überwachte Serie vorhanden ist (z. B. direkt nach Start vor dem
        // ersten Drive-Abgleich), keinen 30-Minuten-Sperrstempel setzen.
        if (hasMonitored || byHand) {
          const every = checkEvery(cfg)
          const meta = store.getMerkMeta()
          const roundAt = partial ? (meta.lastRoundAt ?? now) : now
          // Lag es an einer Seite, kommt das Versäumte bald noch einmal dran: Nach dem Aufwachen ist das Netz oft erst
          // Sekunden später da, und bis zur nächsten Runde können es Stunden sein.
          const trouble = unread.find((miss) => isPassing(miss.reason))
          // Ging hier alles, wartet eine andere Serie aber noch auf ihren neuen Versuch, bleibt der stehen.
          const othersWait = partial && !trouble && Object.values(meta.unread ?? {}).some((miss) => isPassing(miss.reason))
          if (!othersWait) troubledRounds = trouble ? troubledRounds + 1 : 0
          store.updateMerkMeta({
            lastRoundAt: roundAt,
            ...(checkedSeries > 0 || !trouble ? { lastCheckAt: now } : {}),
            nextCheckAt: trouble
              ? Math.min(roundAt + every, now + waitFor(trouble.reason, troubledRounds))
              : othersWait
                ? Math.min(roundAt + every, meta.nextCheckAt || Infinity)
                : roundAt + every,
          })
        }
      }

      if (totalQueued > 0 || byHand) {
        const missed = unreadLine(unread)
        store.addLog({
          category: 'sync',
          level: unread.length > 0 ? 'warn' : 'info',
          title:
            totalQueued > 0
              ? `${amount(totalQueued, 'neue Folge', 'neue Folgen')} eingereiht`
              : checkedSeries === 0
                ? unread.length === 0
                  ? 'Nichts zu prüfen'
                  : 'Prüfung nicht möglich'
                : unread.length === 0
                  ? 'Serien geprüft — alles aktuell'
                  : `Serien geprüft — ${amount(unread.length, 'Serie', 'Serien')} nicht lesbar`,
          message: [checkedSeries > 0 || unread.length === 0 ? `${amount(checkedSeries, 'Serie', 'Serien')} überprüft.` : '', missed].filter(Boolean).join(' '),
        })
      }

      void worker.pumpQueue()
      return { ok: true, checkedSeries, totalQueued, unread }
    } finally {
      checkRunning = false
      store.events.emit('status', { checking: false })
      if (pendingFullCheck || urgent.size > 0) {
        const reason = pendingFullCheck ? 'auto' : 'arrived'
        pendingFullCheck = false
        setTimeout(() => void runCheckCycle({ reason }).catch(() => {}), 0).unref?.()
      }
    }
  }

  /** Gleicht die Serien ab und sieht nach, welche Folgen in Drive liegen. Hängt es, geht es nach einer Weile ohne weiter. */
  async function syncTree({ tree = true } = {}) {
    treeSync ??= driveService
      .syncMerkliste({ tree })
      .then(() => {
        if (tree) treeStale = false
      })
      .catch(() => {})
      .finally(() => {
        treeSync = null
      })
    await limited(treeSync, TREE_LIMIT).catch(() => {})
  }

  /** Diese Serien kommen gleich dran: in der laufenden Runde als Nächste, sonst in einer eigenen. */
  function checkFirst(ids) {
    for (const id of ids) {
      checkedAt.delete(id)
      urgent.add(id)
    }
    if (checkRunning || urgent.size === 0) return
    const { lastRoundAt, lastCheckAt } = store.getMerkMeta()
    // Gab es noch keine Runde, ist gleich alles dran.
    void runCheckCycle({ reason: lastRoundAt ?? lastCheckAt ? 'arrived' : 'auto' }).catch(() => {})
  }

  /** Nach einem Abgleich: Was in Sondra dazukam oder dort andere Folgen dran sind, wird gleich geprüft. */
  function seriesArrived({ news = [], changed = [] } = {}) {
    if (news.length + changed.length === 0) return
    const cfg = store.getConfig()
    const items = new Map(store.getMerkItems().map((item) => [item.id, item]))
    const fresh = news.map((id) => items.get(id)).filter(Boolean)
    if (fresh.length > 0) {
      treeStale = true
      const [first] = fresh
      store.addLog({
        category: 'sync',
        title: fresh.length === 1 ? `Neue Serie aus Sondra: ${first.title}` : `${fresh.length} neue Serien aus Sondra`,
        message: !cfg.enabled
          ? 'Die automatischen Downloads sind angehalten.'
          : fresh.some((item) => shouldWatchSeries(item, cfg))
            ? 'Sondra AD sieht gleich nach, welche Folgen es gibt.'
            : fresh.length === 1
              ? 'Mit ihrem Status wird sie nicht überwacht.'
              : 'Mit ihrem Status werden sie nicht überwacht.',
        ...(fresh.length === 1 ? { seriesId: first.id, seriesTitle: first.title } : {}),
      })
    }
    if (!cfg.enabled || !tickTimer) return
    checkFirst([...new Set([...news, ...changed])].filter((id) => items.has(id) && shouldWatchSeries(items.get(id), cfg)))
  }

  function requestCheck({ reason = 'auto', seriesId = null } = {}) {
    if (seriesId) {
      checkedAt.delete(seriesId)
    } else {
      checkedAt.clear()
    }
    if (checkRunning) {
      if (seriesId) urgent.add(seriesId)
      else pendingFullCheck = true
      return Promise.resolve({ ok: true, deferred: true })
    }
    return runCheckCycle({ reason, seriesId }).catch(() => ({ ok: false }))
  }

  /** Nach neuen Regeln: Was davon überwacht wird, kommt gleich dran. Alles andere lädt nur auf Wunsch. */
  function rulesChanged(seriesIds) {
    const cfg = store.getConfig()
    if (!cfg.enabled || !tickTimer) return
    checkFirst(store.getMerkItems().filter((item) => seriesIds.includes(item.id) && shouldWatchSeries(item, cfg)).map((item) => item.id))
  }

  /** Die Serie der Merkliste, zu der eine Adresse gehört. */
  const seriesOfUrl = (url) => store.getMerkItems().find((item) => item.url && urlsMatchSeries(item.url, url))

  /** Folgen einer Staffel (0 = Filme) von Hand. Mit `known`, der Serie der Merkliste, bleibt liegen, was schon geladen ist. */
  function enqueueSeason({ known, seriesId = known?.id, title, season, episodes, ...wishes }) {
    const missing = episodes.filter((ep) => !known || !worker.isLoaded(known.id, season, ep.episode, wishes.language))
    const count = enqueueAll(
      missing.map(({ url, episode, name }) => ({
        url,
        title: [title, formatEpisodeTag(season, episode), name].filter(Boolean).join(' - '),
        seriesId,
        seriesTitle: title,
        season,
        episode,
        ...wishes,
        manualForce: true,
      })),
    )
    // Was schon in der Warteschlange stand, ist weder neu noch geladen.
    return { count, skipped: episodes.length - missing.length, already: missing.length - count }
  }

  /** Die Folgen einer gelesenen Staffel; `name` ist nur der Name der Folge, ohne Serie und Nummer davor. */
  const episodesOf = (info) =>
    info.items.map(({ url, title, seasonNumber, episodeNumber }) => {
      const lead = `${info.seriesTitle} - ${formatEpisodeTag(seasonNumber, episodeNumber)}`
      return { url, episode: episodeNumber, name: title.startsWith(lead) ? title.slice(lead.length).replace(/^ - /, '') : '' }
    })

  /** Der Link einer ganzen Serie, ohne Staffel oder „Filme“ dahinter. */
  const isWholeSeries = (url) => isAniworldSeasonUrl(url) && !/\/(?:staffel-\d+|filme)\/?$/i.test(new URL(url).pathname)

  /** `choose`: Wer fragt, kann auswählen lassen. Zu einer ganzen Serie kommt dann `series`, statt dass etwas losgeht. */
  async function enqueueManualUrl({ url, language, mode, videoPref, choose = false }) {
    const cleanUrl = normalizeInputUrl(url)
    if (!/^https?:\/\//i.test(cleanUrl) || !URL.canParse(cleanUrl)) {
      throw new Error('Bitte eine gültige http(s)-Adresse eingeben.')
    }
    if (choose && isWholeSeries(cleanUrl)) return { count: 0, series: await lookAtSeries({ url: cleanUrl }) }
    const cfg = store.getConfig()
    const localAddress = resolveBindIpv4(cfg.bindAddress)
    const wishes = { language, mode, videoPref }
    // Gehört die Adresse zu einer Serie der Merkliste, zählt die Folge dort als geladen.
    const known = seriesOfUrl(cleanUrl)
    let note = ''

    if (isAniworldSeasonUrl(cleanUrl)) {
      const report = {}
      const info = await extractAniworldSeason(cleanUrl, { localAddress, report })
      worker.noteSite(cleanUrl, info ? null : reasonOf(report))
      if (info) {
        const title = known?.title ?? info.seriesTitle
        return { ...enqueueSeason({ known, title, season: info.seasonNumber, episodes: episodesOf(info), ...wishes }), playlistTitle: info.title }
      }
      // Antwortet die Seite nur gerade nicht, wartet der Link in der Warteschlange. Kennt sie ihn nicht, gäbe es nichts,
      // worauf er warten könnte.
      note = missText(reasonOf(report), cleanUrl)
      if (!isSiteTrouble(reasonOf(report))) throw new Error(note)
    }

    if (isPodcastOrRssUrl(cleanUrl)) {
      const feed = await extractPodcast(cleanUrl, { localAddress }).catch(() => null)
      if (feed && Array.isArray(feed.items) && feed.items.length > 0) {
        const count = enqueueAll(
          [...feed.items].reverse().map((ep, i) => ({
            url: ep?.url,
            title: ep?.title || `${feed.title || 'Podcast'} - Folge ${i + 1}`,
            seriesTitle: feed.title || null,
            season: 1,
            episode: i + 1,
            mode: mode || 'audio',
            manualForce: true,
          })),
        )
        return { count, playlistTitle: feed.title }
      }
    }

    if (isGoogleDriveUrl(cleanUrl) || isAnimeKaizenUrl(cleanUrl)) {
      const folderOrSeries = isGoogleDriveUrl(cleanUrl)
        ? await extractGoogleDrive(cleanUrl, { localAddress }).catch(() => null)
        : await extractAnimeKaizen(cleanUrl, { localAddress }).catch(() => null)
      if (folderOrSeries?.isPlaylist && Array.isArray(folderOrSeries.items) && folderOrSeries.items.length > 0) {
        const count = enqueueAll(
          folderOrSeries.items.map((ep, i) => ({
            url: ep?.url,
            title: ep?.title || `${folderOrSeries.title || 'Sammlung'} - ${i + 1}`,
            seriesTitle: folderOrSeries.seriesTitle || folderOrSeries.title || null,
            season: typeof ep?.seasonNumber === 'number' ? ep.seasonNumber : 1,
            episode: typeof ep?.episodeNumber === 'number' ? ep.episodeNumber : i + 1,
            ...wishes,
            manualForce: true,
          })),
        )
        return { count, playlistTitle: folderOrSeries.title }
      }
    }

    if (/[?&]list=|\/playlist\b|\/sets\//i.test(cleanUrl)) {
      const pl = await mediaTools.listPlaylistEntries(cleanUrl).catch(() => null)
      if (pl && Array.isArray(pl.entries) && pl.entries.length > 0) {
        const count = enqueueAll(
          pl.entries.map((ep, i) => ({
            url: ep?.url,
            title: ep?.title || `${pl.title || 'Wiedergabeliste'} - ${i + 1}`,
            seriesTitle: pl.title || null,
            season: 1,
            episode: i + 1,
            ...wishes,
            manualForce: true,
          })),
        )
        return { count, playlistTitle: pl.title }
      }
    }

    let { title: initialTitle, unnamed } = nameOfLink(cleanUrl, mode || cfg.mode)
    let seasonNum = 1
    let episodeNum = 1
    let seriesTitle = null
    let seriesId = null
    try {
      const series = aniworldSeriesPath(cleanUrl)
      if (series) {
        seriesTitle = known?.title || deriveLinkTitle(cleanUrl)
        initialTitle = seriesTitle
        unnamed = false
        // Filme stehen je nach Seite unter „filme/film-3“ oder „staffel-0/episode-3“.
        const film = cleanUrl.match(/\/(?:filme\/film|staffel-0\/episode)-(\d+)/i)
        const ep = cleanUrl.match(/\/staffel-(\d+)\/episode-(\d+)/i)
        if (film) {
          seasonNum = 0
          episodeNum = Number(film[1]) || 1
          initialTitle = `${seriesTitle} - Film ${episodeNum}`
        } else if (ep) {
          seasonNum = Number(ep[1]) || 1
          episodeNum = Number(ep[2]) || 1
          initialTitle = `${seriesTitle} - ${formatEpisodeTag(seasonNum, episodeNum)}`
        } else {
          const season = cleanUrl.match(/\/staffel-(\d+)/i)
          initialTitle = `${seriesTitle} - ${seasonFolderName(season ? Number(season[1]) : /\/filme\/?$/i.test(cleanUrl) ? 0 : 1)}`
        }
        // Die Adresse einer ganzen Serie nennt keine Folge, die sich zählen ließe.
        if (film || ep) seriesId = known?.id ?? null
      }
    } catch {}

    const res = worker.enqueueJob({
      url: cleanUrl,
      title: initialTitle,
      unnamed,
      seriesId,
      seriesTitle,
      season: seasonNum,
      episode: episodeNum,
      ...wishes,
      manualForce: true,
    })
    return { count: res.added || res.woken ? 1 : 0, job: res.job, ...(note ? { note } : {}) }
  }

  const seasonAddress = (series, season) => `${series.origin}${series.base}/staffel-${season}`

  /**
   * Was eine Serie bietet, zum Auswählen: alle Staffeln und Filme, dazu die Folgen der Staffel, die unter der Adresse
   * steht – oder die von `season`. Jede weitere Staffel wird erst gelesen, wenn sie jemand aufklappt.
   */
  async function lookAtSeries({ url, season }) {
    let cleanUrl = normalizeInputUrl(url)
    if (!isAniworldSeasonUrl(cleanUrl)) throw new Error('Das ist nicht die Adresse einer Serie.')
    if (Number.isInteger(season) && season >= 0) cleanUrl = seasonAddress(aniworldSeriesPath(cleanUrl), season)
    const report = {}
    const info = await extractAniworldSeason(cleanUrl, { localAddress: resolveBindIpv4(store.getConfig().bindAddress), report })
    worker.noteSite(cleanUrl, info ? null : reasonOf(report))
    if (!info) throw new Error(missText(reasonOf(report), cleanUrl))

    const known = seriesOfUrl(cleanUrl) ?? seriesOfUrl(info.canonicalUrl)
    const open = new Set()
    for (const job of store.getQueue()) {
      if (!['queued', 'downloading', 'uploading', 'retrying', 'waiting_language'].includes(job.status)) continue
      open.add(job.url)
      if (job.seriesId && !isAniworldSeasonUrl(job.url)) open.add(store.episodeKey(job.seriesId, job.season, job.episode))
    }
    const stateOf = ({ url, episode }) => {
      const season = info.seasonNumber
      if (open.has(url) || (known && open.has(store.episodeKey(known.id, season, episode)))) return 'queued'
      if (!known) return null
      if (store.hasEpisode(known.id, season, episode)) return 'loaded'
      return isEpisodeWatched(known, season, episode) ? 'watched' : null
    }
    return {
      url: info.canonicalUrl,
      seriesId: known?.id ?? null,
      title: known?.title ?? info.seriesTitle,
      cover: known?.cover ?? info.coverUrl ?? null,
      season: info.seasonNumber,
      seasons: info.seasons.map((tab) => ({
        number: tab.number,
        label: tab.label,
        count: tab.loaded ? tab.items.length : (known?.seasons?.find((season) => season.number === tab.number)?.episodes ?? null),
        episodes: tab.loaded ? episodesOf(info).map((ep) => ({ number: ep.episode, name: ep.name, state: stateOf(ep) })) : null,
      })),
    }
  }

  /**
   * Reiht ein, was in der Auswahl angekreuzt ist: ganze Staffeln (`episodes: null`), ohne was schon da ist, oder
   * einzelne Folgen `{ number, name }`, auch schon geladene.
   */
  async function enqueuePicks({ url, title, picks, language, mode, videoPref }) {
    const cleanUrl = normalizeInputUrl(url)
    const series = aniworldSeriesPath(cleanUrl)
    const chosen = (episodes) =>
      new Map(episodes.filter((ep) => Number.isInteger(ep?.number) && ep.number > 0).map((ep) => [ep.number, String(ep.name ?? '').trim().slice(0, 200)]))
    const wanted = (Array.isArray(picks) ? picks : [])
      .map((pick) => ({ season: Number(pick?.season), names: Array.isArray(pick?.episodes) ? chosen(pick.episodes) : null }))
      .filter(({ season, names }) => Number.isInteger(season) && season >= 0 && (!names || names.size > 0))
      .slice(0, 200)
    if (!series || wanted.length === 0) throw new Error('Bitte mindestens eine Folge auswählen.')
    const known = seriesOfUrl(cleanUrl)
    const name = known?.title ?? (String(title ?? '').trim().slice(0, 200) || deriveLinkTitle(cleanUrl))
    const wishes = { language, mode, videoPref }
    const localAddress = resolveBindIpv4(store.getConfig().bindAddress)

    // Erst alle Staffeln lesen, wenige zugleich, dann in ihrer Reihenfolge einreihen.
    const lists = await fewAtOnce(wanted, 3, async ({ season, names }) => {
      if (names) return {}
      const seasonUrl = seasonAddress(series, season)
      const resting = worker.restingSite(seasonUrl)
      if (resting) return { missed: missText(resting.reason, seasonUrl) }
      const report = {}
      const info = await extractAniworldSeason(seasonUrl, { localAddress, report })
      worker.noteSite(seasonUrl, info ? null : reasonOf(report))
      return info ? { episodes: episodesOf(info) } : { missed: missText(reasonOf(report), seasonUrl) }
    })

    const done = { count: 0, skipped: 0, already: 0 }
    const unread = []
    wanted.forEach(({ season, names }, at) => {
      const { episodes, missed } = lists[at]
      if (missed) return void unread.push({ season, text: missed })
      const part = names
        ? enqueueSeason({
            seriesId: known?.id,
            title: name,
            season,
            episodes: [...names].map(([episode, name]) => ({ url: buildAniworldEpisodeUrl(cleanUrl, season, episode), episode, name })),
            ...wishes,
          })
        : enqueueSeason({ known, title: name, season, episodes, ...wishes })
      for (const key of Object.keys(done)) done[key] += part[key]
    })
    if (unread.length === wanted.length) throw new Error(unread[0].text)
    return { ...done, unread }
  }

  /**
   * Folgen, die Sondra AD selbst in den Zielordner gelegt hat und die dort unverändert liegen. Nur davon darf etwas weg:
   * Der Zielordner kann auch der eigene Videos-Ordner sein, mit Filmen und Aufnahmen daneben.
   */
  function ownLocalFiles(dir) {
    const { downloaded, archived } = store.getEpisodeIndex()
    return [...Object.values(downloaded), ...Object.values(archived)].flatMap((rec) => {
      if (!rec.localPath) return []
      const within = path.relative(dir, rec.localPath)
      if (!within || path.isAbsolute(within) || within.split(path.sep)[0] === '..') return []
      try {
        const st = fs.lstatSync(rec.localPath)
        // Eine andere Größe heißt: Unter dem Namen liegt inzwischen etwas anderes.
        if (!st.isFile() || st.size !== rec.sizeBytes) return []
        const hint = { series: rec.seriesId, season: rec.season, episode: rec.episode }
        return [{ id: rec.localPath, name: path.basename(rec.localPath), path: rec.localPath, size: st.size, modifiedTime: st.mtimeMs, hint }]
      } catch {
        return []
      }
    })
  }

  /** Gesehene Folgen, die weg dürfen: Von jeder Serie bleiben die letzten `keep` liegen. */
  function seenToDelete(files, keep) {
    const items = new Map(store.getMerkItems().map((item) => [item.id, item]))
    const bySeries = new Map()
    for (const file of files) {
      const series = file.hint && items.get(file.hint.series)
      if (!series || !isEpisodeWatched(series, file.hint.season, file.hint.episode)) continue
      bySeries.set(series.id, [...(bySeries.get(series.id) ?? []), file])
    }
    return [...bySeries.values()].flatMap((list) =>
      list.sort((a, b) => a.hint.season - b.hint.season || a.hint.episode - b.hint.episode).slice(0, Math.max(0, list.length - keep)),
    )
  }

  /** Ob schon im Protokoll steht, dass auf der Festplatte nichts mehr zu holen ist. */
  let toldLocalShort = false

  /** Schafft Platz nach den eingestellten Regeln, in Google Drive wie auf der Festplatte nach denselben. */
  async function runStorageCleanup({ dryRun = false } = {}) {
    if (cleanupRunning && !dryRun) return { ok: false, busy: true, error: 'Sondra AD räumt gerade schon auf.' }
    if (!dryRun) cleanupRunning = true
    try {
      const cfg = store.getConfig()
      const storage = await driveService.inspectStorage()

      const needed = { drive: 0, local: 0 }
      if (storage.connected && storage.drive) {
        const d = storage.drive
        if (cfg.maxSondraDriveGb > 0) {
          needed.drive = Math.max(needed.drive, d.sondraTotalBytes + d.sondraTrashBytes - cfg.maxSondraDriveGb * GB)
        }
        if (cfg.minFreeDriveGb > 0 && d.freeBytes !== null) {
          needed.drive = Math.max(needed.drive, cfg.minFreeDriveGb * GB - d.freeBytes)
        }
      }
      if (cfg.minFreeLocalGb > 0 && storage.local?.totalBytes > 0) {
        needed.local = Math.max(0, cfg.minFreeLocalGb * GB - storage.local.freeBytes)
      }

      const candidates = []
      const planned = { drive: 0, local: 0 }
      /** Nimmt der Reihe nach auf den Plan, das Älteste zuerst, bis der Platz reicht. */
      const plan = (target, reason, files) => {
        const taken = new Set(candidates.map((item) => item.id))
        const age = (file) => new Date(file.modifiedTime || 0).getTime()
        for (const file of files.filter((file) => !taken.has(file.id)).sort((a, b) => age(a) - age(b))) {
          if (planned[target] >= needed[target]) return
          candidates.push({ target, reason, id: file.id, name: file.name, path: file.path, sizeBytes: file.size, hint: file.hint ?? null })
          planned[target] += file.size
        }
      }
      const keep = Math.max(0, Number(cfg.keepRecentWatchedCount) || 0)

      if (needed.drive > 0) {
        const { files, trashed } = storage.drive
        const episodes = files.filter((f) => f.path.startsWith('Serien/'))
        if (cfg.emptyDriveTrashFirst) plan('drive', 'Papierkorb leeren', trashed.map((f) => ({ ...f, path: `Papierkorb/${f.name}`, hint: null })))
        if (cfg.deleteWatchedFirst) plan('drive', 'Bereits gesehen', seenToDelete(episodes, keep))
        if (cfg.deleteArchivedWhenFull) plan('drive', 'Ältester Archiv-Eintrag', files.filter((f) => f.path.startsWith('Archiv/')))
        if (!cfg.protectUnwatched) plan('drive', 'Speicherlimit überschritten', episodes)
      }
      if (needed.local > 0) {
        const episodes = ownLocalFiles(cfg.localDir)
        if (cfg.deleteWatchedFirst) plan('local', 'Bereits gesehen', seenToDelete(episodes, keep))
        if (!cfg.protectUnwatched) plan('local', 'Lokaler Mindest-Freispeicher', episodes)
      }

      const result = { ok: true, dryRun, neededDriveBytes: needed.drive, neededLocalBytes: needed.local, candidates }
      if (dryRun) return { ...result, reclaimableBytes: planned.drive + planned.local }

      const items = new Map(store.getMerkItems().map((item) => [item.id, item]))
      const deleted = { drive: 0, local: 0 }
      const gone = []
      const unseen = []
      let failedCount = 0
      for (const item of candidates) {
        try {
          if (item.target === 'drive') await driveService.deleteFilePermanently(item.id)
          // Seit dem Planen kann ein Download sie ersetzt haben.
          else if (sizeOnDisk(item.path) !== item.sizeBytes) continue
          else fs.rmSync(item.path)
          if (item.hint) {
            const { series, season, episode } = item.hint
            store.forgetCopy(series, season, episode, item.target)
            if (!store.hasEpisode(series, season, episode) && !isEpisodeWatched(items.get(series), season, episode)) {
              unseen.push({ seriesId: series, season, episode })
            }
          }
          deleted[item.target] += item.sizeBytes
          gone.push(item)
        } catch (err) {
          failedCount += 1
          store.addLog({
            category: 'storage',
            level: 'warn',
            title: `Löschen fehlgeschlagen: ${item.name}`,
            message: String(err?.message ?? err),
          })
        }
      }
      // Sonst lüde die nächste Prüfung gleich wieder herunter, was eben Platz machen musste.
      store.skipEpisodes(unseen)

      const deletedBytes = deleted.drive + deleted.local
      if (gone.length > 0) {
        worker.roomMade()
        const more = gone.length - 5
        const names = gone.slice(0, 5).map((item) => item.name)
        store.addLog({
          category: 'storage',
          title: `Speicher bereinigt: ${sizeText(deletedBytes)} freigegeben`,
          message: `Gelöscht: ${names.join(', ')}${more > 0 ? ` und ${amount(more, 'weitere Datei', 'weitere Dateien')}` : ''}.${
            unseen.length > 0 ? ' Was davon noch nicht gesehen war, kommt nicht von selbst wieder; „Jetzt prüfen“ bei der Serie holt es zurück.' : ''
          }`,
        })
      }

      // Einmal je Engpass: Bis wieder genug frei ist, bliebe der Eintrag bei jeder Runde derselbe.
      const localShort = needed.local > deleted.local && (cfg.storageTarget === 'local_only' || cfg.storageTarget === 'drive_and_local')
      if (localShort && !toldLocalShort) {
        store.addLog({
          category: 'storage',
          level: 'warn',
          title: 'Speicher knapp auf der Festplatte',
          message: `Frei sind noch ${sizeText(storage.local.freeBytes + deleted.local)}, eingestellt sind mindestens ${cfg.minFreeLocalGb} GB. Nach Ihren Regeln gibt es im Zielordner nichts mehr zu löschen: Eigene Dateien${
            cfg.protectUnwatched ? ' und ungesehene Folgen' : ''
          } bleiben liegen.`,
        })
      }
      toldLocalShort = localShort

      return { ...result, candidates: gone, deletedCount: gone.length, deletedBytes, failedCount }
    } finally {
      if (!dryRun) cleanupRunning = false
    }
  }

  async function runInactivityCheck({ dryRun = false } = {}) {
    if (archiveRunning && !dryRun) return { ok: false, busy: true, error: 'Sondra AD archiviert gerade schon.' }
    if (!dryRun) archiveRunning = true
    try {
      const cfg = store.getConfig()
      if (!driveAuth.isConnected()) return { ok: true, actions: [], processed: 0 }

      const tree = await driveService.listSondraTree()
      const merkItems = store.getMerkItems()
      const merkMap = new Map(merkItems.map((m) => [m.id, m]))
      const now = Date.now()
      const thresholdMs = Math.max(1, Number(cfg.inactivityDays) || 45) * 86_400_000
      const actionsSet = new Set(Array.isArray(cfg.inactivityActions) ? cfg.inactivityActions : ['drive_archive'])

      const planned = []
      const seriesFiles = tree.files.filter((f) => f.path.startsWith('Serien/'))

      for (const file of seriesFiles) {
        const series = file.hint ? merkMap.get(file.hint.series) : null
        const seriesLastActive = series ? lastActivityAt(series) : 0
        const fileModMs = file.modifiedTime ? new Date(file.modifiedTime).getTime() : 0
        const referenceMs = Math.max(seriesLastActive, fileModMs)
        if (!referenceMs || now - referenceMs < thresholdMs) continue

        const inactiveDays = Math.floor((now - referenceMs) / 86_400_000)
        planned.push({
          kind: 'inactive_series_file',
          file,
          series,
          inactiveDays,
          operations: [...actionsSet],
        })
      }

      if (cfg.archiveDeleteAfterDays > 0) {
        const archiveExpiryMs = cfg.archiveDeleteAfterDays * 86_400_000
        const archivedFiles = tree.files.filter((f) => f.path.startsWith('Archiv/'))
        for (const af of archivedFiles) {
          const modMs = af.modifiedTime ? new Date(af.modifiedTime).getTime() : 0
          if (modMs > 0 && now - modMs >= archiveExpiryMs) {
            planned.push({
              kind: 'expired_archive_file',
              file: af,
              series: af.hint ? merkMap.get(af.hint.series) : null,
              inactiveDays: Math.floor((now - modMs) / 86_400_000),
              operations: ['delete_expired_archive'],
            })
          }
        }
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          planned: planned.map((p) => ({
            id: p.file.id,
            name: p.file.name,
            path: p.file.path,
            sizeBytes: p.file.size,
            seriesTitle: p.series?.title || null,
            inactiveDays: p.inactiveDays,
            operations: p.operations,
          })),
        }
      }

      let processed = 0
      const pausedSeriesIds = new Set()

      for (const item of planned) {
        const f = item.file
        const title = item.series?.title || f.path.split('/')[1] || 'Unbekannt'
        const season = f.hint?.season ?? 1
        const episode = f.hint?.episode ?? 1

        try {
          if (item.kind === 'expired_archive_file' || actionsSet.has('delete')) {
            await driveService.deleteFilePermanently(f.id)
            if (f.hint) store.forgetCopy(f.hint.series, season, episode, 'drive')
            processed += 1
            continue
          }

          if (actionsSet.has('offload_local')) {
            const destDir = path.join(cfg.localArchiveDir, localSeriesFolderName(title), seasonFolderName(season))
            const destFile = path.join(destDir, await freeName(f.name, f.size, (name) => sizeOnDisk(path.join(destDir, name))))
            await driveService.downloadFileToLocal(f, destFile)
            await driveService.deleteFilePermanently(f.id)
            if (f.hint) {
              store.markEpisodeArchived(f.hint.series, season, episode, {
                driveFileId: null,
                localArchivePath: destFile,
                fileName: f.name,
                sizeBytes: f.size,
              })
            }
            processed += 1
          } else if (actionsSet.has('compress_archive') && mediaTools.findFfmpeg()) {
            const workDir = path.join(cfg.tempDir, `arch-${Date.now()}`)
            fs.mkdirSync(workDir, { recursive: true })
            const rawPath = path.join(workDir, f.name)
            const compName = f.name.replace(/\.[^.]+$/, '') + ' (Archiv).mp4'
            const compPath = path.join(workDir, compName)
            try {
              await driveService.downloadFileToLocal(f, rawPath)
              const compressed = await mediaTools.compressVideoForArchive({
                inputFile: rawPath,
                outputFile: compPath,
                maxHeight: Number(cfg.archiveCompressHeight) || 720,
                useGpu: cfg.useGpuEncoding,
              })
              const uploadSource = compressed ? compPath : rawPath
              const uploadName = compressed ? compName : f.name
              const target = await resolveDriveTarget('Archiv', f.hint?.series, title, season)
              const targetSegs = target.segments
              const uploaded = await driveService.uploadFileToDrive(targetSegs, uploadName, uploadSource, {
                mime: 'video/mp4',
                appProperties: f.hint ? hintProperties(f.hint) : undefined,
                folderId: target.folderId,
              })
              await driveService.deleteFilePermanently(f.id)
              if (f.hint) {
                store.markEpisodeArchived(f.hint.series, season, episode, {
                  driveFileId: uploaded.id,
                  drivePath: `${targetSegs.join('/')}/${uploadName}`,
                  fileName: uploadName,
                  sizeBytes: uploaded.size,
                })
              }
              processed += 1
            } finally {
              fs.rmSync(workDir, { recursive: true, force: true })
            }
          } else if (actionsSet.has('drive_archive')) {
            const target = await resolveDriveTarget('Archiv', f.hint?.series, title, season)
            const targetSegs = target.segments
            const moved = await driveService.moveDriveFile(
              f.id,
              targetSegs,
              f.parents,
              f.hint ? hintProperties(f.hint) : undefined,
              target.folderId,
            )
            if (f.hint) {
              store.markEpisodeArchived(f.hint.series, season, episode, {
                driveFileId: moved.id,
                drivePath: `${targetSegs.join('/')}/${moved.name}`,
                fileName: moved.name,
                sizeBytes: moved.size,
              })
            }
            processed += 1
          }

          if (actionsSet.has('pause_series') && item.series && !pausedSeriesIds.has(item.series.id)) {
            pausedSeriesIds.add(item.series.id)
          }
        } catch (err) {
          store.addLog({
            category: 'archive',
            level: 'warn',
            title: `Archivierung fehlgeschlagen: ${f.name}`,
            message: String(err?.message ?? err),
          })
        }
      }

      if (pausedSeriesIds.size > 0) {
        const curCfg = store.getConfig()
        const overrides = { ...(curCfg.seriesOverrides || {}) }
        for (const sid of pausedSeriesIds) {
          overrides[sid] = { ...(overrides[sid] || {}), enabled: false }
        }
        store.saveConfig({ seriesOverrides: overrides })
      }

      if (processed > 0 || pausedSeriesIds.size > 0) {
        store.addLog({
          category: 'archive',
          title: `Inaktivitäts-Regel ausgeführt (${amount(processed, 'Datei', 'Dateien')})`,
          message: `${amount(processed, 'lange ungenutzte Datei', 'lange ungenutzte Dateien')} verarbeitet${pausedSeriesIds.size > 0 ? `, ${amount(pausedSeriesIds.size, 'Serie', 'Serien')} pausiert` : ''}.`,
        })
      }

      return { ok: true, dryRun: false, processed, pausedSeries: pausedSeriesIds.size }
    } finally {
      if (!dryRun) archiveRunning = false
    }
  }

  async function restoreFromArchive({ driveFileId = null, seriesId = null, season = 1, episode = 1, ...sent }) {
    // Name und Ablageort weiß der Dienst selbst: Bei einer gesperrten Serie schickt die Oberfläche beides nicht mit.
    const seriesTitle = store.getMerkItems().find((item) => item.id === seriesId)?.title || sent.seriesTitle || 'Serie'
    const archived = store.getEpisodeIndex().archived[store.episodeKey(seriesId, season, episode)]
    const localArchivePath = archived?.localArchivePath || null
    let targetSegs = seasonPath(seriesTitle, season)
    let targetFolderId = null
    if (driveAuth.isConnected() && (driveFileId || localArchivePath)) {
      const target = await resolveDriveTarget('Serien', seriesId, seriesTitle, season)
      targetSegs = target.segments
      targetFolderId = target.folderId
    }
    const props = seriesId ? hintProperties({ series: seriesId, season, episode }) : undefined

    if (driveFileId) {
      const tree = await driveService.listSondraTree()
      const existing = tree.files.find((f) => f.id === driveFileId)
      const moved = await driveService.moveDriveFile(
        driveFileId,
        targetSegs,
        existing?.parents || [],
        props,
        targetFolderId,
      )
      if (seriesId) {
        store.markEpisodeDownloaded(seriesId, season, episode, {
          driveFileId: moved.id,
          drivePath: `${targetSegs.join('/')}/${moved.name}`,
          fileName: moved.name,
          sizeBytes: moved.size,
        })
      }
      store.addLog({
        category: 'archive',
        title: `Aus Archiv wiederhergestellt: ${moved.name}`,
        message: `Zurückgelegt nach Sondra/${targetSegs.join('/')}.`,
      })
      return { ok: true, file: moved }
    }

    if (localArchivePath && fs.existsSync(localArchivePath) && driveAuth.isConnected()) {
      const fileName = archived?.fileName || path.basename(localArchivePath)
      const uploaded = await driveService.uploadFileToDrive(targetSegs, fileName, localArchivePath, {
        mime: 'video/mp4',
        appProperties: props,
        folderId: targetFolderId,
      })
      fs.rmSync(localArchivePath, { force: true })
      if (seriesId) {
        store.markEpisodeDownloaded(seriesId, season, episode, {
          driveFileId: uploaded.id,
          drivePath: `${targetSegs.join('/')}/${fileName}`,
          fileName,
          sizeBytes: uploaded.size,
        })
      }
      store.addLog({
        category: 'archive',
        title: `Aus lokalem Archiv nach Drive geladen: ${fileName}`,
        message: `Wiederhergestellt unter Sondra/${targetSegs.join('/')}.`,
      })
      return { ok: true, file: uploaded }
    }

    throw new Error('Archiv-Datei wurde nicht gefunden.')
  }

  let lastSyncRun = 0
  let lastCleanupRun = 0
  let lastHeartbeatRun = 0

  let scheduledShutdownAt = null
  let shutdownWaitingForDownloads = false
  let shutdownCountdownEndsAt = null
  let shutdownTimer = null
  let lastShutdownSignature = ''
  let afterQueueArmed = Boolean(store.getConfig().shutdownAfterQueue)

  function getShutdownState() {
    const cfg = store.getConfig()
    return {
      enabled: Boolean(cfg.scheduledShutdownEnabled),
      shutdownAfterQueue: Boolean(cfg.shutdownAfterQueue),
      action: cfg.scheduledShutdownAction || 'shutdown',
      scheduledAt: cfg.scheduledShutdownEnabled ? scheduledShutdownAt : null,
      waitingForDownloads: shutdownWaitingForDownloads,
      countdownEndsAt: shutdownCountdownEndsAt,
    }
  }

  function emitShutdownState() {
    store.events.emit('status', { shutdownState: getShutdownState() })
  }

  function clearShutdownTimer() {
    if (shutdownTimer) {
      clearTimeout(shutdownTimer)
      shutdownTimer = null
    }
  }

  function recomputeShutdownSchedule(nowMs = Date.now()) {
    const cfg = store.getConfig()
    const sig = `${Boolean(cfg.scheduledShutdownEnabled)}|${cfg.scheduledShutdownTime || ''}|${cfg.scheduledShutdownAction || 'shutdown'}`
    if (!cfg.scheduledShutdownEnabled) {
      if (!cfg.shutdownAfterQueue) {
        clearShutdownTimer()
        shutdownWaitingForDownloads = false
        shutdownCountdownEndsAt = null
      }
      scheduledShutdownAt = null
      lastShutdownSignature = sig
      emitShutdownState()
      return getShutdownState()
    }
    if (sig !== lastShutdownSignature || !scheduledShutdownAt) {
      clearShutdownTimer()
      shutdownWaitingForDownloads = false
      shutdownCountdownEndsAt = null
      scheduledShutdownAt = computeNextShutdownAt(cfg.scheduledShutdownTime, nowMs)
      lastShutdownSignature = sig
      emitShutdownState()
    }
    return getShutdownState()
  }

  function setShutdownAfterQueue(enabled) {
    const flag = Boolean(enabled)
    store.saveConfig({ shutdownAfterQueue: flag })
    afterQueueArmed = flag
    if (!flag && shutdownCountdownEndsAt && !store.getConfig().scheduledShutdownEnabled) {
      clearShutdownTimer()
      shutdownCountdownEndsAt = null
    }
    store.addLog({
      category: 'system',
      title: flag ? 'Herunterfahren nach Warteschlange aktiviert' : 'Herunterfahren nach Warteschlange deaktiviert',
      message: flag
        ? 'Sobald alle laufenden und eingereihten Downloads abgeschlossen sind, startet ein 60-Sekunden-Countdown.'
        : 'Das Gerät bleibt nach Abschluss der Warteschlange eingeschaltet.',
    })
    emitShutdownState()
    return getShutdownState()
  }

  function cancelPendingShutdown() {
    clearShutdownTimer()
    const cfg = store.getConfig()
    shutdownWaitingForDownloads = false
    shutdownCountdownEndsAt = null
    afterQueueArmed = false
    const patch = {}
    if (cfg.shutdownAfterQueue) patch.shutdownAfterQueue = false
    if (cfg.scheduledShutdownEnabled) {
      if (cfg.scheduledShutdownRepeatDaily) {
        scheduledShutdownAt = computeNextShutdownAt(cfg.scheduledShutdownTime, Date.now() + 61_000)
      } else {
        patch.scheduledShutdownEnabled = false
        scheduledShutdownAt = null
        lastShutdownSignature = `false|${cfg.scheduledShutdownTime || ''}|${cfg.scheduledShutdownAction || 'shutdown'}`
      }
    } else {
      scheduledShutdownAt = null
    }
    if (Object.keys(patch).length > 0) {
      store.saveConfig(patch)
    }
    store.addLog({
      category: 'system',
      title: 'Geplantes Herunterfahren abgebrochen',
      message: 'Das Gerät bleibt eingeschaltet.',
    })
    emitShutdownState()
    return getShutdownState()
  }

  function executeScheduledPowerNow(reason = 'scheduled') {
    clearShutdownTimer()
    const cfg = store.getConfig()
    const action = cfg.scheduledShutdownAction || 'shutdown'
    shutdownWaitingForDownloads = false
    shutdownCountdownEndsAt = null
    afterQueueArmed = false
    const patch = {}
    if (cfg.shutdownAfterQueue) patch.shutdownAfterQueue = false
    if (reason === 'scheduled' && cfg.scheduledShutdownEnabled) {
      if (cfg.scheduledShutdownRepeatDaily) {
        scheduledShutdownAt = computeNextShutdownAt(cfg.scheduledShutdownTime, Date.now() + 61_000)
      } else {
        patch.scheduledShutdownEnabled = false
        scheduledShutdownAt = null
        lastShutdownSignature = `false|${cfg.scheduledShutdownTime || ''}|${action}`
      }
    }
    if (Object.keys(patch).length > 0) {
      store.saveConfig(patch)
    }
    const label =
      action === 'sleep' ? 'Energiesparmodus' : action === 'hibernate' ? 'Ruhezustand' : 'Herunterfahren'
    store.addLog({
      category: 'system',
      title: `Energie-Aktion ausgelöst: ${label}`,
      message:
        reason === 'after_queue'
          ? 'Alle Downloads in der Warteschlange wurden abgeschlossen.'
          : `Ausgeführt um ${cfg.scheduledShutdownTime || 'geplanter Zeit'}.`,
    })
    emitShutdownState()
    try {
      onPowerAction(action)
    } catch (err) {
      store.addLog({
        category: 'system',
        level: 'error',
        title: `${label} fehlgeschlagen`,
        message: String(err?.message ?? err),
      })
    }
  }

  function startPowerCountdown(nowMs, delayMs, reason) {
    const cfg = store.getConfig()
    const delay = Math.max(0, Number(delayMs) || 0)
    if (delay === 0) {
      executeScheduledPowerNow(reason)
      return getShutdownState()
    }
    shutdownCountdownEndsAt = nowMs + delay
    // Bevor der PC ausgeht: was noch gesammelt wird, jetzt schicken.
    void worker.settleNotices?.({ all: true })
    const action = cfg.scheduledShutdownAction || 'shutdown'
    const label =
      action === 'sleep' ? 'Energiesparmodus' : action === 'hibernate' ? 'Ruhezustand' : 'Herunterfahren'
    store.addLog({
      category: 'system',
      title: `${label} in ${Math.round(delay / 1000)} Sekunden`,
      message: 'Kann bis zum Ablauf jederzeit in Sondra AD abgebrochen werden.',
    })
    if (cfg.desktopNotifications && onNotify) {
      try {
        onNotify({
          title: `Sondra AD: ${label} in ${Math.round(delay / 1000)} Sek.`,
          body: 'Öffne Sondra AD, falls du den Vorgang abbrechen möchtest.',
        })
      } catch {}
    }
    emitShutdownState()
    shutdownTimer = setTimeout(() => {
      executeScheduledPowerNow(reason)
    }, delay)
    shutdownTimer.unref?.()
    return getShutdownState()
  }

  function triggerShutdownAfterQueueIfReady(nowMs = Date.now(), countdownMs = 60_000) {
    const cfg = store.getConfig()
    if (!cfg.shutdownAfterQueue || !afterQueueArmed) return getShutdownState()
    if (shutdownCountdownEndsAt) return getShutdownState()
    const hasPending =
      worker.getActiveCount() > 0 ||
      store.getQueue().some((j) => j.status === 'queued' || j.status === 'downloading' || j.status === 'uploading')
    if (hasPending) return getShutdownState()
    afterQueueArmed = false
    return startPowerCountdown(nowMs, countdownMs, 'after_queue')
  }

  function checkScheduledShutdown(nowMs = Date.now(), countdownMs = 60_000) {
    const cfg = store.getConfig()
    if (!cfg.scheduledShutdownEnabled) return getShutdownState()
    if (!scheduledShutdownAt) {
      recomputeShutdownSchedule(nowMs)
    }
    if (!scheduledShutdownAt || nowMs < scheduledShutdownAt) return getShutdownState()
    if (shutdownCountdownEndsAt) return getShutdownState()

    const hasActiveTransfers =
      worker.getActiveCount() > 0 ||
      store.getQueue().some((j) => j.status === 'downloading' || j.status === 'uploading')

    if (cfg.scheduledShutdownWaitForDownloads && hasActiveTransfers) {
      if (!shutdownWaitingForDownloads) {
        shutdownWaitingForDownloads = true
        store.addLog({
          category: 'system',
          title: 'Herunterfahren wartet auf laufende Übertragungen',
          message: 'Sobald alle aktiven Downloads und Uploads abgeschlossen sind, startet der 60-Sekunden-Countdown.',
        })
        emitShutdownState()
      }
      return getShutdownState()
    }

    shutdownWaitingForDownloads = false
    return startPowerCountdown(nowMs, countdownMs, 'scheduled')
  }

  /**
   * Gibt es eine geladene Folge inzwischen in einer Sprache, die weiter vorn steht? Gefragt wird nur
   * die Seite der Folge, kein Hoster: jede Folge einmal am Tag, die neuesten zuerst. Nennt ein
   * Kalender den Termin der Fassung, kommen genau diese Folgen (`only`) sofort dran.
   *
   * Nicht getauscht wird, was schon gesehen ist, was jemand selbst in dieser Sprache ausgesucht hat, und was nicht mehr
   * an seinem Platz liegt: Das hat jemand gelöscht, und es käme sonst zurück.
   */
  async function runLanguageUpgradeCheck({ only = null } = {}) {
    const cfg = store.getConfig()
    if (!cfg.autoUpgradeLanguage || upgradeRunning) return { upgraded: 0 }
    upgradeRunning = true
    try {
      return await askForBetterLanguages(cfg, only)
    } finally {
      upgradeRunning = false
    }
  }

  async function askForBetterLanguages(cfg, only) {
    const itemsById = new Map(store.getMerkItems().map((m) => [m.id, m]))
    const localAddress = resolveBindIpv4(cfg.bindAddress)
    const now = Date.now()
    const keyOf = (rec) => store.episodeKey(rec.seriesId, rec.season, rec.episode)
    const candidates = Object.values(store.getEpisodeIndex().downloaded)
      .filter((rec) => {
        const item = itemsById.get(rec?.seriesId)
        if (!item || isArchivedInSondra(item) || item.status === 'dropped' || !isAniworldUrl(item.url)) return false
        if (cfg.seriesOverrides?.[item.id]?.enabled === false || rec.languageChosen || isEpisodeWatched(item, rec.season, rec.episode)) return false
        if (!rec.driveFileId && !rec.webdavPath && !(rec.localPath && fs.existsSync(rec.localPath))) return false
        return languageOrderOf(item).indexOf(rec.language) > 0
      })
      .filter((rec) => (only ? only.has(keyOf(rec)) : elapsed(now, askedUpgradeAt.get(keyOf(rec)) ?? 0, 24 * HOUR)))
      // Wer am längsten nicht gefragt wurde, ist zuerst dran: So kommt auch eine große Sammlung einmal ganz durch.
      .sort((a, b) => (askedUpgradeAt.get(keyOf(a)) ?? 0) - (askedUpgradeAt.get(keyOf(b)) ?? 0) || (b.at ?? 0) - (a.at ?? 0))
      .slice(0, UPGRADE_ASKS)

    let upgraded = 0
    for (const [index, rec] of candidates.entries()) {
      const item = itemsById.get(rec.seriesId)
      const epUrl = buildAniworldEpisodeUrl(item.url, rec.season, rec.episode)
      if (worker.restingSite(epUrl)) continue
      if (index > 0) await new Promise((r) => setTimeout(r, 800))
      const report = {}
      const page = await limited(extractDirectMedia(epUrl, { localAddress, languagesOnly: true, report }), STEP_LIMIT).catch(() => null)
      const missed = page?.languagesOnly ? null : reasonOf(report)
      worker.noteSite(epUrl, missed)
      if (isSiteTrouble(missed)) continue
      askedUpgradeAt.set(keyOf(rec), Date.now())
      if (missed) continue
      const there = new Set((page.availableLanguages ?? []).map((lang) => lang.code))
      const order = languageOrderOf(item)
      const better = order.slice(0, order.indexOf(rec.language)).find((code) => there.has(code))
      if (!better) continue
      const tag = formatEpisodeTag(rec.season, rec.episode)
      const enq = worker.enqueueJob({
        url: epUrl,
        title: `${item.title} ${tag}`,
        seriesId: item.id,
        seriesTitle: item.title,
        season: rec.season,
        episode: rec.episode,
        language: better,
        mode: item.mode === 'audio' ? 'audio' : undefined,
        isUpgrade: true,
        upgradeFromDriveFileId: rec.driveFileId || null,
        upgradeFromLocalPath: rec.localPath || null,
        upgradeFromWebdavPath: rec.webdavPath || null,
      })
      if (!enq.added) continue
      upgraded += 1
      store.addLog({
        category: 'download',
        title: `Jetzt auf ${LANGUAGE_NAMES[better] ?? better}: ${item.title} ${tag}`,
        message: `Sondra AD lädt die Folge neu. Danach wird die alte Datei (${LANGUAGE_NAMES[rec.language] ?? rec.language}) gelöscht.`,
        seriesId: item.id,
        seriesTitle: item.title,
        season: rec.season,
        episode: rec.episode,
      })
    }
    if (candidates.length > 0) {
      const kept = [...askedUpgradeAt].filter(([key]) => store.getEpisodeIndex().downloaded[key])
      store.vault.writeJson(ASKED_FILE, Object.fromEntries(kept))
    }
    return { upgraded }
  }

  /**
   * Kurz nach der Uhrzeit einer erwarteten Folge nachsehen, statt auf die nächste große Runde zu
   * warten – bis sie da ist. Folgen, die auf ihre Sprache oder einen Hoster warten, bekommen im
   * selben Moment einen neuen Versuch.
   */
  async function runReleaseChecks(now = Date.now()) {
    if (!releases) return []
    const cfg = store.getConfig()
    const items = new Map(store.getMerkItems().map((item) => [item.id, item]))
    const { downloaded } = store.getEpisodeIndex()
    const seenOnline = store.getMerkMeta().seenOnline ?? {}
    const due = new Map()
    const better = new Set()
    let woken = false
    for (const { seriesId, at, season, episode, langCode } of releases.expected(now)) {
      const since = reachedCheck(at, now)
      const item = items.get(seriesId)
      if (since === null || !item || !shouldWatchSeries(item, cfg) || !isAniworldUrl(item.url)) continue
      const seen = seenOnline[seriesId]
      let found = (seen?.newAt ?? 0) >= at - 6 * HOUR
      if (episode !== null) {
        const inSeason = season ?? item.season
        found = Boolean(seen) && (seen.maxSeason > inSeason || (seen.maxSeason === inSeason && seen.maxEpisode >= episode))
        const waiting = store
          .getQueue()
          .find((job) => job.seriesId === seriesId && job.season === inSeason && job.episode === episode && ['retrying', 'waiting_language'].includes(job.status))
        if (waiting && waiting.updatedAt < since) {
          store.patchQueueItem(waiting.id, { nextRetryAt: now })
          woken = true
        }
        const key = store.episodeKey(seriesId, inSeason, episode)
        const order = cfg.autoUpgradeLanguage ? languageOrderOf(item) : []
        const wanted = order.indexOf(langCode)
        if (wanted !== -1 && wanted < order.indexOf(downloaded[key]?.language) && (askedUpgradeAt.get(key) ?? 0) < since) better.add(key)
      }
      if (!found && (triedAt.get(seriesId) ?? 0) < since) due.set(seriesId, Math.max(since, due.get(seriesId) ?? 0))
    }
    if (woken) void worker.pumpQueue()
    for (const [seriesId, since] of due) {
      if (checkRunning) {
        // Eine große Runde dauert Minuten: Darin kommt diese Serie als Nächste dran.
        checkedAt.delete(seriesId)
        triedAt.set(seriesId, since)
        urgent.add(seriesId)
        continue
      }
      const { busy } = await runCheckCycle({ reason: 'release', seriesId })
      if (!busy) triedAt.set(seriesId, since)
    }
    if (better.size > 0) await runLanguageUpgradeCheck({ only: better })
    return [...due.keys()]
  }

  /**
   * Erinnerungen aus dem Kalender: läuft bei jedem Takt, auch wenn die automatischen
   * Downloads pausiert sind. Jede fällige Erinnerung erscheint im offenen Fenster, als
   * Windows-Benachrichtigung und – falls eingerichtet – auf dem Handy (Discord, Telegram …).
   */
  function remindFromCalendar(now = new Date()) {
    if (!calendarStore) return []
    const due = calendarStore.takeDueReminders(now)
    if (due.length === 0) return due
    const cfg = store.getConfig()
    for (const entry of due) {
      store.events.emit('reminder', { key: entry.key, title: entry.title, body: entry.body })
      if (cfg.notifyOnReminder === false) continue
      if (cfg.desktopNotifications && onNotify) {
        try {
          onNotify({ title: entry.title, body: entry.body })
        } catch {}
      }
      void dispatchPushNotifications(cfg, { title: entry.title, body: entry.body }).catch(() => {})
    }
    return due
  }

  worker.setOnQueueIdle?.(() => {
    triggerShutdownAfterQueueIfReady()
  })

  let bootTimer = null

  let lastTickAt = 0
  let nextLookAt = 0
  let missedLooks = 0
  /** Antwortete beim letzten Mal niemand? Dann kommt, was darauf wartet, beim ersten Lebenszeichen gleich dran. */
  let offline = false

  function backOnline() {
    offline = false
    if (!store.getConfig().autoRetryOnNetworkRestore) return
    worker.retryWaiting()
    if (Object.values(store.getMerkMeta().unread ?? {}).some((miss) => isPassing(miss.reason))) store.updateMerkMeta({ nextCheckAt: Date.now() })
  }

  /** Der kurze Blick nach Drive: Kam in Sondra eine Serie dazu, ist sie ein paar Sekunden später auch hier. */
  async function look() {
    try {
      await driveService.lookAtMerkliste()
      missedLooks = 0
      nextLookAt = 0
      if (offline) backOnline()
    } catch (err) {
      missedLooks += 1
      if (err?.code === 'offline') offline = true
      // Ist nur das Netz weg, bleibt es bei höchstens einer Minute: Sonst fiele nicht auf, dass es wieder da ist.
      nextLookAt = Date.now() + Math.min(err?.code === 'offline' ? 60_000 : LOOK_REST, TICK * 2 ** Math.min(missedLooks, 6))
    }
  }

  /** Der volle Abgleich: Serien, Folgen in Drive, Kalender und Tagebuch. */
  async function fullSync(cfg) {
    // Auch wenn das Laden pausiert ist: Der Kalender erinnert weiter und braucht den aktuellen
    // Stand. Welche Folgen in Drive liegen, muss er dafür nicht wissen.
    await syncTree({ tree: cfg.enabled })
    await sharedFiles?.sync().catch(() => {})
  }

  async function cleanUp(cfg) {
    if (cfg.cleanupEnabled) await runStorageCleanup({ dryRun: false }).catch(() => {})
    if (cfg.inactivityEnabled) await runInactivityCheck({ dryRun: false }).catch(() => {})
  }

  async function checkRounds(cfg, now) {
    const meta = store.getMerkMeta()
    const roundAt = meta.lastRoundAt ?? meta.lastCheckAt
    if (!roundAt || elapsed(now, roundAt, checkEvery(cfg))) {
      await runCheckCycle({ reason: 'scheduled' })
      await runLanguageUpgradeCheck()
    } else if (now >= (meta.nextCheckAt || Infinity)) {
      const missed = Object.entries(meta.unread ?? {}).filter(([, miss]) => isPassing(miss.reason)).map(([id]) => id)
      if (missed.length > 0) await runCheckCycle({ reason: 'scheduled', only: new Set(missed) })
      else store.updateMerkMeta({ nextCheckAt: roundAt + checkEvery(cfg) })
    }
  }

  /** Eine Aufgabe auf ihrer Spur: Läuft sie noch vom letzten Mal, fällt sie jetzt aus; geht sie schief, bleibt der Rest heil. */
  function lane(name, task) {
    if (lanes.has(name)) return
    lanes.add(name)
    void Promise.resolve()
      .then(task)
      .catch(() => {})
      .finally(() => lanes.delete(name))
  }

  async function tick() {
    const cfg = store.getConfig()
    const now = Date.now()
    const slept = lastTickAt > 0 && (now - lastTickAt > 2 * 60_000 || now < lastTickAt)
    lastTickAt = now

    checkScheduledShutdown(now)
    try {
      remindFromCalendar(new Date(now))
    } catch {}

    if (slept) {
      // Der PC hat geschlafen, oder die Uhr sprang: gleich nachsehen, nicht erst, wenn die alten Fristen um sind.
      nextLookAt = 0
      lastSyncRun = 0
      offline = true
      if (!driveAuth.isConnected()) backOnline()
    }

    if (shutdownWaitingForDownloads || shutdownCountdownEndsAt) return
    lane('queue', () => worker.pumpQueue())
    void worker.settleNotices?.()

    // Der Kalender zeigt die Termine auch, wenn das Laden pausiert ist.
    void releases?.refresh({ all: false, now })

    if (driveAuth.isConnected()) {
      if (now >= nextLookAt) lane('look', look)
      if (elapsed(now, lastSyncRun, Math.max(1, Number(cfg.merkSyncIntervalMinutes) || 5) * 60_000)) {
        lane('drive', () => {
          lastSyncRun = now
          return fullSync(cfg)
        })
      }
      if (cfg.enabled && elapsed(now, lastHeartbeatRun, 2 * 60_000)) {
        lastHeartbeatRun = now
        lane('heartbeat', () => driveService.heartbeatDeviceRecord())
      }
    }

    if (!cfg.enabled) return
    lane('release', () => runReleaseChecks(now))
    lane('rounds', () => checkRounds(cfg, now))
    // Nicht neben einem Abgleich: Der zählte sonst mit, was hier eben gelöscht wird.
    if (!treeSync && elapsed(now, lastCleanupRun, 15 * 60_000)) {
      lane('drive', () => {
        lastCleanupRun = now
        return cleanUp(cfg)
      })
    }
  }

  function start() {
    if (tickTimer) return
    recomputeShutdownSchedule()
    const meta = store.getMerkMeta()
    if (!meta.nextCheckAt || meta.nextCheckAt < Date.now()) {
      store.updateMerkMeta({
        nextCheckAt: Date.now() + 15_000,
      })
    }
    bootTimer = setTimeout(() => {
      bootTimer = null
      void tick()
    }, 3_000)
    bootTimer.unref?.()

    tickTimer = setInterval(() => {
      void tick()
    }, TICK)
    tickTimer.unref?.()
  }

  function stop() {
    clearShutdownTimer()
    if (bootTimer) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  return {
    start,
    stop,
    tick,
    isRunning: () => Boolean(tickTimer),
    isChecking: () => checkRunning,
    getShutdownState,
    recomputeShutdownSchedule,
    setShutdownAfterQueue,
    triggerShutdownAfterQueueIfReady,
    checkScheduledShutdown,
    cancelPendingShutdown,
    runLanguageUpgradeCheck,
    runReleaseChecks,
    remindFromCalendar,
    runCheckCycle,
    requestCheck,
    seriesArrived,
    rulesChanged,
    enqueueManualUrl,
    lookAtSeries,
    enqueuePicks,
    runStorageCleanup,
    runInactivityCheck,
    restoreFromArchive,
  }
}
