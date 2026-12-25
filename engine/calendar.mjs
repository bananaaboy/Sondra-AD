/**
 * Der Kalender wie in Sondra: Serien nur mit selbst eingetragenem Sendetag (nie geschätzt)
 * und nur, solange sie verfolgt werden, dazu eigene Termine mit Wiederholung, Notiz und
 * Erinnerung. Seit Sondra 1.3.11 kennt eine Serie ihren Zeitraum: ab wann sie läuft, bis
 * wann, und wann es nach einer Pause weitergeht. Welcher Eintrag auf welchen Tag fällt,
 * steht in `shared/calendarRules.mjs`.
 *
 * Mit Google Drive ist es derselbe Kalender: Eigene Termine und eingebundene
 * Release-Kalender gleicht `sharedFiles.mjs` über `Sondra/Kalender/Sondra-Kalender.json`
 * ab, Sendetage stehen auf den Serien der Merkliste. Ohne Drive liegt alles nur in
 * `kalender.json` im Datenordner.
 *
 * Unterschied zu Sondra: Erinnert wird vom Hintergrunddienst – also auch bei
 * geschlossenem Fenster und auf einem Server.
 */

import fs from 'node:fs'
import path from 'node:path'
import { addDays, isTime, itemsOn, parseYmd, startsAt, todayYmd } from '../shared/calendarRules.mjs'
import { LOCKED_NAME, isLocked, normalizeAiring } from '../shared/merklisteMerge.mjs'
import {
  FEEDS_MAX,
  cleanFeedsRemoved,
  cleanGoal,
  laterGoal,
  mergeCalendarFeeds,
  normalizeCalendarFeed,
} from '../shared/releaseFeeds.mjs'

export const REMIND_GRACE_MS = 30 * 60_000

/** Fällige, noch nicht gemeldete Erinnerungen – wie `dueReminders` in Sondra. */
export function dueReminders(now, events, series, told) {
  const today = todayYmd(now)
  const due = []
  for (const ymd of [addDays(today, -1), today, addDays(today, 1)]) {
    for (const item of itemsOn(ymd, events, series)) {
      if (item.remind === undefined || !isTime(item.time)) continue
      const key = `${item.key}@${ymd}`
      if (told[key] !== undefined) continue
      const at = startsAt(ymd, item.time)
      const from = at.getTime() - item.remind * 60_000
      if (now.getTime() < from || now.getTime() > at.getTime() + REMIND_GRACE_MS) continue
      due.push({
        key,
        title: item.kind === 'series' ? `Heute: ${item.title}` : item.title,
        body:
          item.remind === 0 || now.getTime() >= at.getTime()
            ? `Jetzt, ${item.time} Uhr`
            : `Um ${item.time} Uhr${item.remind >= 60 ? '' : `, in ${Math.max(1, Math.round((at.getTime() - now.getTime()) / 60_000))} Min.`}`,
        at: at.getTime(),
      })
    }
  }
  return due.sort((a, b) => a.at - b.at)
}

export const EVENTS_MAX = 500

export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw
  const title = typeof entry.title === 'string' ? entry.title.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 120) : ''
  if (!title || typeof entry.date !== 'string' || !parseYmd(entry.date)) return null
  const time = isTime(entry.time) ? entry.time : undefined
  const endTime = time && isTime(entry.endTime) && entry.endTime > time ? entry.endTime : undefined
  const repeat = entry.repeat === 'daily' || entry.repeat === 'weekly' ? entry.repeat : 'none'
  const note = typeof entry.note === 'string' ? entry.note.replace(/[\x00-\x08\x0b-\x1f]/g, ' ').trim().slice(0, 500) : ''
  return {
    id:
      typeof entry.id === 'string' && entry.id
        ? entry.id.slice(0, 60)
        : `kal-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title,
    date: entry.date,
    ...(time ? { time } : {}),
    ...(endTime ? { endTime } : {}),
    repeat,
    ...(note ? { note } : {}),
    ...(time &&
    typeof entry.remind === 'number' &&
    Number.isInteger(entry.remind) &&
    entry.remind >= 0 &&
    entry.remind <= 7 * 1440
      ? { remind: entry.remind }
      : {}),
    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
  }
}

const DAY_MS = 24 * 60 * 60_000
/** So lange wird ein gelöschter Termin gemerkt, damit ihn kein anderes Gerät zurückbringt. */
const REMOVED_KEPT_MS = 400 * DAY_MS

function cleanRemoved(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([id, at]) => typeof at === 'number' && Number.isFinite(at) && now - at < REMOVED_KEPT_MS && id.length <= 60)
      .sort((a, b) => b[1] - a[1])
      .slice(0, EVENTS_MAX * 2),
  )
}

const FILE_KEYS = ['v', 'kind', 'events', 'removed', 'goal', 'feeds', 'feedsRemoved']

/** Was eine neuere Sondra-App zusätzlich in die Datei legt, bleibt unverändert darin stehen. */
const otherKeys = (raw) =>
  Object.fromEntries(
    Object.entries(raw)
      .filter(([key, value]) => !FILE_KEYS.includes(key) && value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )

/** Wochenziel und Quellen stehen nur in der Datei, wenn es sie gibt – wie in Sondra. */
const calendarFile = (events, removed, { goal, feeds = [], feedsRemoved = {}, other = {} } = {}) => ({
  v: 1,
  kind: 'sondra-kalender',
  events,
  removed,
  ...(goal ? { goal } : {}),
  ...(feeds.length > 0 ? { feeds } : {}),
  ...(Object.keys(feedsRemoved).length > 0 ? { feedsRemoved } : {}),
  ...other,
})

const readFeeds = (raw) => (Array.isArray(raw) ? raw.map(normalizeCalendarFeed).filter(Boolean) : [])

/** Kalenderdatei eines anderen Geräts, geprüft; null, wenn es keine ist. */
export function readCalendarFile(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.v !== 1 || raw.kind !== 'sondra-kalender' || !Array.isArray(raw.events)) return null
  return calendarFile(raw.events.map(normalizeEvent).filter(Boolean).slice(0, EVENTS_MAX), cleanRemoved(raw.removed), {
    goal: cleanGoal(raw.goal),
    feeds: readFeeds(raw.feeds),
    feedsRemoved: cleanFeedsRemoved(raw.feedsRemoved),
    other: otherKeys(raw),
  })
}

/** Zwei Kalender als einer – Zeichen für Zeichen dieselbe Regel wie `mergeCalendars` in Sondra. */
export function mergeCalendars(a, b) {
  const removed = { ...a.removed }
  for (const [id, at] of Object.entries(b.removed)) removed[id] = Math.max(removed[id] ?? 0, at)
  const byId = new Map()
  for (const entry of [...a.events, ...b.events]) {
    const had = byId.get(entry.id)
    if (!had || entry.updatedAt > had.updatedAt || (entry.updatedAt === had.updatedAt && JSON.stringify(entry) > JSON.stringify(had))) {
      byId.set(entry.id, entry)
    }
  }
  const events = [...byId.values()]
    .filter((entry) => !(removed[entry.id] !== undefined && removed[entry.id] >= entry.updatedAt))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .slice(0, EVENTS_MAX)
  for (const entry of events) delete removed[entry.id]
  const sources = mergeCalendarFeeds(a.feeds, b.feeds, a.feedsRemoved, b.feedsRemoved)
  return calendarFile(events, cleanRemoved(removed), {
    goal: laterGoal(a.goal, b.goal),
    feeds: sources.feeds,
    feedsRemoved: sources.removed,
    other: otherKeys({ ...a, ...b }),
  })
}

export function createCalendarStore({ dataDir, store }) {
  const file = path.join(dataDir, 'kalender.json')
  // `airing` hält nur noch Sendetage aus Versionen vor 1.1.0, bis sie auf den Serien stehen.
  let state = { events: [], removed: {}, goal: null, feeds: [], feedsRemoved: {}, other: {}, airing: {}, told: {}, migrated: false }

  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    state = {
      events: Array.isArray(parsed?.events)
        ? parsed.events.map(normalizeEvent).filter(Boolean).slice(0, EVENTS_MAX)
        : [],
      removed: cleanRemoved(parsed?.removed),
      goal: cleanGoal(parsed?.goal),
      feeds: readFeeds(parsed?.feeds).slice(0, FEEDS_MAX),
      feedsRemoved: cleanFeedsRemoved(parsed?.feedsRemoved),
      other: parsed?.other && typeof parsed.other === 'object' ? parsed.other : {},
      airing: Object.fromEntries(
        Object.entries(parsed?.airing && typeof parsed.airing === 'object' ? parsed.airing : {})
          .map(([id, a]) => [id, normalizeAiring(a)])
          .filter(([, a]) => a),
      ),
      told: parsed?.told && typeof parsed.told === 'object' ? parsed.told : {},
      migrated: Boolean(parsed?.migrated),
    }
  } catch {}

  const save = () => {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
      fs.renameSync(tmp, file)
    } catch {}
  }
  /** `own`: hier geändert (nicht aus Drive übernommen) – das geht anschließend nach Drive. */
  const changed = (own = true) => {
    save()
    store.events.emit('change', { type: 'calendar', own })
  }

  // Einmalig: der fest eingestellte „Ausstrahlungstag“ des alten Wochenplans
  // (JavaScript-Zählung, 0 = Sonntag) wird zum Sendetag des Kalenders (0 = Montag).
  // Geschätzte Tage werden bewusst nicht übernommen – Sondra schätzt nie.
  if (!state.migrated) {
    const overrides = store.getConfig().seriesOverrides || {}
    for (const [id, ov] of Object.entries(overrides)) {
      const old = ov?.airDay
      if (typeof old === 'number' && Number.isInteger(old) && old >= 0 && old <= 6 && !state.airing[id]) {
        state.airing[id] = { weekday: (old + 6) % 7 }
      }
    }
    state.migrated = true
    save()
  }

  /** `masked`: gesperrte Serien ohne ihren Namen – für Erinnerungen, die auch andere sehen können. */
  function seriesList({ masked = false } = {}) {
    return store.getMerkItems().map((item) => ({
      id: item.id,
      title: masked && isLocked(item) ? LOCKED_NAME : item.title,
      status: item.status ?? 'watching',
      ...(item.airing ?? state.airing[item.id] ? { airing: item.airing ?? state.airing[item.id] } : {}),
    }))
  }

  function snapshot() {
    return {
      events: state.events.map((e) => ({ ...e })),
      airing: Object.fromEntries(seriesList().filter((s) => s.airing).map((s) => [s.id, s.airing])),
    }
  }

  const feeds = () => state.feeds.map((feed) => ({ ...feed }))

  /** Eine Quelle hinzufügen oder ändern. Ohne gültige Adresse oder über der Höchstzahl: null. */
  function saveFeed(raw) {
    const had = state.feeds.find((feed) => feed.id === raw?.id)
    const id = had?.id ?? `feed-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const feed = normalizeCalendarFeed({ ...had, ...raw, id, updatedAt: Date.now() })
    if (!feed) return null
    const others = state.feeds.filter((existing) => existing.id !== feed.id)
    if (others.length >= FEEDS_MAX) return null
    state.feeds = [...others, feed]
    changed()
    return feed
  }

  function deleteFeed(id) {
    if (!state.feeds.some((feed) => feed.id === id)) return false
    state.feeds = state.feeds.filter((feed) => feed.id !== id)
    state.feedsRemoved = cleanFeedsRemoved({ ...state.feedsRemoved, [id]: Date.now() })
    changed()
    return true
  }

  /**
   * Sendetage aus älteren Versionen auf die Serien übertragen. Hat eine Serie in Sondra
   * bereits einen Sendetag, gilt der. Mit Drive erst nach dem ersten Abgleich aufrufen.
   */
  function moveAiringToSeries() {
    if (Object.keys(state.airing).length === 0) return false
    let moved = false
    const items = store.getMerkItems()
    const next = items.map((item) => {
      const airing = state.airing[item.id]
      if (!airing || item.airing) return item
      moved = true
      return { ...item, airing, updatedAt: item.updatedAt + 1 }
    })
    state.airing = Object.fromEntries(Object.entries(state.airing).filter(([id]) => !items.some((item) => item.id === id)))
    save()
    if (moved) store.saveMerkliste(next)
    return moved
  }

  function saveEvent(raw) {
    const entry = normalizeEvent({ ...raw, updatedAt: Date.now() })
    if (!entry) return null
    const others = state.events.filter((existing) => existing.id !== entry.id)
    if (others.length >= EVENTS_MAX) return null
    state.events = [...others, entry]
    changed()
    return entry
  }

  function deleteEvent(id) {
    const before = state.events.length
    state.events = state.events.filter((entry) => entry.id !== id)
    if (state.events.length === before) return
    state.removed = cleanRemoved({ ...state.removed, [id]: Date.now() })
    changed()
  }

  function setAiring(seriesId, raw) {
    const id = String(seriesId || '')
    if (!id) return null
    const airing = raw ? normalizeAiring(raw) : undefined
    if (raw && !airing) return null
    const items = store.getMerkItems()
    if (!items.some((item) => item.id === id)) return null
    delete state.airing[id]
    save()
    store.saveMerkliste(
      items.map((item) => {
        if (item.id !== id) return item
        const { airing: _before, ...rest } = item
        return { ...rest, ...(airing ? { airing } : {}), updatedAt: Date.now() }
      }),
    )
    return airing ?? null
  }

  /** Eine Runde: meldet fällige Erinnerungen einmal je Termin-Vorkommen. */
  function takeDueReminders(now = new Date()) {
    const nowMs = now.getTime()
    state.told = Object.fromEntries(Object.entries(state.told).filter(([, at]) => typeof at === 'number' && nowMs - at < 7 * DAY_MS))
    const due = dueReminders(now, state.events, seriesList({ masked: true }), state.told)
    if (due.length === 0) return []
    for (const entry of due) state.told[entry.key] = nowMs
    save()
    return due
  }

  const local = () => mergeCalendars(calendarFile(state.events, state.removed, state), calendarFile([], {}))
  const sharedDoc = {
    path: ['Kalender'],
    file: 'Sondra-Kalender.json',
    local,
    check: readCalendarFile,
    merge: mergeCalendars,
    apply: (merged) => {
      state.events = merged.events
      state.removed = merged.removed
      state.goal = merged.goal ?? null
      state.feeds = merged.feeds ?? []
      state.feedsRemoved = merged.feedsRemoved ?? {}
      state.other = otherKeys(merged)
      changed(false)
    },
    empty: (value) =>
      value.events.length === 0 && Object.keys(value.removed).length === 0 && !value.goal && !value.feeds && !value.feedsRemoved,
  }

  return {
    snapshot,
    seriesList,
    saveEvent,
    deleteEvent,
    setAiring,
    feeds,
    saveFeed,
    deleteFeed,
    moveAiringToSeries,
    takeDueReminders,
    sharedDoc,
  }
}
