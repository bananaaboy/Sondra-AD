import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createAccess, inlineScripts, newKey, pageHeaders } from './access.mjs'
import { cleanPatch, createStore, visibleConfig } from './store.mjs'
import { createDriveAuth } from './driveAuth.mjs'
import { createDriveService } from './driveService.mjs'
import { createMediaTools } from './mediaTools.mjs'
import { createDownloaderWorker } from './downloaderWorker.mjs'
import { createScheduler, normalizeInputUrl } from './scheduler.mjs'
import { createCalendarStore } from './calendar.mjs'
import { createReleaseCalendar } from './releaseCalendar.mjs'
import { createSharedFiles } from './sharedFiles.mjs'
import { dispatchPushNotifications } from './pushNotify.mjs'
import { testWebdavConnection } from './webdavClient.mjs'
import { looksLikeCookies } from './vault.mjs'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

function resolveStaticFile(root, pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const resolvedRoot = path.resolve(root)
  const candidate = path.resolve(resolvedRoot, '.' + path.posix.normalize(decoded))
  const inside = candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep)
  if (!inside) return null
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  return path.extname(decoded) ? null : path.join(resolvedRoot, 'index.html')
}

async function readBodyJson(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > 2 * 1024 * 1024) throw new Error('Anfrage zu groß')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const raw = Buffer.concat(chunks).toString('utf8')
  // Formulare fremder Seiten können nur andere Arten schicken.
  if (raw && !/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new Error('Erwartet wird application/json.')
  return raw ? JSON.parse(raw) : {}
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/** Kürzer lässt sich ein selbst gewählter Zugangsschlüssel durchprobieren. */
const KEY_MIN = 12

export async function createEngineServer({
  rootDir,
  dataDir,
  host = '127.0.0.1',
  port = 47210,
  runtimeMode = 'server',
  /** Verschließt mit Windows, siehe `openVault`. */
  vault = null,
  portable = false,
  resetVault = false,
  /** Der Schlüssel des App-Fensters, bei jedem Start ein neuer. */
  windowKey = null,
  /** Der Server verlangt immer einen Zugangsschlüssel und legt beim ersten Start einen an. */
  requireKey = false,
  openExternal = null,
  builtClientId = '',
  builtClientSecret = '',
  onNotify = null,
  onFocus = null,
  onAutostartChange = null,
  onConfigChange = null,
  onPowerAction = undefined,
  fetchImpl = fetch,
}) {
  const store = createStore(dataDir, { wrap: vault, portable, reset: resetVault })
  const settleTimer = setInterval(() => store.vault.settle() && clearInterval(settleTimer), 15_000)
  settleTimer.unref?.()
  let driveService = null
  let scheduler = null
  const driveAuth = createDriveAuth({
    dataDir,
    store,
    openExternal,
    onConnected: () => {
      onFocus?.()
      if (driveService) {
        void driveService
          .syncMerkliste()
          .then((synced) => {
            if (
              store.getConfig().enabled &&
              scheduler?.isRunning() &&
              store.getMerkItems().length > 0 &&
              !synced?.news?.length && !synced?.changed?.length
            ) {
              void scheduler.requestCheck({ reason: 'auto' })
            }
          })
          .catch(() => {})
        void driveService.heartbeatDeviceRecord().catch(() => {})
      }
    },
    builtClientId,
    builtClientSecret,
    fetchImpl,
  })
  driveService = createDriveService({
    store,
    driveAuth,
    fetchImpl,
  })
  const mediaTools = createMediaTools({
    dataDir,
    store,
    fetchImpl,
  })
  const worker = createDownloaderWorker({
    store,
    driveAuth,
    driveService,
    mediaTools,
    onNotify,
  })
  const calendarStore = createCalendarStore({ store })
  const releases = createReleaseCalendar({ store, calendarStore })
  const sharedFiles = createSharedFiles({ store, driveAuth, driveService, calendarStore })
  // Nach jedem Abgleich ist bekannt, welche Sendetage Sondra schon hat – dann ziehen alte Einträge um.
  driveService.onMerklisteSynced((result) => {
    worker.cancelArchivedJobs()
    if (calendarStore.moveAiringToSeries()) void driveService.pushMerkliste().catch(() => {})
    scheduler?.seriesArrived(result)
  })
  if (!driveAuth.isConnected()) calendarStore.moveAiringToSeries()
  scheduler = createScheduler({
    store,
    driveAuth,
    driveService,
    mediaTools,
    worker,
    calendarStore,
    releases,
    sharedFiles,
    onNotify,
    ...(onPowerAction ? { onPowerAction } : {}),
  })

  const driveStatus = () => ({ ...driveAuth.getStatus(), accountLock: driveService.accountLock.status() })

  const sseClients = new Set()
  const broadcastSse = (event, data, id) => {
    const line = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(line)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  store.events.on('job', (job, rev) => broadcastSse('job', job, rev))
  store.events.on('queue', (queue, rev) => broadcastSse('queue', queue, rev))
  store.events.on('log', (log) => broadcastSse('log', log))
  store.events.on('status', (st) => broadcastSse('status', st))
  store.events.on('change', (chg) => broadcastSse('change', chg))
  store.events.on('reminder', (line) => broadcastSse('reminder', line))

  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, 20_000)
  sseHeartbeat.unref?.()

  const access = createAccess({ store, windowKey, port: () => server.address()?.port ?? port })
  let createdKey = ''
  if (requireKey && !access.keyOf()) {
    createdKey = newKey()
    store.saveConfig({ remoteAccessToken: createdKey })
  }

  const indexFile = rootDir ? path.join(rootDir, 'index.html') : null
  const headers = pageHeaders(indexFile && fs.existsSync(indexFile) ? inlineScripts(fs.readFileSync(indexFile, 'utf8')) : [])
  const config = () => visibleConfig(store.getConfig())

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
    const safeUrl = (req.url ?? '/').replace(/^\/{2,}/, '/')
    if (!URL.canParse(safeUrl, 'http://localhost')) return sendJson(res, 400, { ok: false, error: 'Unbekannte Adresse.' })
    const urlObj = new URL(safeUrl, 'http://localhost')

    if (urlObj.pathname.startsWith('/api/ad/')) {
      if (urlObj.pathname === '/api/ad/login' && req.method === 'POST') {
        const body = await readBodyJson(req).catch(() => ({}))
        const refusal = access.signIn(req, res, body?.key)
        return refusal ? sendJson(res, refusal.status, { ok: false, error: refusal.error }) : sendJson(res, 200, { ok: true })
      }
      const refusal = access.check(req)
      if (refusal) return sendJson(res, refusal.status, { ok: false, error: refusal.error })

      if (urlObj.pathname === '/api/ad/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        })
        res.write(`event: ready\ndata: ${JSON.stringify({ queueRev: store.queueNow().queueRev })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      try {
        const route = urlObj.pathname.slice('/api/ad/'.length)
        const body = req.method === 'POST' ? await readBodyJson(req) : {}

        if (route === 'bootstrap' && req.method === 'GET') {
          const tools = await mediaTools.getToolsStatus()
          return sendJson(res, 200, {
            ok: true,
            runtimeMode,
            platform: process.platform,
            checking: scheduler.isChecking(),
            shutdownState: scheduler.getShutdownState(),
            config: config(),
            drive: driveStatus(),
            tools,
            merkItems: store.getMerkItems(),
            merkMeta: store.getMerkMeta(),
            ...store.queueNow(),
            episodeIndex: store.getEpisodeIndex(),
            logs: store.getLogs(400),
            calendar: calendarStore.snapshot(),
            releases: releases.snapshot(),
          })
        }

        if (route === 'releases' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, releases: releases.snapshot() })
        }

        if (route === 'releases/preview' && req.method === 'POST') {
          const preview = await releases.preview(body.url)
          return sendJson(res, 200, { ok: true, preview })
        }

        if (route === 'releases/save' && req.method === 'POST') {
          const feed = releases.saveFeed(body.feed || {})
          if (!feed) return sendJson(res, 400, { ok: false, error: 'Der Kalender konnte nicht hinzugefügt werden.' })
          return sendJson(res, 200, { ok: true, feed, releases: releases.snapshot() })
        }

        if (route === 'releases/delete' && req.method === 'POST') {
          releases.deleteFeed(String(body.id || ''))
          return sendJson(res, 200, { ok: true, releases: releases.snapshot() })
        }

        if (route === 'releases/refresh' && req.method === 'POST') {
          await releases.refresh()
          return sendJson(res, 200, { ok: true, releases: releases.snapshot() })
        }

        if (route === 'calendar' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, calendar: calendarStore.snapshot() })
        }

        if (route === 'calendar/event' && req.method === 'POST') {
          const saved = calendarStore.saveEvent(body.event || {})
          if (!saved) return sendJson(res, 400, { ok: false, error: 'Der Eintrag konnte nicht gespeichert werden.' })
          return sendJson(res, 200, { ok: true, event: saved, calendar: calendarStore.snapshot() })
        }

        if (route === 'calendar/event/delete' && req.method === 'POST') {
          calendarStore.deleteEvent(String(body.id || ''))
          return sendJson(res, 200, { ok: true, calendar: calendarStore.snapshot() })
        }

        if (route === 'calendar/airing' && req.method === 'POST') {
          const seriesId = String(body.seriesId || '')
          if (!seriesId) return sendJson(res, 400, { ok: false, error: 'seriesId fehlt' })
          const result = calendarStore.setAiring(seriesId, body.airing || null)
          if (body.airing && !result) return sendJson(res, 400, { ok: false, error: 'Ungültiger Sendetag.' })
          if (driveAuth.isConnected()) void driveService.pushMerkliste().catch(() => {})
          return sendJson(res, 200, { ok: true, calendar: calendarStore.snapshot() })
        }

        if (route === 'config' && req.method === 'POST') {
          const prev = store.getConfig()
          const patch = cleanPatch(body)
          const key = patch.remoteAccessToken?.trim()
          if (key === '' && requireKey) return sendJson(res, 400, { ok: false, error: 'Der Server braucht einen Zugangsschlüssel.' })
          if (key && key.length < KEY_MIN) return sendJson(res, 400, { ok: false, error: `Der Zugangsschlüssel braucht mindestens ${KEY_MIN} Zeichen.` })
          const updated = store.saveConfig(patch)
          // Wer den Schlüssel ändert, bleibt selbst angemeldet.
          if (key && !windowKey) access.setSession(req, res)
          if (typeof body.autostartWindows === 'boolean' && body.autostartWindows !== prev.autostartWindows) {
            await onAutostartChange?.(body.autostartWindows)
          }
          onConfigChange?.(updated)
          const shutdownState = scheduler.recomputeShutdownSchedule()
          // Auch eine andere Sprache, Reihenfolge oder Anzahl gilt sofort für das, was schon wartet.
          void worker.pumpQueue()
          const monitoringBroadened =
            !prev.enabled ||
            updated.backlogMode !== prev.backlogMode ||
            JSON.stringify(updated.watchStatuses || []) !== JSON.stringify(prev.watchStatuses || [])
          if (updated.enabled && monitoringBroadened && scheduler.isRunning() && store.getMerkItems().length > 0) {
            void scheduler.requestCheck({ reason: 'auto' })
          }
          return sendJson(res, 200, {
            ok: true,
            config: config(),
            drive: driveStatus(),
            shutdownState,
          })
        }

        if (route === 'power/cancel-shutdown' && req.method === 'POST') {
          const shutdownState = scheduler.cancelPendingShutdown()
          return sendJson(res, 200, { ok: true, shutdownState, config: config() })
        }

        if (route === 'power/after-queue' && req.method === 'POST') {
          const shutdownState = scheduler.setShutdownAfterQueue(Boolean(body.enabled))
          return sendJson(res, 200, { ok: true, shutdownState, config: config() })
        }

        if (route === 'notifications/test' && req.method === 'POST') {
          const cfg = { ...store.getConfig(), ...cleanPatch(body) }
          const results = await dispatchPushNotifications(cfg, {
            title: 'Sondra AD · Test-Meldung',
            body: 'Push-Benachrichtigungen sind korrekt eingerichtet.',
            level: 'info',
          })
          return sendJson(res, 200, { ok: true, results })
        }

        if (route === 'storage/test-webdav' && req.method === 'POST') {
          const cfg = { ...store.getConfig(), ...cleanPatch(body) }
          const result = await testWebdavConnection({
            url: cfg.webdavUrl,
            username: cfg.webdavUsername,
            password: cfg.webdavPassword,
            basePath: cfg.webdavBasePath,
          })
          return sendJson(res, 200, result)
        }

        if (route === 'toggle' && req.method === 'POST') {
          const cur = store.getConfig()
          const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !cur.enabled
          const updated = store.saveConfig({ enabled: nextEnabled })
          onConfigChange?.(updated)
          store.addLog({
            category: 'system',
            title: nextEnabled ? 'Auto-Downloader fortgesetzt' : 'Auto-Downloader pausiert',
            message: nextEnabled
              ? 'Hintergrund-Überwachung und Warteschlange sind aktiv.'
              : 'Automatische Prüfungen und Downloads wurden angehalten.',
          })
          if (nextEnabled) {
            void worker.pumpQueue()
            if (!cur.enabled && scheduler.isRunning() && store.getMerkItems().length > 0) {
              void scheduler.requestCheck({ reason: 'auto' })
            }
          }
          return sendJson(res, 200, { ok: true, enabled: updated.enabled, config: config() })
        }

        if (route === 'check-now' && req.method === 'POST') {
          const result = await scheduler.runCheckCycle({
            reason: 'manual',
            seriesId: body.seriesId || null,
          })
          if (result.busy) return sendJson(res, 409, { ok: false, error: 'Es läuft schon eine Prüfung. Neue Folgen erscheinen gleich in der Warteschlange.' })
          return sendJson(res, 200, {
            ...result,
            merkItems: store.getMerkItems(),
            merkMeta: store.getMerkMeta(),
            ...store.queueNow(),
          })
        }

        if (route === 'merkliste/sync' && req.method === 'POST') {
          const result = await driveService.syncMerkliste()
          await sharedFiles.sync()
          return sendJson(res, 200, {
            ...result,
            calendar: calendarStore.snapshot(),
            merkItems: store.getMerkItems(),
            merkMeta: store.getMerkMeta(),
            episodeIndex: store.getEpisodeIndex(),
          })
        }

        if (route === 'merkliste/upsert' && req.method === 'POST') {
          const current = store.getMerkItems()
          const existing = body.id ? current.find((i) => i.id === body.id) : null
          const normalizedBody =
            typeof body.url === 'string' && body.url.trim()
              ? { ...body, url: normalizeInputUrl(body.url) }
              : body
          // Geändert wird nur, was mitgeschickt wurde – alles andere bleibt, wie es in Sondra steht.
          const incoming = normalizeMerkItem({
            ...existing,
            ...normalizedBody,
            ...(existing && body.status && body.status !== existing.status ? { unknownStatus: undefined } : {}),
            updatedAt: Date.now(),
          })
          const next = existing ? current.map((entry) => (entry === existing ? incoming : entry)) : [incoming, ...current]
          const removed = store.getMerkRemoved()
          delete removed[incoming.id]
          store.saveMerkliste(next, removed)
          if (driveAuth.isConnected()) {
            await driveService.pushMerkliste().catch(() => {})
          }
          if (body.checkImmediately !== false && incoming.url) {
            void scheduler.requestCheck({ reason: 'manual', seriesId: incoming.id })
          }
          return sendJson(res, 200, { ok: true, item: incoming, merkItems: store.getMerkItems() })
        }

        if (route === 'merkliste/remove' && req.method === 'POST') {
          const id = String(body.id || '')
          const next = store.getMerkItems().filter((i) => i.id !== id)
          const removed = { ...store.getMerkRemoved(), [id]: Date.now() }
          store.saveMerkliste(next, removed)
          if (driveAuth.isConnected()) {
            await driveService.pushMerkliste().catch(() => {})
          }
          return sendJson(res, 200, { ok: true, merkItems: store.getMerkItems() })
        }

        // Eine in Sondra archivierte Serie wieder laden lassen – oder hier archivieren. Dieselbe
        // Markierung wie in Sondra, sie gilt auf allen Geräten.
        if (route === 'merkliste/archive' && req.method === 'POST') {
          const id = String(body.id || '')
          const items = store.getMerkItems()
          if (!items.some((item) => item.id === id)) return sendJson(res, 404, { ok: false, error: 'Serie nicht gefunden.' })
          const now = Date.now()
          const archive = { state: body.archived ? 'in' : 'out', at: now }
          store.saveMerkliste(items.map((item) => (item.id === id ? { ...item, archive, updatedAt: now } : item)))
          if (body.archived) worker.cancelArchivedJobs()
          else if (store.getConfig().enabled && scheduler.isRunning()) {
            void scheduler.requestCheck({ reason: 'auto', seriesId: id })
          }
          if (driveAuth.isConnected()) void driveService.pushMerkliste().catch(() => {})
          return sendJson(res, 200, { ok: true, merkItems: store.getMerkItems() })
        }

        if (route === 'merkliste/series-override' && req.method === 'POST') {
          // `patch` ändert an jeder dieser Serien nur, was darin steht (`null` nimmt es heraus); `override` ersetzt alles.
          const seriesIds = (Array.isArray(body.seriesIds) ? body.seriesIds : [body.seriesId]).filter(Boolean).map(String)
          if (seriesIds.length === 0) return sendJson(res, 400, { ok: false, error: 'seriesId fehlt' })
          const overrides = { ...(store.getConfig().seriesOverrides || {}) }
          for (const seriesId of seriesIds) {
            const next = body.reset ? {} : body.patch ? { ...overrides[seriesId], ...body.patch } : { ...(body.override || {}) }
            const kept = Object.entries(next).filter(([, value]) => value !== null)
            if (kept.length > 0) overrides[seriesId] = Object.fromEntries(kept)
            else delete overrides[seriesId]
          }
          store.saveConfig({ seriesOverrides: overrides })
          // Eine andere Sprache oder ein größeres Budget gilt auch für das, was schon wartet.
          void worker.pumpQueue()
          scheduler.rulesChanged(seriesIds)
          return sendJson(res, 200, { ok: true, config: config() })
        }

        if (route === 'queue/add' && req.method === 'POST') {
          const result = await scheduler.enqueueManualUrl(body)
          return sendJson(res, 200, { ok: true, ...result, ...store.queueNow() })
        }

        if (route === 'queue/look' && req.method === 'POST') {
          return sendJson(res, 200, { ok: true, series: await scheduler.lookAtSeries(body) })
        }

        if (route === 'queue/pick' && req.method === 'POST') {
          const result = await scheduler.enqueuePicks(body)
          return sendJson(res, 200, { ok: true, ...result, ...store.queueNow() })
        }

        if (route === 'queue/retry' && req.method === 'POST') {
          const job = worker.retryJob(String(body.id || ''), body.preferredHoster ?? null, body.anyLanguage === true)
          return sendJson(res, 200, { ok: true, job, ...store.queueNow() })
        }

        if (route === 'queue/retry-all' && req.method === 'POST') {
          const count = worker.retryAllFailed()
          return sendJson(res, 200, { ok: true, count, ...store.queueNow() })
        }

        if (route === 'queue/cancel' && req.method === 'POST') {
          worker.cancelJob(String(body.id || ''))
          return sendJson(res, 200, { ok: true, ...store.queueNow() })
        }

        if (route === 'queue/cancel-all' && req.method === 'POST') {
          const count = worker.cancelAllJobs()
          return sendJson(res, 200, { ok: true, count, ...store.queueNow() })
        }

        if (route === 'queue/remove' && req.method === 'POST') {
          worker.removeJob(String(body.id || ''))
          return sendJson(res, 200, { ok: true, ...store.queueNow() })
        }

        if (route === 'queue/clear-completed' && req.method === 'POST') {
          worker.clearCompletedJobs()
          return sendJson(res, 200, { ok: true, ...store.queueNow() })
        }

        if (route === 'history/remove' && req.method === 'POST') {
          if (body.key) {
            store.clearDownloadHistory([String(body.key)])
          }
          if (body.jobId) {
            worker.removeJob(String(body.jobId))
          }
          return sendJson(res, 200, {
            ok: true,
            episodeIndex: store.getEpisodeIndex(),
            ...store.queueNow(),
          })
        }

        if (route === 'history/clear' && req.method === 'POST') {
          worker.clearCompletedJobs()
          store.clearDownloadHistory()
          return sendJson(res, 200, {
            ok: true,
            episodeIndex: store.getEpisodeIndex(),
            ...store.queueNow(),
          })
        }

        if (route === 'watch-history/remove' && req.method === 'POST') {
          const now = Date.now()
          if (body.clearAll) {
            const next = store.getMerkItems().map((item) =>
              Array.isArray(item.history) && item.history.length > 0
                ? { ...item, history: [], updatedAt: now }
                : item,
            )
            store.saveMerkliste(next)
          } else {
            const sid = String(body.seriesId || '')
            const eid = String(body.entryId || '')
            const next = store.getMerkItems().map((item) => {
              if (item.id !== sid) return item
              const target = (item.history || []).find((h) => h.id === eid)
              const nextHistory = (item.history || []).filter((h) => h.id !== eid)
              let nextSeasons = item.seasons
              if (body.undoWatched && target && Array.isArray(item.seasons)) {
                nextSeasons = item.seasons.map((s) =>
                  s.number === target.season
                    ? { ...s, watched: (s.watched || []).filter((ep) => ep !== target.episode) }
                    : s,
                )
              }
              return {
                ...item,
                history: nextHistory,
                ...(nextSeasons ? { seasons: nextSeasons } : {}),
                updatedAt: now,
              }
            })
            store.saveMerkliste(next)
          }
          if (driveAuth.isConnected()) {
            void driveService.pushMerkliste().catch(() => {})
          }
          return sendJson(res, 200, { ok: true, merkItems: store.getMerkItems() })
        }

        if (route === 'storage' && req.method === 'GET') {
          const info = await driveService.inspectStorage()
          return sendJson(res, 200, { ok: true, storage: info, episodeIndex: store.getEpisodeIndex() })
        }

        if (route === 'storage/cleanup' && req.method === 'POST') {
          const result = await scheduler.runStorageCleanup({ dryRun: Boolean(body.dryRun) })
          const storage = await driveService.inspectStorage().catch(() => null)
          return sendJson(res, 200, { ...result, storage, episodeIndex: store.getEpisodeIndex() })
        }

        if (route === 'archive/run' && req.method === 'POST') {
          const result = await scheduler.runInactivityCheck({ dryRun: Boolean(body.dryRun) })
          const storage = await driveService.inspectStorage().catch(() => null)
          return sendJson(res, 200, { ...result, storage, episodeIndex: store.getEpisodeIndex() })
        }

        if (route === 'archive/restore' && req.method === 'POST') {
          const result = await scheduler.restoreFromArchive(body)
          const storage = await driveService.inspectStorage().catch(() => null)
          return sendJson(res, 200, { ...result, storage, episodeIndex: store.getEpisodeIndex() })
        }

        if (route === 'logs' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, logs: store.getLogs(1000) })
        }

        if (route === 'logs/remove' && req.method === 'POST') {
          store.removeLog(String(body.id || ''))
          return sendJson(res, 200, { ok: true, logs: store.getLogs(1000) })
        }

        if (route === 'logs/clear' && req.method === 'POST') {
          store.clearLogs()
          return sendJson(res, 200, { ok: true, logs: [] })
        }

        if (route === 'drive/start' && req.method === 'POST') {
          const flow = await driveAuth.startAuthFlow({
            openBrowser: Boolean(body.openBrowser),
          })
          return sendJson(res, 200, { ok: true, ...flow, drive: driveStatus() })
        }

        if (route === 'drive/callback' && req.method === 'POST') {
          const status = await driveAuth.completeCallback(body.input ?? body)
          if (status.connected) {
            void driveService
              .syncMerkliste()
              .then((synced) => {
                if (
                  store.getConfig().enabled &&
                  scheduler.isRunning() &&
                  store.getMerkItems().length > 0 &&
                  !synced?.news?.length && !synced?.changed?.length
                ) {
                  void scheduler.requestCheck({ reason: 'auto' })
                }
              })
              .catch(() => {})
            void driveService.heartbeatDeviceRecord().catch(() => {})
          }
          return sendJson(res, 200, { ok: true, drive: driveStatus(), merkItems: store.getMerkItems() })
        }

        if (route === 'drive/disconnect' && req.method === 'POST') {
          await driveAuth.disconnect()
          driveService.forgetAccount()
          return sendJson(res, 200, { ok: true, drive: driveStatus() })
        }

        // Die Sperre, die in Sondra auf allen Geräten gilt. Die Eingabe wird weder gespeichert noch protokolliert.
        if (route === 'drive/unlock' && req.method === 'POST') {
          if (!(await driveService.unlockAccount(String(body.secret ?? '').slice(0, 200)))) {
            return sendJson(res, 400, { ok: false, error: 'Das ist nicht die Sperre, die in Sondra gilt. Bitte noch einmal.' })
          }
          await driveService.syncMerkliste()
          await sharedFiles.sync()
          return sendJson(res, 200, { ok: true, drive: driveStatus(), merkItems: store.getMerkItems(), merkMeta: store.getMerkMeta() })
        }

        if (route === 'sondra/import' && req.method === 'POST') {
          const imported = await driveAuth.importFromLocalSondra(body.customDir || '')
          if (driveAuth.isConnected()) {
            const synced = await driveService.syncMerkliste().catch(() => null)
            await driveService.heartbeatDeviceRecord().catch(() => {})
            if (
              store.getConfig().enabled &&
              scheduler.isRunning() &&
              store.getMerkItems().length > 0 &&
              !synced?.news?.length && !synced?.changed?.length
            ) {
              void scheduler.requestCheck({ reason: 'auto' })
            }
          }
          return sendJson(res, 200, {
            ok: true,
            imported,
            config: config(),
            drive: driveStatus(),
            merkItems: store.getMerkItems(),
          })
        }

        if (route === 'pairing/export' && req.method === 'POST') {
          const bundle = driveAuth.exportPairing(body.passphrase)
          return sendJson(res, 200, { ok: true, bundle })
        }

        if (route === 'pairing/import' && req.method === 'POST') {
          const status = await driveAuth.importPairing(body.bundle, body.passphrase)
          if (status.connected) {
            const synced = await driveService.syncMerkliste().catch(() => null)
            await driveService.heartbeatDeviceRecord().catch(() => {})
            if (
              store.getConfig().enabled &&
              scheduler.isRunning() &&
              store.getMerkItems().length > 0 &&
              !synced?.news?.length && !synced?.changed?.length
            ) {
              void scheduler.requestCheck({ reason: 'auto' })
            }
          }
          return sendJson(res, 200, {
            ok: true,
            drive: driveStatus(),
            config: config(),
            merkItems: store.getMerkItems(),
          })
        }

        if (route === 'cookies/upload' && req.method === 'POST') {
          const content = String(body.content || '')
          if (content.trim() && !looksLikeCookies(content)) {
            return sendJson(res, 400, { ok: false, error: 'Das ist keine cookies.txt. Erwartet wird das Netscape-Format, wie es Browser-Erweiterungen speichern.' })
          }
          store.setCookies(content.trim() ? content : '')
          if (!content.trim()) return sendJson(res, 200, { ok: true, config: config() })
          store.addLog({
            category: 'system',
            title: 'Portal-Cookies hinterlegt',
            message: `cookies.txt (${content.split('\n').length} Zeilen) verschlüsselt gespeichert.`,
          })
          return sendJson(res, 200, { ok: true, config: config() })
        }

        if (route === 'tools/install-ytdlp' && req.method === 'POST') {
          await mediaTools.installYtdlp()
          const tools = await mediaTools.getToolsStatus()
          return sendJson(res, 200, { ok: true, tools })
        }

        if (route === 'devices/heartbeat' && req.method === 'POST') {
          const resHb = await driveService.heartbeatDeviceRecord()
          return sendJson(res, 200, { ok: true, result: resHb })
        }

        return sendJson(res, 404, { ok: false, error: 'Unbekannter Endpunkt' })
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: String(err?.message ?? err),
        })
      }
    }

    if (!rootDir || !fs.existsSync(path.join(rootDir, 'index.html'))) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Sondra AD Hintergrund-Dienst läuft.')
      return
    }

    const staticFile = resolveStaticFile(rootDir, urlObj.pathname)
    if (!staticFile) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Nicht gefunden.')
      return
    }

    res.setHeader('Content-Type', MIME_TYPES[path.extname(staticFile).toLowerCase()] ?? 'application/octet-stream')
    if (staticFile.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    } else {
      res.setHeader('Cache-Control', 'no-cache')
    }
    const stream = fs.createReadStream(staticFile)
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500
      res.end()
    })
    stream.pipe(res)
  })

  const listenOn = (candidatePort) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(candidatePort, host)
    })

  let bound = false
  for (let attempt = 0; attempt < 10 && !bound; attempt += 1) {
    try {
      await listenOn(port)
      bound = true
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err
      if (port === 0 || err.code === 'EACCES') break
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  if (!bound) {
    await listenOn(0)
  }

  const boundPort = server.address().port
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host
  const url = `http://${displayHost}:${boundPort}/`

  scheduler.start()

  const close = async () => {
    scheduler.stop()
    sharedFiles.stop()
    await worker.stop()
    mediaTools.stop()
    clearInterval(sseHeartbeat)
    clearInterval(settleTimer)
    store.vault.settle()
    for (const c of sseClients) {
      try {
        c.end()
      } catch {}
    }
    sseClients.clear()
    store.flushQueue()
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  return {
    server,
    url,
    access,
    /** Nur beim ersten Start des Servers: der eben angelegte Zugangsschlüssel. */
    createdKey,
    port: boundPort,
    store,
    driveAuth,
    driveService,
    mediaTools,
    worker,
    scheduler,
    calendarStore,
    releases,
    sharedFiles,
    close,
  }
}
