/**
 * Eingebundene Release-Kalender (AniWorld, SerienStream, AniList, LiveChart, .ics) – dieselben
 * Regeln wie in Sondra (`src/lib/calendarFeeds.ts`). Welche Quellen es gibt, welche Serien und
 * Sprachen sie zeigen, steht in der gemeinsamen Kalenderdatei in Google Drive; die Termine selbst
 * holt jedes Gerät selbst.
 *
 * Hier steht nur, was ohne Netz und ohne Dateien auskommt.
 */

import { urlsMatchSeries } from './merklisteMerge.mjs'

export const FEEDS_MAX = 20
export const ENTRIES_PER_FEED_MAX = 600
/** So lange wird eine entfernte Quelle gemerkt, damit sie kein anderes Gerät zurückbringt. */
const REMOVED_KEPT_MS = 400 * 24 * 60 * 60_000

export const FEED_PRESETS = [
  { label: 'AniWorld', provider: 'aniworld', url: 'https://aniworld.to/animekalender' },
  { label: 'SerienStream', provider: 'serienstream', url: 'https://serienstream.to/serienkalender' },
  { label: 'AniList', provider: 'anilist', url: 'https://anilist.co/airing' },
  { label: 'LiveChart', provider: 'livechart', url: 'https://www.livechart.me/schedule' },
]

const YMD = /^\d{4}-\d{2}-\d{2}$/
const HM = /^\d{2}:\d{2}$/
const pad = (n) => String(n).padStart(2, '0')
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const uniqueTexts = (list, max) =>
  Array.isArray(list) ? [...new Set(list.filter((s) => typeof s === 'string' && s.trim().length > 0))].slice(0, max) : []

/** Titel ohne Akzente, Satzzeichen und Großschreibung – so vergleicht Sondra Serien aus Kalendern. */
export function normalizeSeriesMatchKey(title) {
  return String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Tag und Uhrzeit auf der Wanduhr hier. Nennt die Quelle den genauen Moment, zählt der. */
export function entryLocalDateTime(entry) {
  if (isFiniteNumber(entry.airingAt) && entry.airingAt > 0) {
    const dt = new Date(entry.airingAt * 1000)
    if (!Number.isNaN(dt.getTime())) {
      return {
        date: `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`,
        time: `${pad(dt.getHours())}:${pad(dt.getMinutes())}`,
      }
    }
  }
  return { date: entry.date, time: entry.time }
}

const FEED_KEYS = [
  'id',
  'url',
  'provider',
  'label',
  'mode',
  'selectedSeries',
  'languages',
  'fields',
  'enabled',
  'updatedAt',
  'lastFetchedAt',
]

/** Eine Quelle, geprüft; null, wenn sie keine Adresse hat. Felder einer neueren Sondra-App bleiben stehen. */
export function normalizeCalendarFeed(raw) {
  if (!raw || typeof raw !== 'object') return null
  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 500) : ''
  if (!/^https?:\/\//i.test(url)) return null
  const fields = raw.fields && typeof raw.fields === 'object' ? raw.fields : {}
  const text = (value, max, fallback) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback)
  return {
    id: text(raw.id, 60, `feed:${url}`.slice(0, 60)),
    url,
    provider: text(raw.provider, 40, 'custom'),
    label: text(raw.label, 80, url),
    mode: raw.mode === 'all' || raw.mode === 'selected' ? raw.mode : 'merkliste',
    selectedSeries: uniqueTexts(raw.selectedSeries, 500),
    languages: uniqueTexts(raw.languages, 10),
    fields: {
      time: fields.time !== false,
      episode: fields.episode !== false,
      language: fields.language !== false,
      link: fields.link !== false,
    },
    enabled: raw.enabled !== false,
    updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : 0,
    ...(isFiniteNumber(raw.lastFetchedAt) ? { lastFetchedAt: raw.lastFetchedAt } : {}),
    ...Object.fromEntries(Object.entries(raw).filter(([key, value]) => !FEED_KEYS.includes(key) && value !== undefined)),
  }
}

/** Ein Termin aus einer Quelle, geprüft; null ohne Titel oder Datum. */
export function normalizeFeedEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 160) : ''
  const date = typeof raw.date === 'string' && YMD.test(raw.date) ? raw.date : ''
  if (!title || !date) return null
  const text = (value) => (typeof value === 'string' ? value : '')
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 160) : `${date}:${title}`,
    date,
    time: typeof raw.time === 'string' && HM.test(raw.time) ? raw.time : '',
    ...(isFiniteNumber(raw.airingAt) ? { airingAt: raw.airingAt } : {}),
    title,
    seriesKey: typeof raw.seriesKey === 'string' && raw.seriesKey ? raw.seriesKey : normalizeSeriesMatchKey(title),
    season: isFiniteNumber(raw.season) ? raw.season : null,
    episode: isFiniteNumber(raw.episode) ? raw.episode : null,
    langCode: typeof raw.langCode === 'string' && raw.langCode ? raw.langCode : 'other',
    langLabel: text(raw.langLabel),
    released: Boolean(raw.released),
    url: text(raw.url),
    seriesUrl: text(raw.seriesUrl),
    coverUrl: text(raw.coverUrl),
  }
}

export function cleanFeedsRemoved(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([id, at]) => isFiniteNumber(at) && now - at < REMOVED_KEPT_MS && id.length <= 60)
      .sort((a, b) => b[1] - a[1])
      .slice(0, FEEDS_MAX * 4),
  )
}

/**
 * Quellen zweier Geräte als eine Liste: Die spätere Änderung gilt, Gelöschtes bleibt gelöscht.
 * Bei gleichem Stand gilt die Fassung, die zuletzt geholt wurde – sonst schrieben sich zwei
 * Geräte nur wegen der Uhrzeit des letzten Abrufs ständig gegenseitig um.
 */
export function mergeCalendarFeeds(aFeeds, bFeeds, aRemoved, bRemoved) {
  const removed = { ...aRemoved }
  for (const [id, at] of Object.entries(bRemoved ?? {})) removed[id] = Math.max(removed[id] ?? 0, at)
  const byId = new Map()
  for (const feed of [...(aFeeds ?? []), ...(bFeeds ?? [])]) {
    const had = byId.get(feed.id)
    const later =
      !had ||
      feed.updatedAt > had.updatedAt ||
      (feed.updatedAt === had.updatedAt && (feed.lastFetchedAt ?? 0) > (had.lastFetchedAt ?? 0))
    if (later) byId.set(feed.id, feed)
  }
  const feeds = [...byId.values()]
    .filter((feed) => !(removed[feed.id] !== undefined && removed[feed.id] >= feed.updatedAt))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .slice(0, FEEDS_MAX)
  for (const feed of feeds) delete removed[feed.id]
  return { feeds, removed: cleanFeedsRemoved(removed) }
}

/** Die Serie der Merkliste, zu der ein Termin gehört: gleiche Adresse oder gleicher Titel. */
export function seriesForEntry(entry, merkliste) {
  const byUrl = merkliste.find(
    (item) =>
      item.url && ((entry.seriesUrl && urlsMatchSeries(item.url, entry.seriesUrl)) || (entry.url && urlsMatchSeries(item.url, entry.url))),
  )
  if (byUrl) return byUrl
  const entryKey = entry.seriesKey || normalizeSeriesMatchKey(entry.title)
  if (!entryKey) return null
  const keys = merkliste.map((item) => ({ item, key: normalizeSeriesMatchKey(item.title) })).filter(({ key }) => key)
  return (
    keys.find(({ key }) => key === entryKey)?.item ??
    keys.find(({ key }) => (key.length >= 5 && entryKey.includes(key)) || (entryKey.length >= 5 && key.includes(entryKey)))?.item ??
    null
  )
}

/** Zeigt eine Quelle diesen Termin – nach Sprache und Auswahl der Serien? */
export function matchesFeedFilter(feed, entry, merkliste) {
  if (!feed.enabled) return false
  if (feed.languages.length > 0 && entry.langCode !== 'other' && !feed.languages.includes(entry.langCode)) return false
  if (feed.mode === 'all') return true
  if (feed.mode === 'selected') return feed.selectedSeries.includes(entry.seriesKey || normalizeSeriesMatchKey(entry.title))
  return seriesForEntry(entry, merkliste) !== null
}

/** „S01E12“, „Film 2“ oder „Folge 12“ – leer, wenn die Quelle keine Nummer nennt. */
export function episodeLabel({ season, episode }) {
  if (!episode) return ''
  if (season === 0) return `Film ${episode}`
  return season ? `S${pad(season)}E${pad(episode)}` : `Folge ${episode}`
}

/** Die zweite Zeile eines Termins: Folge und Sprache, sonst der Name der Quelle. */
export function formatFeedEntrySubtitle(feed, entry) {
  const parts = [feed.fields.episode ? episodeLabel(entry) : '', feed.fields.language ? entry.langLabel : ''].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : feed.label
}

/* -- Wochenziel (Sondra 1.3.10) ---------------------------------------------- */

const GOAL_MAX = 500
const whole = (value) => (isFiniteNumber(value) ? Math.min(GOAL_MAX, Math.max(0, Math.round(value))) : 0)

/** Das Wochenziel reist in der Kalenderdatei mit. Sondra AD zeigt es nicht, verliert es aber auch nicht. */
export function cleanGoal(raw) {
  if (!raw || typeof raw !== 'object') return null
  return isFiniteNumber(raw.at) && raw.at > 0 ? { episodes: whole(raw.episodes), chapters: whole(raw.chapters), at: raw.at } : null
}

export function laterGoal(a, b) {
  if (!a || !b) return a ?? b ?? undefined
  if (a.at !== b.at) return a.at > b.at ? a : b
  return a.episodes * 1000 + a.chapters >= b.episodes * 1000 + b.chapters ? a : b
}
