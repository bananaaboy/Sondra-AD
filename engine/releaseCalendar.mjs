/**
 * Eingebundene Release-Kalender: holt die Termine der Quellen und sagt der Automatik, wann
 * welche Folge zu erwarten ist.
 *
 * Welche Quellen es gibt, teilt sich Sondra AD mit Sondra (gemeinsame Kalenderdatei, siehe
 * `calendar.mjs`). Die Termine holt jedes Gerät selbst; sie liegen samt der Zeit des letzten
 * Abrufs nur hier in `release-kalender.json`, damit die gemeinsame Datei dafür nicht ständig neu
 * geschrieben wird.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fetchReleaseCalendar, summarizeCalendarSeries } from '../api/extractors.js'
import { addDays, airsOn, isTime, startsAt, todayYmd } from '../shared/calendarRules.mjs'
import {
  ENTRIES_PER_FEED_MAX,
  entryLocalDateTime,
  formatFeedEntrySubtitle,
  matchesFeedFilter,
  normalizeFeedEntry,
  seriesForEntry,
} from '../shared/releaseFeeds.mjs'
import { resolveBindIpv4 } from './mediaTools.mjs'

const MINUTE = 60_000
const REFRESH_EVERY = 3 * 60 * MINUTE
/** Antwortet eine Quelle nicht, wartet der nächste Versuch jedes Mal länger. */
const RETRY_AFTER = [15 * MINUTE, 60 * MINUTE, REFRESH_EVERY]

/** So lange nach der Uhrzeit einer Folge wird nachgesehen, ob sie schon da ist. */
const CHECKS_AFTER = [1, 6, 15, 30, 60, 120].map((minutes) => minutes * MINUTE)

/** Der jüngste Zeitpunkt, zu dem nach einer erwarteten Folge zu sehen war; null, wenn gerade keiner ansteht. */
export function reachedCheck(at, now) {
  if (now >= at + 3 * 60 * MINUTE) return null
  const wait = CHECKS_AFTER.findLast((after) => at + after <= now)
  return wait === undefined ? null : at + wait
}

export function createReleaseCalendar({ dataDir, store, calendarStore, fetchCalendar = fetchReleaseCalendar }) {
  const file = path.join(dataDir, 'release-kalender.json')
  let cache = {}
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const [id, had] of Object.entries(saved ?? {})) {
      if (Array.isArray(had?.entries)) cache[id] = { ...had, entries: had.entries.map(normalizeFeedEntry).filter(Boolean) }
    }
  } catch {}

  /** Eben für die Auswahl geholte Kalender: Beim Hinzufügen müssen sie nicht noch einmal geladen werden. */
  const previews = new Map()
  let running = null

  function save() {
    const known = new Set(calendarStore.feeds().map((feed) => feed.id))
    cache = Object.fromEntries(Object.entries(cache).filter(([id]) => known.has(id)))
    try {
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(cache))
      fs.renameSync(tmp, file)
    } catch {}
  }
  const announce = () => store.events.emit('change', { type: 'releases' })

  async function load(url) {
    const localAddress = resolveBindIpv4(store.getConfig().bindAddress)
    const found = await fetchCalendar(url, { localAddress }).catch((err) => {
      throw err?.code || err?.cause?.code ? new Error('Die Seite ist gerade nicht erreichbar.') : err
    })
    const entries = (found.entries ?? []).map(normalizeFeedEntry).filter(Boolean).slice(0, ENTRIES_PER_FEED_MAX)
    return { provider: found.provider, label: found.providerLabel, url: found.sourceUrl || url, series: found.series ?? [], entries }
  }

  /** Sieht nach, was eine Adresse liefert – für die Auswahl vor dem Hinzufügen. */
  async function preview(rawUrl) {
    const text = String(rawUrl ?? '').trim()
    if (!text) throw new Error('Bitte die Adresse eines Release-Kalenders eingeben.')
    const url = /^https?:\/\//i.test(text) ? text : `https://${text}`
    if (!URL.canParse(url)) throw new Error('Das ist keine gültige Adresse.')
    // Schon eingebunden: Was zuletzt geholt wurde, reicht zum Anpassen.
    const own = calendarStore.feeds().find((feed) => feed.url === url)
    const kept = own && cache[own.id]?.entries.length ? cache[own.id].entries : null
    const found = kept
      ? { provider: own.provider, label: own.label, url, series: summarizeCalendarSeries(kept), entries: kept }
      : await load(url)
    if (found.entries.length === 0) throw new Error('Unter dieser Adresse stehen keine Termine.')
    if (!kept) previews.set(found.url, found.entries)
    const merkliste = store.getMerkItems()
    return {
      provider: found.provider,
      label: found.label,
      url: found.url,
      count: found.entries.length,
      series: found.series.map((series) => ({
        ...series,
        onMerkliste: seriesForEntry({ title: series.title, seriesKey: series.key, seriesUrl: series.seriesUrl, url: '' }, merkliste) !== null,
      })),
    }
  }

  const due = (feed, now) => {
    const had = cache[feed.id]
    if (!had || had.url !== feed.url) return true
    if (had.failedAt) return now - had.failedAt >= RETRY_AFTER[Math.min(had.tries, RETRY_AFTER.length) - 1]
    return now - had.fetchedAt >= REFRESH_EVERY
  }

  /** Holt neue Termine. Eine Quelle, die nicht antwortet, behält die alten und nennt den Grund. */
  function refresh({ all = true, now = Date.now() } = {}) {
    if (running) return running
    const feeds = calendarStore.feeds().filter((feed) => feed.enabled && (all || due(feed, now)))
    if (feeds.length === 0) return Promise.resolve()
    running = (async () => {
      announce()
      await Promise.all(
        feeds.map(async (feed) => {
          const had = cache[feed.id]?.url === feed.url ? cache[feed.id] : null
          try {
            const { entries } = await load(feed.url)
            cache[feed.id] = { url: feed.url, fetchedAt: Date.now(), entries }
          } catch (err) {
            cache[feed.id] = {
              url: feed.url,
              fetchedAt: had?.fetchedAt ?? 0,
              entries: had?.entries ?? [],
              failedAt: Date.now(),
              tries: (had?.tries ?? 0) + 1,
              error: String(err?.message ?? err),
            }
          }
        }),
      )
      save()
    })().finally(() => {
      running = null
      announce()
    })
    return running
  }

  function saveFeed(raw) {
    const feed = calendarStore.saveFeed(raw)
    if (!feed) return null
    const entries = previews.get(feed.url)
    if (entries) {
      cache[feed.id] = { url: feed.url, fetchedAt: Date.now(), entries }
      previews.clear()
      save()
    }
    announce()
    void refresh({ all: false })
    return feed
  }

  function deleteFeed(id) {
    if (!calendarStore.deleteFeed(id)) return false
    save()
    announce()
    return true
  }

  /** Die Termine, die Kalender und Automatik zeigen: nach Auswahl der Serien und Sprachen gefiltert. */
  function entries() {
    const merkliste = store.getMerkItems()
    return calendarStore.feeds().flatMap((feed) =>
      (cache[feed.id]?.entries ?? [])
        .filter((entry) => matchesFeedFilter(feed, entry, merkliste))
        .map((entry) => {
          const series = seriesForEntry(entry, merkliste)
          return { feed, entry, series, ...entryLocalDateTime(entry) }
        }),
    )
  }

  /** Kommt dieselbe Folge zur selben Zeit in mehreren Sprachen, ist das im Kalender ein Eintrag. */
  function shownEntries() {
    const shown = new Map()
    for (const found of entries()) {
      const { feed, entry, date, time } = found
      const key = entry.episode ? [feed.id, date, time, entry.seriesKey, entry.season, entry.episode].join('|') : `${feed.id}|${entry.id}`
      const had = shown.get(key)
      if (!had) shown.set(key, { ...found, languages: entry.langLabel ? [entry.langLabel] : [], released: entry.released })
      else {
        if (entry.langLabel && !had.languages.includes(entry.langLabel)) had.languages.push(entry.langLabel)
        had.released ||= entry.released
      }
    }
    return [...shown.values()]
  }

  function snapshot() {
    return {
      refreshing: Boolean(running),
      feeds: calendarStore.feeds().map((feed) => ({
        ...feed,
        fetchedAt: cache[feed.id]?.fetchedAt ?? 0,
        error: cache[feed.id]?.error ?? null,
      })),
      entries: shownEntries().map(({ feed, entry, series, date, time, languages, released }) => ({
        id: `${feed.id}:${entry.id}`,
        feedId: feed.id,
        seriesId: series?.id ?? null,
        title: series?.title ?? entry.title,
        sub: formatFeedEntrySubtitle(feed, { ...entry, langLabel: languages.join(', ') }),
        date,
        time: feed.fields.time ? time : '',
        season: entry.season,
        episode: entry.episode,
        released,
        url: entry.url,
        seriesUrl: entry.seriesUrl,
        coverUrl: entry.coverUrl,
      })),
    }
  }

  /** Folgen der Merkliste, deren Uhrzeit gestern oder heute war: aus den Quellen und den Sendetagen. */
  function expected(now = Date.now()) {
    const today = todayYmd(new Date(now))
    const days = [addDays(today, -1), today]
    const fromFeeds = entries()
      .filter(({ series, date, time }) => series && days.includes(date) && isTime(time))
      .map(({ entry, series, date, time }) => ({
        seriesId: series.id,
        at: startsAt(date, time).getTime(),
        season: entry.season,
        episode: entry.episode,
        langCode: entry.langCode,
      }))
    const fromAiring = calendarStore
      .seriesList()
      .filter((series) => isTime(series.airing?.time))
      .flatMap((series) =>
        days
          .filter((ymd) => airsOn(series, ymd))
          .map((ymd) => ({ seriesId: series.id, at: startsAt(ymd, series.airing.time).getTime(), season: null, episode: null })),
      )
    return [...fromFeeds, ...fromAiring]
  }

  return { preview, refresh, saveFeed, deleteFeed, snapshot, expected }
}
