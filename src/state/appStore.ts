import { create, type StateCreator } from 'zustand'
import type {
  AdConfig,
  AddResult,
  CheckResult,
  DriveStatusInfo,
  EpisodeRecord,
  LogRecord,
  MerkMeta,
  PanelId,
  QueueJob,
  ReleaseFeed,
  ReleasePreview,
  ReleaseSnapshot,
  SavedLinkItem,
  SeasonPick,
  SeriesOffer,
  SeriesOverride,
  SettingsPart,
  ShutdownState,
  StorageReport,
  ToolsStatusInfo,
} from '../types'

/** Hier lag der Zugangsschlüssel bis 1.1.4. Jetzt gibt es dafür ein Cookie, das kein Skript lesen kann. */
const OLD_TOKEN_KEY = 'sondra-ad:access-token'

/** Tauscht den Zugangsschlüssel gegen ein Cookie, das der Browser von selbst mitschickt. */
export async function signIn(key: string): Promise<void> {
  const res = await fetch('./api/ad/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new Error(data.error || `Anmeldung fehlgeschlagen (${res.status})`)
}

/** Der Schlüssel aus dem Link des Servers (`#schluessel=…`) oder aus einer früheren Version. Danach steht er nirgends mehr. */
async function useGivenKey(): Promise<void> {
  const fromLink = /^#schluessel=(.+)$/.exec(window.location.hash)?.[1]
  if (fromLink) window.history.replaceState(null, '', window.location.pathname + window.location.search)
  let stored: string | null = null
  try {
    stored = localStorage.getItem(OLD_TOKEN_KEY)
    localStorage.removeItem(OLD_TOKEN_KEY)
  } catch {}
  const key = fromLink ? decodeURIComponent(fromLink) : stored
  if (key) await signIn(key).catch(() => {})
}

const live = createLiveQueue()

const withLiveQueue = <T extends object>(data: T): T =>
  'queueRev' in data && 'queue' in data
    ? { ...data, queue: live.whole(useAppStore.getState().queue, data.queue as QueueJob[], Number(data.queueRev)) }
    : data

export async function apiCall<T = Record<string, unknown>>(
  endpoint: string,
  options: { method?: 'GET' | 'POST'; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`./api/ad/${endpoint}`, {
    method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
    headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string }
  if (res.status === 401) {
    useAppStore.setState({ authRequired: true })
    throw new Error(data.error || 'Zugangsschlüssel erforderlich')
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Anfrage fehlgeschlagen (${res.status})`)
  }
  return withLiveQueue(data)
}

const SLUGS: Record<PanelId, string> = {
  uebersicht: '',
  merkliste: '#merkliste',
  kalender: '#kalender',
  warteschlange: '#warteschlange',
  speicher: '#speicher',
  protokoll: '#protokoll',
  einstellungen: '#einstellungen',
}

export function panelFromHash(hash: string): PanelId {
  const clean = hash.replace(/^#/, '').trim().toLowerCase()
  if (clean === 'merkliste') return 'merkliste'
  if (clean === 'kalender') return 'kalender'
  if (clean === 'warteschlange') return 'warteschlange'
  if (clean === 'speicher') return 'speicher'
  if (clean === 'protokoll') return 'protokoll'
  if (clean === 'einstellungen') return 'einstellungen'
  return 'uebersicht'
}

import { IN_ELECTRON_APP } from '../lib/downloads'
import { EMPTY_CALENDAR, EMPTY_RELEASES, type Airing, type CalEvent, type CalendarSnapshot } from '../lib/calendar'
import { createLiveQueue } from '../lib/liveQueue'
import { conceal } from '../lib/locked'
import { markQueued, type Picked } from '../lib/seriesOffer'

export type SurfaceMode = 'loading' | 'app' | 'website'

function initialSurfaceMode(): SurfaceMode {
  if (typeof window === 'undefined') return 'loading'
  if (import.meta.env.VITE_WEBSITE_ONLY === 'true') return 'website'
  const params = new URLSearchParams(window.location.search)
  if (params.get('web') === '1') return 'website'
  if (IN_ELECTRON_APP) return 'app'
  return 'loading'
}

export interface MerkFocus {
  query?: string
  /** Öffnet „Serie hinzufügen“; was hier steht, ist schon ausgefüllt. */
  add?: Partial<Pick<SavedLinkItem, 'title' | 'url' | 'status'>>
}

export interface AppState {
  surfaceMode: SurfaceMode
  panel: PanelId
  enterDirection: number
  ready: boolean
  authRequired: boolean
  runtimeMode: 'desktop' | 'server'
  platform: string
  checking: boolean
  shutdownState: ShutdownState | null
  errorBanner: string | null

  config: AdConfig | null
  drive: DriveStatusInfo | null
  tools: ToolsStatusInfo | null
  merkItems: SavedLinkItem[]
  merkMeta: MerkMeta
  queue: QueueJob[]
  episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
  logs: LogRecord[]
  calendar: CalendarSnapshot
  /** Eingebundene Release-Kalender und ihre Termine. */
  releases: ReleaseSnapshot
  /** Namen gesperrter Serien zeigen – nie gespeichert, siehe `lib/locked.ts`. */
  showLocked: boolean
  /** Fällige Erinnerungen aus dem Kalender, unten im Fenster, bis „OK“. */
  reminderLines: { key: string; title: string; body: string }[]
  storage: StorageReport | null
  loadingStorage: boolean
  /** Die Serie, aus der gerade Staffeln und Folgen ausgewählt werden, und was davon schon angekreuzt ist. */
  seriesOffer: SeriesOffer | null
  picked: Picked

  /** Der offene Teil der Einstellungen; `null` ist auf dem Handy die Liste der Teile. */
  settingsPart: SettingsPart | null
  /** Was Schnellsuche, Kalender und Warteschlange der Merkliste mitgeben: ein Suchwort oder „Serie hinzufügen“. */
  merkFocus: MerkFocus | null

  setPanel: (next: PanelId) => void
  openSettings: (part: SettingsPart | null) => void
  openMerkliste: (focus: MerkFocus) => void
  bootstrap: () => Promise<void>
  refreshStorage: () => Promise<void>
  refreshCalendar: () => Promise<void>
  saveCalendarEvent: (event: Partial<CalEvent>) => Promise<CalEvent>
  deleteCalendarEvent: (id: string) => Promise<void>
  setSeriesAiring: (seriesId: string, airing: Airing | null) => Promise<void>
  fetchReleases: () => Promise<void>
  previewReleases: (url: string) => Promise<ReleasePreview>
  saveReleaseFeed: (feed: Partial<ReleaseFeed>) => Promise<void>
  deleteReleaseFeed: (id: string) => Promise<void>
  /** Holt die Termine aller Quellen sofort neu. */
  refreshReleases: () => Promise<void>
  setShowLocked: (show: boolean) => void
  dismissReminder: (key: string) => void
  updateConfig: (patch: Partial<AdConfig>) => Promise<void>
  toggleEngine: (enabled?: boolean) => Promise<void>
  cancelPendingShutdown: () => Promise<void>
  setShutdownAfterQueue: (enabled: boolean) => Promise<void>
  testPushNotifications: () => Promise<{ channel: string; ok: boolean; status?: number; error?: string }[]>
  testWebdav: () => Promise<{ ok: boolean; status?: number; url?: string }>
  checkNow: (seriesId?: string) => Promise<CheckResult>
  syncMerkliste: () => Promise<void>
  upsertSeries: (item: Partial<SavedLinkItem> & { checkImmediately?: boolean }) => Promise<void>
  removeSeries: (id: string) => Promise<void>
  setSeriesOverride: (seriesId: string, override: SeriesOverride | null) => Promise<void>
  /** Ändert an mehreren Serien nur, was in `patch` steht; `null` darin gilt als Standard, `null` statt `patch` nimmt alle Regeln weg. */
  patchSeriesOverrides: (seriesIds: string[], patch: { [K in keyof SeriesOverride]?: SeriesOverride[K] | null } | null) => Promise<void>
  setSeriesArchived: (id: string, archived: boolean) => Promise<void>
  /** Reiht eine Adresse ein. Gehört sie zu einer ganzen Serie, steht danach `seriesOffer` zum Auswählen da. */
  addQueueUrl: (url: string) => Promise<AddResult & { choose: boolean }>
  /** Liest eine weitere Staffel der angebotenen Serie. */
  readOfferedSeason: (season: number) => Promise<void>
  setPicked: (picked: Picked) => void
  addPicks: (picks: SeasonPick[]) => Promise<AddResult>
  closeSeriesOffer: () => void
  retryJob: (id: string, options?: { preferredHoster?: string | null; anyLanguage?: boolean }) => Promise<void>
  retryAllFailed: () => Promise<number>
  cancelJob: (id: string) => Promise<void>
  cancelAllJobs: () => Promise<number>
  removeJob: (id: string) => Promise<void>
  clearCompletedJobs: () => Promise<void>
  removeHistoryEntry: (payload: { key?: string; jobId?: string }) => Promise<void>
  clearDownloadHistory: () => Promise<void>
  removeWatchHistory: (payload: {
    seriesId?: string
    entryId?: string
    clearAll?: boolean
    undoWatched?: boolean
  }) => Promise<void>
  removeLogEntry: (id: string) => Promise<void>
  clearLogs: () => Promise<void>
}

/** Jede Änderung des Zustands geht zuerst durch `conceal`, auch die von `setState`. */
const concealing =
  (create_: StateCreator<AppState>): StateCreator<AppState> =>
  (set, get, api) => {
    const put: typeof set = (change) =>
      set((state) => {
        const patch = typeof change === 'function' ? change(state) : change
        // Eine offene Auswahl kommt nicht mit jeder neuen Merkliste mit; gesperrt sein kann ihre Serie seitdem trotzdem.
        const offer = patch.merkItems && state.seriesOffer ? { seriesOffer: state.seriesOffer } : {}
        return conceal({ ...offer, ...patch }, patch.showLocked ?? state.showLocked)
      })
    api.setState = put
    return create_(put, get, api)
  }

const PANEL_ORDER: PanelId[] = ['uebersicht', 'merkliste', 'kalender', 'warteschlange', 'speicher', 'protokoll', 'einstellungen']

const initState: StateCreator<AppState> = (set, get) => ({
  surfaceMode: initialSurfaceMode(),
  panel: typeof window !== 'undefined' ? panelFromHash(window.location.hash) : 'uebersicht',
  enterDirection: 0,
  ready: false,
  authRequired: false,
  runtimeMode: 'server',
  platform: 'win32',
  checking: false,
  shutdownState: null,
  errorBanner: null,

  config: null,
  drive: null,
  tools: null,
  merkItems: [],
  merkMeta: { lastSyncAt: 0, lastCheckAt: 0, nextCheckAt: 0 },
  queue: [],
  episodeIndex: { downloaded: {}, archived: {} },
  logs: [],
  calendar: EMPTY_CALENDAR,
  releases: EMPTY_RELEASES,
  showLocked: false,
  reminderLines: [],
  storage: null,
  loadingStorage: false,
  seriesOffer: null,
  picked: {},
  settingsPart: null,
  merkFocus: null,

  setPanel: (next) => {
    const prev = get().panel
    if (prev === next) return
    const dir = PANEL_ORDER.indexOf(next) > PANEL_ORDER.indexOf(prev) ? 20 : -20
    const hash = SLUGS[next]
    if (typeof window !== 'undefined') {
      const url = hash ? `${window.location.pathname}${window.location.search}${hash}` : `${window.location.pathname}${window.location.search}`
      window.history.pushState(null, '', url)
    }
    set({ panel: next, enterDirection: dir })
    window.scrollTo(0, 0)
  },

  openSettings: (part) => {
    set({ settingsPart: part })
    get().setPanel('einstellungen')
  },

  openMerkliste: (focus) => {
    set({ merkFocus: { ...focus } })
    get().setPanel('merkliste')
  },

  bootstrap: async () => {
    if (get().surfaceMode === 'website') return
    try {
      await useGivenKey()
      const res = await fetch('./api/ad/bootstrap')
      if (res.status === 401) {
        set({ surfaceMode: 'app', authRequired: true, errorBanner: null })
        return
      }
      const ct = res.headers.get('content-type') || ''
      if (!res.ok || !ct.includes('application/json')) {
        if (IN_ELECTRON_APP) {
          set({ surfaceMode: 'app', errorBanner: `Lokaler Dienst antwortete unerwartet (${res.status}).` })
        } else {
          set({ surfaceMode: 'website', errorBanner: null })
        }
        return
      }
      const data = (await res.json()) as {
        ok?: boolean
        runtimeMode: 'desktop' | 'server'
        platform: string
        checking: boolean
        shutdownState?: ShutdownState | null
        config: AdConfig
        drive: DriveStatusInfo
        tools: ToolsStatusInfo
        merkItems: SavedLinkItem[]
        merkMeta: MerkMeta
        queue: QueueJob[]
        episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
        logs: LogRecord[]
        calendar?: CalendarSnapshot
        releases?: ReleaseSnapshot
      }
      if (!data || typeof data !== 'object' || !data.config) {
        if (IN_ELECTRON_APP) {
          set({ surfaceMode: 'app', errorBanner: 'Ungültige Antwort vom lokalen Dienst.' })
        } else {
          set({ surfaceMode: 'website', errorBanner: null })
        }
        return
      }

      set({
        surfaceMode: 'app',
        ready: true,
        authRequired: false,
        errorBanner: null,
        runtimeMode: data.runtimeMode,
        platform: data.platform,
        checking: data.checking,
        shutdownState: data.shutdownState ?? null,
        config: data.config,
        drive: data.drive,
        tools: data.tools,
        merkItems: data.merkItems,
        merkMeta: data.merkMeta,
        queue: withLiveQueue(data).queue,
        episodeIndex: data.episodeIndex,
        logs: data.logs,
        calendar: data.calendar ?? EMPTY_CALENDAR,
        releases: data.releases ?? EMPTY_RELEASES,
      })
      void get().refreshStorage()
    } catch (err) {
      if (IN_ELECTRON_APP) {
        set({ surfaceMode: 'app', errorBanner: err instanceof Error ? err.message : String(err) })
      } else {
        set({ surfaceMode: 'website', errorBanner: null })
      }
    }
  },

  refreshStorage: async () => {
    set({ loadingStorage: true })
    try {
      const res = await apiCall<{
        storage: StorageReport
        episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
      }>('storage')
      set({ storage: res.storage, episodeIndex: res.episodeIndex, loadingStorage: false })
    } catch {
      set({ loadingStorage: false })
    }
  },

  refreshCalendar: async () => {
    try {
      const res = await apiCall<{ calendar: CalendarSnapshot }>('calendar')
      set({ calendar: res.calendar ?? EMPTY_CALENDAR })
    } catch {}
  },

  saveCalendarEvent: async (event) => {
    const res = await apiCall<{ event: CalEvent; calendar: CalendarSnapshot }>('calendar/event', { body: { event } })
    set({ calendar: res.calendar })
    return res.event
  },

  deleteCalendarEvent: async (id) => {
    const res = await apiCall<{ calendar: CalendarSnapshot }>('calendar/event/delete', { body: { id } })
    set({ calendar: res.calendar })
  },

  setSeriesAiring: async (seriesId, airing) => {
    const res = await apiCall<{ calendar: CalendarSnapshot }>('calendar/airing', { body: { seriesId, airing } })
    set({ calendar: res.calendar })
  },

  fetchReleases: async () => {
    try {
      const res = await apiCall<{ releases: ReleaseSnapshot }>('releases')
      set({ releases: res.releases })
    } catch {}
  },

  previewReleases: async (url) => (await apiCall<{ preview: ReleasePreview }>('releases/preview', { body: { url } })).preview,

  saveReleaseFeed: async (feed) => {
    const res = await apiCall<{ releases: ReleaseSnapshot }>('releases/save', { body: { feed } })
    set({ releases: res.releases })
  },

  deleteReleaseFeed: async (id) => {
    const res = await apiCall<{ releases: ReleaseSnapshot }>('releases/delete', { body: { id } })
    set({ releases: res.releases })
  },

  refreshReleases: async () => {
    const res = await apiCall<{ releases: ReleaseSnapshot }>('releases/refresh', { body: {} })
    set({ releases: res.releases })
  },

  setShowLocked: (show) => {
    if (show === get().showLocked) return
    const { merkItems, queue, logs, episodeIndex, releases, seriesOffer } = get()
    set({ showLocked: show, merkItems, queue, logs, episodeIndex, releases, seriesOffer })
    // Beim Ausblenden sind die Namen sofort weg; beim Einblenden kennt sie nur der Hintergrunddienst.
    if (show) void get().bootstrap()
  },

  dismissReminder: (key) => {
    set((state) => ({ reminderLines: state.reminderLines.filter((line) => line.key !== key) }))
  },

  updateConfig: async (patch) => {
    const prevCfg = get().config
    if (prevCfg) set({ config: { ...prevCfg, ...patch } })
    const res = await apiCall<{
      config: AdConfig
      drive: DriveStatusInfo
      shutdownState?: ShutdownState
    }>('config', {
      body: patch,
    }).catch((err: unknown) => {
      if (prevCfg) set({ config: prevCfg })
      throw err
    })
    set({
      config: res.config,
      drive: res.drive,
      ...(res.shutdownState ? { shutdownState: res.shutdownState } : {}),
    })
  },

  toggleEngine: async (enabled) => {
    const res = await apiCall<{ config: AdConfig }>('toggle', {
      body: typeof enabled === 'boolean' ? { enabled } : {},
    })
    set({ config: res.config })
  },

  cancelPendingShutdown: async () => {
    const res = await apiCall<{ shutdownState: ShutdownState; config: AdConfig }>('power/cancel-shutdown', {
      body: {},
    })
    set({ shutdownState: res.shutdownState, config: res.config })
  },

  setShutdownAfterQueue: async (enabled) => {
    const res = await apiCall<{ shutdownState: ShutdownState; config: AdConfig }>('power/after-queue', {
      body: { enabled },
    })
    set({ shutdownState: res.shutdownState, config: res.config })
  },

  testPushNotifications: async () => {
    const res = await apiCall<{ results: { channel: string; ok: boolean; status?: number; error?: string }[] }>(
      'notifications/test',
      { body: {} },
    )
    return res.results ?? []
  },

  testWebdav: async () => {
    return apiCall<{ ok: boolean; status?: number; url?: string }>('storage/test-webdav', { body: {} })
  },

  checkNow: async (seriesId) => {
    set({ checking: true })
    try {
      const res = await apiCall<CheckResult & { merkItems: SavedLinkItem[]; merkMeta: MerkMeta; queue: QueueJob[] }>('check-now', {
        body: seriesId ? { seriesId } : {},
      })
      set({
        checking: false,
        merkItems: res.merkItems,
        merkMeta: res.merkMeta,
        queue: res.queue,
      })
      return { checkedSeries: res.checkedSeries ?? 0, totalQueued: res.totalQueued ?? 0, unread: res.unread ?? [] }
    } catch (err) {
      set({ checking: false })
      throw err
    }
  },

  syncMerkliste: async () => {
    const res = await apiCall<{
      merkItems: SavedLinkItem[]
      merkMeta: MerkMeta
      episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
      calendar?: CalendarSnapshot
    }>('merkliste/sync', { body: {} })
    set({
      merkItems: res.merkItems,
      merkMeta: res.merkMeta,
      episodeIndex: res.episodeIndex,
      ...(res.calendar ? { calendar: res.calendar } : {}),
    })
  },

  upsertSeries: async (item) => {
    const res = await apiCall<{ merkItems: SavedLinkItem[] }>('merkliste/upsert', { body: item })
    set({ merkItems: res.merkItems })
  },

  removeSeries: async (id) => {
    const res = await apiCall<{ merkItems: SavedLinkItem[] }>('merkliste/remove', { body: { id } })
    set({ merkItems: res.merkItems })
  },

  setSeriesArchived: async (id, archived) => {
    const res = await apiCall<{ merkItems: SavedLinkItem[] }>('merkliste/archive', { body: { id, archived } })
    set({ merkItems: res.merkItems })
  },

  setSeriesOverride: async (seriesId, override) => {
    const res = await apiCall<{ config: AdConfig }>('merkliste/series-override', {
      body: override === null ? { seriesId, reset: true } : { seriesId, override },
    })
    set({ config: res.config })
  },

  patchSeriesOverrides: async (seriesIds, patch) => {
    const res = await apiCall<{ config: AdConfig }>('merkliste/series-override', {
      body: patch === null ? { seriesIds, reset: true } : { seriesIds, patch },
    })
    set({ config: res.config })
  },

  addQueueUrl: async (url) => {
    const res = await apiCall<AddResult & { series?: SeriesOffer; queue: QueueJob[] }>('queue/add', { body: { url, choose: true } })
    set({ queue: res.queue, ...(res.series ? { seriesOffer: res.series, picked: {} } : {}) })
    return { ...res, choose: Boolean(res.series) }
  },

  readOfferedSeason: async (season) => {
    const url = get().seriesOffer?.url
    if (!url) return
    const { series } = await apiCall<{ series: SeriesOffer }>('queue/look', { body: { url, season } })
    const read = series.seasons.find((entry) => entry.number === season)
    const offer = get().seriesOffer
    // Inzwischen kann die Auswahl zu sein oder eine andere Serie zeigen.
    if (!read || offer?.url !== url) return
    set({ seriesOffer: { ...offer, seasons: offer.seasons.map((entry) => (entry.number === season ? read : entry)) } })
  },

  setPicked: (picked) => set({ picked }),

  addPicks: async (picks) => {
    const { url, title } = get().seriesOffer ?? {}
    const res = await apiCall<AddResult & { queue: QueueJob[] }>('queue/pick', { body: { url, title, picks } })
    set({ queue: res.queue })
    const offer = get().seriesOffer
    if (offer?.url !== url) return res
    // Ging alles, ist die Auswahl erledigt. Sonst bleibt angekreuzt, was nicht zu lesen war.
    const missed = (res.unread ?? []).map(({ season }) => season)
    if (missed.length === 0) get().closeSeriesOffer()
    else if (offer) set({ seriesOffer: { ...offer, seasons: markQueued(offer.seasons, picks, missed) }, picked: Object.fromEntries(missed.map((season) => [season, 'all'])) })
    return res
  },

  closeSeriesOffer: () => set({ seriesOffer: null, picked: {} }),

  retryJob: async (id, options = {}) => {
    const res = await apiCall<{ queue: QueueJob[] }>('queue/retry', { body: { id, ...options } })
    set({ queue: res.queue })
  },

  retryAllFailed: async () => {
    const res = await apiCall<{ count: number; queue: QueueJob[] }>('queue/retry-all', { body: {} })
    set({ queue: res.queue })
    return res.count
  },

  cancelJob: async (id) => {
    const res = await apiCall<{ queue: QueueJob[] }>('queue/cancel', { body: { id } })
    set({ queue: res.queue })
  },

  cancelAllJobs: async () => {
    const res = await apiCall<{ count: number; queue: QueueJob[] }>('queue/cancel-all', { body: {} })
    set({ queue: res.queue })
    return res.count
  },

  removeJob: async (id) => {
    const res = await apiCall<{ queue: QueueJob[] }>('queue/remove', { body: { id } })
    set({ queue: res.queue })
  },

  clearCompletedJobs: async () => {
    const res = await apiCall<{ queue: QueueJob[] }>('queue/clear-completed', { body: {} })
    set({ queue: res.queue })
  },

  removeHistoryEntry: async (payload) => {
    const res = await apiCall<{
      episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
      queue: QueueJob[]
    }>('history/remove', { body: payload })
    set({ episodeIndex: res.episodeIndex, queue: res.queue })
  },

  clearDownloadHistory: async () => {
    const res = await apiCall<{
      episodeIndex: { downloaded: Record<string, EpisodeRecord>; archived: Record<string, EpisodeRecord> }
      queue: QueueJob[]
    }>('history/clear', { body: {} })
    set({ episodeIndex: res.episodeIndex, queue: res.queue })
  },

  removeWatchHistory: async (payload) => {
    const res = await apiCall<{ merkItems: SavedLinkItem[] }>('watch-history/remove', { body: payload })
    set({ merkItems: res.merkItems })
  },

  removeLogEntry: async (id) => {
    const res = await apiCall<{ logs: LogRecord[] }>('logs/remove', { body: { id } })
    set({ logs: res.logs })
  },

  clearLogs: async () => {
    await apiCall('logs/clear', { body: {} })
    set({ logs: [] })
  },
})

export const useAppStore = create<AppState>(concealing(initState))

let sseSource: EventSource | null = null

export function connectLiveEvents(): () => void {
  if (typeof window === 'undefined') return () => undefined

  const openStream = () => {
    sseSource?.close()
    const es = new EventSource('./api/ad/events')
    sseSource = es

    let wasOpen = false
    es.addEventListener('ready', (ev) => {
      // Was geschah, bevor die Leitung stand oder während sie unterbrochen war, hat hier niemand gemeldet.
      if (wasOpen || JSON.parse(ev.data).queueRev !== live.rev()) {
        live.restart()
        void useAppStore.getState().bootstrap()
      }
      wasOpen = true
    })

    es.addEventListener('job', (ev) => {
      try {
        const job = JSON.parse(ev.data) as QueueJob
        useAppStore.setState((s) => ({ queue: live.step(s.queue, job, Number(ev.lastEventId)) }))
      } catch {}
    })

    es.addEventListener('queue', (ev) => {
      try {
        const queue = JSON.parse(ev.data) as QueueJob[]
        useAppStore.setState((s) => ({ queue: live.whole(s.queue, queue, Number(ev.lastEventId)) }))
      } catch {}
    })

    es.addEventListener('log', (ev) => {
      try {
        const log = JSON.parse((ev as MessageEvent).data) as LogRecord
        useAppStore.setState((s) => (s.logs.some(({ id }) => id === log.id) ? {} : { logs: [log, ...s.logs].slice(0, 600) }))
      } catch {}
    })

    es.addEventListener('status', (ev) => {
      try {
        const st = JSON.parse((ev as MessageEvent).data) as { checking?: boolean; shutdownState?: ShutdownState }
        const patch: Partial<AppState> = {}
        if (typeof st.checking === 'boolean') patch.checking = st.checking
        if (st.shutdownState) patch.shutdownState = st.shutdownState
        if (Object.keys(patch).length > 0) useAppStore.setState(patch)
      } catch {}
    })

    es.addEventListener('reminder', (ev) => {
      try {
        const line = JSON.parse((ev as MessageEvent).data) as { key: string; title: string; body: string }
        useAppStore.setState((s) => ({
          reminderLines: [...s.reminderLines.filter((l) => l.key !== line.key), line].slice(-3),
        }))
      } catch {}
    })

    es.addEventListener('change', (ev) => {
      try {
        const chg = JSON.parse((ev as MessageEvent).data) as { type?: string; id?: string; meta?: MerkMeta }
        if (chg.type === 'merkliste' || chg.type === 'drive-auth' || chg.type === 'account-lock' || chg.type === 'episodes' || chg.type === 'config') {
          void useAppStore.getState().bootstrap()
        } else if (chg.type === 'calendar') {
          void useAppStore.getState().refreshCalendar()
          void useAppStore.getState().fetchReleases()
        } else if (chg.type === 'releases') {
          void useAppStore.getState().fetchReleases()
        } else if (chg.type === 'meta' && chg.meta) {
          useAppStore.setState({ merkMeta: chg.meta })
        } else if (chg.type === 'logs-cleared') {
          useAppStore.setState({ logs: [] })
        } else if (chg.type === 'logs-updated' && chg.id) {
          useAppStore.setState((s) => ({ logs: s.logs.filter((l) => l.id !== chg.id) }))
        }
      } catch {}
    })
  }

  openStream()
  const onPopState = () => {
    useAppStore.setState({ panel: panelFromHash(window.location.hash), enterDirection: 0 })
  }
  window.addEventListener('popstate', onPopState)
  // Minimiert, in der Taskleiste oder im Hintergrund: gesperrte Serien sind danach wieder verborgen.
  const onHide = () => {
    if (document.hidden) useAppStore.getState().setShowLocked(false)
  }
  document.addEventListener('visibilitychange', onHide)

  return () => {
    window.removeEventListener('popstate', onPopState)
    document.removeEventListener('visibilitychange', onHide)
    sseSource?.close()
    sseSource = null
  }
}
