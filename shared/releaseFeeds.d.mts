import type { SavedLinkItem } from './merklisteMerge.mjs'

export type FeedMode = 'merkliste' | 'selected' | 'all'

export interface FeedFields {
  time: boolean
  episode: boolean
  language: boolean
  link: boolean
}

/** Eine eingebundene Quelle, wie sie in der gemeinsamen Kalenderdatei steht. */
export interface CalendarFeed {
  id: string
  url: string
  provider: string
  label: string
  /** Welche Serien sie zeigt: die der Merkliste, einzeln gewählte oder alle. */
  mode: FeedMode
  selectedSeries: string[]
  /** Leer: alle Sprachen. */
  languages: string[]
  fields: FeedFields
  enabled: boolean
  updatedAt: number
  lastFetchedAt?: number
}

/** Ein Termin aus einer Quelle. */
export interface FeedEntry {
  id: string
  date: string
  time: string
  /** Der genaue Moment in Sekunden, wenn die Quelle ihn nennt. */
  airingAt?: number
  title: string
  seriesKey: string
  season: number | null
  episode: number | null
  langCode: string
  langLabel: string
  released: boolean
  url: string
  seriesUrl: string
  coverUrl: string
}

export const FEEDS_MAX: number
export const ENTRIES_PER_FEED_MAX: number
export const FEED_PRESETS: { label: string; provider: string; url: string }[]

export function normalizeSeriesMatchKey(title: string): string
export function entryLocalDateTime(entry: Pick<FeedEntry, 'date' | 'time' | 'airingAt'>): { date: string; time: string }
export function normalizeCalendarFeed(raw: unknown): CalendarFeed | null
export function normalizeFeedEntry(raw: unknown): FeedEntry | null
export function cleanFeedsRemoved(raw: unknown, now?: number): Record<string, number>
export function mergeCalendarFeeds(
  aFeeds: CalendarFeed[] | undefined,
  bFeeds: CalendarFeed[] | undefined,
  aRemoved: Record<string, number> | undefined,
  bRemoved: Record<string, number> | undefined,
): { feeds: CalendarFeed[]; removed: Record<string, number> }
export function seriesForEntry(
  entry: Pick<FeedEntry, 'title' | 'seriesKey' | 'url' | 'seriesUrl'>,
  merkliste: SavedLinkItem[],
): SavedLinkItem | null
export function matchesFeedFilter(feed: CalendarFeed, entry: FeedEntry, merkliste: SavedLinkItem[]): boolean
export function episodeLabel(entry: Pick<FeedEntry, 'season' | 'episode'>): string
export function formatFeedEntrySubtitle(feed: CalendarFeed, entry: FeedEntry): string

export interface WeekGoal {
  episodes: number
  chapters: number
  at: number
}
export function cleanGoal(raw: unknown): WeekGoal | null
export function laterGoal(a: WeekGoal | null | undefined, b: WeekGoal | null | undefined): WeekGoal | undefined
