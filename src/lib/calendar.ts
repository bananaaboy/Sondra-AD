/**
 * Der Kalender – übernommen aus Sondra (`src/lib/calendar.ts` in bananaaboy/Sondra), damit beide Apps denselben
 * Kalender zeigen: die Woche auf einen Blick, Serien mit eingetragenem Sendetag, eingebundene Release-Kalender und
 * eigene Termine mit Datum, Uhrzeit, Wiederholung und Erinnerung.
 *
 * Was an welchem Tag steht, regelt `shared/calendarRules.mjs`; danach richtet sich auch der Hintergrunddienst
 * (`engine/calendar.mjs`), der Einträge und Sendetage speichert und erinnert. Hier steht, wie es aussieht.
 */
import {
  addDays,
  isTime,
  itemsOn,
  parseYmd,
  startsAt,
  todayYmd,
  weekdayOf,
  type Airing,
  type AiringSeries,
  type Badge,
  type CalEvent,
  type DayItem as BaseItem,
  type Repeat,
} from '../../shared/calendarRules.mjs'
import type { ReleaseEntry, ReleaseSnapshot } from '../types'

export { addDays, isTime, startsAt, todayYmd }
export type { Airing, AiringSeries, Badge, CalEvent, Repeat }

/** Eine Zeile eines Tages: ein eigener Termin, der Sendetag einer Serie oder ein Termin aus einem Release-Kalender. */
export interface DayItem extends Omit<BaseItem, 'kind'> {
  kind: BaseItem['kind'] | 'release'
  release?: ReleaseEntry
}

export const WEEKDAYS_SHORT = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']
export const WEEKDAYS_LONG = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag']
const MONTHS_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember']
const MONTHS_SHORT = ['Jan.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni', 'Juli', 'Aug.', 'Sept.', 'Okt.', 'Nov.', 'Dez.']

export const REMIND_OPTIONS: { value: number | null; label: string }[] = [
  { value: null, label: 'Keine' },
  { value: 0, label: 'Zur Uhrzeit' },
  { value: 10, label: '10 Minuten vorher' },
  { value: 30, label: '30 Minuten vorher' },
  { value: 60, label: '1 Stunde vorher' },
  { value: 1440, label: '1 Tag vorher' },
]

export const REPEAT_OPTIONS: { value: Repeat; label: string }[] = [
  { value: 'none', label: 'Einmalig' },
  { value: 'daily', label: 'Jeden Tag' },
  { value: 'weekly', label: 'Jede Woche' },
]

/* -- Wochen und Tage ---------------------------------------------------------- */

/** Der Montag der Woche, in der ein Tag liegt. */
export const weekStart = (ymd: string) => addDays(ymd, -weekdayOf(ymd))

export const weekDates = (start: string) => Array.from({ length: 7 }, (_, index) => addDays(start, index))

/** „Mo 24“. */
export const dayHeading = (ymd: string) => `${WEEKDAYS_SHORT[weekdayOf(ymd)]} ${parseYmd(ymd)?.d ?? ''}`

/** „Montag, 24. November 2026“. */
export function dayLong(ymd: string): string {
  const parts = parseYmd(ymd)
  return parts ? `${WEEKDAYS_LONG[weekdayOf(ymd)]}, ${parts.d}. ${MONTHS_LONG[parts.m - 1]} ${parts.y}` : ymd
}

/** „Heute“, „Morgen“ oder „Fr“ – für die nächsten sieben Tage. */
export const dayNear = (ymd: string, today: string) =>
  ymd === today ? 'Heute' : ymd === addDays(today, 1) ? 'Morgen' : WEEKDAYS_SHORT[weekdayOf(ymd)]

/** „24.–30. November 2026“, „30. Nov. – 5. Dez. 2026“, auch über den Jahreswechsel. */
export function weekLabel(start: string): string {
  const a = parseYmd(start)
  const b = parseYmd(addDays(start, 6))
  if (!a || !b) return start
  if (a.y === b.y && a.m === b.m) return `${a.d}.–${b.d}. ${MONTHS_LONG[a.m - 1]} ${a.y}`
  if (a.y === b.y) return `${a.d}. ${MONTHS_SHORT[a.m - 1]} – ${b.d}. ${MONTHS_SHORT[b.m - 1]} ${a.y}`
  return `${a.d}. ${MONTHS_SHORT[a.m - 1]} ${a.y} – ${b.d}. ${MONTHS_SHORT[b.m - 1]} ${b.y}`
}

/* -- Was der Dienst liefert ------------------------------------------------------ */

export interface CalendarSnapshot {
  events: CalEvent[]
  airing: Record<string, Airing>
}

export const EMPTY_CALENDAR: CalendarSnapshot = { events: [], airing: {} }
export const EMPTY_RELEASES: ReleaseSnapshot = { refreshing: false, feeds: [], entries: [] }

/** Die Merkliste, wie der Kalender sie braucht: jede Serie mit ihrem Sendetag. */
export function merkItemsForCalendar(
  items: { id: string; title: string; status?: string }[],
  airing: Record<string, Airing>,
): AiringSeries[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    status: item.status,
    ...(airing[item.id] ? { airing: airing[item.id] } : {}),
  }))
}

/**
 * Alles an einem Tag. Nennt ein Release-Kalender die Folge einer Serie, steht sie dort genauer als ihr Sendetag:
 * Der fällt dann weg, sein Hinweis auf Start, Pause oder Rückkehr bleibt an der ersten Folge.
 */
export function dayItems(ymd: string, events: CalEvent[], series: AiringSeries[], releases: ReleaseEntry[]): DayItem[] {
  const own = itemsOn(ymd, events, series) as DayItem[]
  const today = releases.filter((entry) => entry.date === ymd)
  if (today.length === 0) return own
  const notes = new Map(own.filter((item) => item.kind === 'series' && item.badge).map((item) => [item.id, item]))
  const named = new Set(today.map((entry) => entry.seriesId))
  const rows = today.map((entry): DayItem => {
    const note = entry.seriesId ? notes.get(entry.seriesId) : undefined
    if (note) notes.delete(note.id)
    return {
      key: `release:${entry.id}`,
      kind: 'release',
      id: entry.id,
      title: entry.title,
      date: ymd,
      ...(entry.time ? { time: entry.time } : {}),
      ...(note ? { badge: note.badge, subLabel: note.subLabel } : {}),
      release: entry,
    }
  })
  return [...own.filter((item) => item.kind !== 'series' || !named.has(item.id)), ...rows].sort(
    (a, b) => (a.time ?? '').localeCompare(b.time ?? '') || a.title.localeCompare(b.title, 'de'),
  )
}
