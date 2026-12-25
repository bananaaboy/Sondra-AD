export type Repeat = 'none' | 'daily' | 'weekly'

/** Sendeplatz einer Serie, dazu ihr Zeitraum und wann es nach einer Pause weitergeht. */
export interface Airing {
  /** 0 = Montag … 6 = Sonntag; fehlt, wenn nur ein Zeitraum bekannt ist. */
  weekday?: number
  time?: string
  /** Erinnerung in Minuten vorher (0 = zur Uhrzeit); braucht eine Uhrzeit. */
  remind?: number
  /** Ab wann die Serie läuft (`YYYY-MM-DD`). */
  from?: string
  /** Letzter Tag vor der Pause. */
  until?: string
  /** An diesem Tag geht es weiter. */
  returnDate?: string
  returnNote?: string
}

/** Ein eigener Termin. */
export interface CalEvent {
  id: string
  title: string
  /** Der erste (oder einzige) Tag, `YYYY-MM-DD`. */
  date: string
  time?: string
  endTime?: string
  repeat: Repeat
  note?: string
  /** Erinnerung in Minuten vorher (0 = zur Uhrzeit); braucht eine Uhrzeit. */
  remind?: number
  updatedAt: number
}

/** Was der Kalender von einer Serie braucht. */
export interface AiringSeries {
  id: string
  title: string
  status?: string
  airing?: Airing
}

/** Besonderer Tag einer Serie: Start, letzte Folge vor der Pause, Rückkehr. */
export type Badge = 'start' | 'hiatus' | 'return'

/** Eine Zeile eines Tages: ein eigener Termin oder eine Serie. */
export interface DayItem {
  /** Am Tag eindeutig: `event:<id>` oder `series:<id>`. */
  key: string
  kind: 'event' | 'series'
  id: string
  title: string
  date: string
  time?: string
  endTime?: string
  note?: string
  remind?: number
  repeat?: Repeat
  badge?: Badge
  subLabel?: string
}

export const ACTIVE_AIRING_STATUSES: string[]

export function formatYmd(year: number, month: number, day: number): string
/** Ein Datum als `{ y, m, d }`; null, wenn es den Tag nicht gibt. */
export function parseYmd(text: unknown): { y: number; m: number; d: number } | null
/** `n` Kalendertage weiter – nicht `n` mal 24 Stunden. */
export function addDays(ymd: string, n: number): string
export function weekdayOf(ymd: string): number
/** Heute auf der Uhr dieses Geräts. */
export function todayYmd(now?: Date): string
export function isTime(text: unknown): text is string
export function startsAt(ymd: string, time: string | undefined): Date
export function occursOn(event: Pick<CalEvent, 'date' | 'repeat'>, ymd: string): boolean
export function airsOn(series: AiringSeries, ymd: string): boolean
export function seriesMilestoneOn(series: AiringSeries, ymd: string): { badge: Badge; subLabel: string } | null
export function restsOn(series: Pick<AiringSeries, 'status' | 'airing'>, ymd: string): boolean
/** Alles, was an einem Tag steht: erst ohne Uhrzeit, dann nach der Uhr. */
export function itemsOn(ymd: string, events: CalEvent[], series: AiringSeries[]): DayItem[]
