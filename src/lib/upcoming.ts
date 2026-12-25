/**
 * Was als Nächstes kommt und wie weit es damit ist – für „Als Nächstes“ auf der Übersicht und die Einträge im
 * Kalender. Rein gerechnet aus dem, was schon da ist: Termine, Warteschlange und geladene Folgen.
 */
import { airsOn } from '../../shared/calendarRules.mjs'
import { isEpisodeWatched } from '../../shared/merklisteMerge.mjs'
import type { EpisodeRecord, QueueJob, ReleaseEntry, SavedLinkItem } from '../types'
import { addDays, dayItems, isTime, merkItemsForCalendar, startsAt, todayYmd, type Airing, type DayItem } from './calendar'
import { jobWord } from './jobs'

/** `due`: der Termin ist vorbei, die Folge aber noch nicht hier. */
export type EpisodeState = 'loaded' | 'loading' | 'waiting' | 'failed' | 'seen' | 'due' | 'planned'

export interface EpisodeProgress {
  state: EpisodeState
  job?: QueueJob
}

export interface EpisodeIndex {
  downloaded: Record<string, EpisodeRecord>
  archived: Record<string, EpisodeRecord>
}

const JOB_STATE: Partial<Record<QueueJob['status'], EpisodeState>> = {
  downloading: 'loading',
  uploading: 'loading',
  queued: 'waiting',
  retrying: 'waiting',
  waiting_language: 'waiting',
  failed: 'failed',
}

/** Manche Seiten stellen eine Folge schon vor der genannten Zeit bereit. */
const EARLY = 12 * 60 * 60_000

/** Kommt mit diesem Eintrag eine Folge? Der erste Tag einer Pause oder ein Startdatum allein bringt keine. */
export const bringsEpisode = (entry: DayItem, item: SavedLinkItem, airing: Record<string, Airing>) =>
  Boolean(entry.release) || merkItemsForCalendar([item], airing).some((series) => airsOn(series, entry.date))

/** Schon geschaut – einzeln abgehakt oder vor dem Stand der Merkliste. */
const isSeen = (item: SavedLinkItem, season: number, episode: number) =>
  isEpisodeWatched(item, season, episode) || season < item.season || (season === item.season && episode < (item.episode ?? 1))

/**
 * Wie weit ist die Folge dieses Termins? Nennt der Termin Staffel und Folge, zählt genau diese; sonst das, was seit
 * dem Termin für die Serie geladen wurde.
 */
export function progressOf(item: SavedLinkItem, entry: DayItem, queue: QueueJob[], index: EpisodeIndex, now: number): EpisodeProgress {
  const at = startsAt(entry.date, isTime(entry.time) ? entry.time : undefined).getTime()
  const { season, episode, released } = entry.release ?? { season: null, episode: null, released: false }
  const numbered = season !== null && episode !== null
  const isThis = (found: { seriesId: string | null; season: number; episode: number }, since: number) =>
    found.seriesId === item.id && (numbered ? found.season === season && found.episode === episode : since >= at - EARLY)

  const records = [...Object.values(index.downloaded), ...Object.values(index.archived)]
  if (records.some((record) => isThis(record, record.at ?? 0))) return { state: 'loaded' }
  const job = queue.findLast((found) => JOB_STATE[found.status] && isThis(found, found.createdAt))
  if (job) return { state: JOB_STATE[job.status]!, job }
  if (numbered && isSeen(item, season, episode)) return { state: 'seen' }
  return { state: released || at <= now ? 'due' : 'planned' }
}

/** In Worten; leer, wenn es nichts zu sagen gibt: noch nicht so weit oder längst geschaut. */
export function progressText({ state, job }: EpisodeProgress, now: number): string {
  if (job) return jobWord(job, now)
  if (state === 'loaded') return 'Geladen'
  return state === 'due' ? 'Noch nicht da' : ''
}

export interface Upcoming {
  item: SavedLinkItem
  entry: DayItem
  progress: EpisodeProgress
}

/** Die nächsten Folgen, von heute an eine Woche weit. */
export function upcomingEpisodes({
  items,
  airing,
  releases,
  queue,
  index,
  now,
  limit,
}: {
  /** Nur Serien, die Sondra AD von selbst lädt. */
  items: SavedLinkItem[]
  airing: Record<string, Airing>
  releases: ReleaseEntry[]
  queue: QueueJob[]
  index: EpisodeIndex
  now: number
  limit: number
}): Upcoming[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const series = merkItemsForCalendar(items, airing)
  const today = todayYmd(new Date(now))
  const found: Upcoming[] = []
  for (let day = 0; day < 7; day += 1) {
    for (const entry of dayItems(addDays(today, day), [], series, releases)) {
      const item = byId.get(entry.release ? (entry.release.seriesId ?? '') : entry.id)
      if (!item || !bringsEpisode(entry, item, airing)) continue
      const progress = progressOf(item, entry, queue, index, now)
      if (progress.state === 'seen') continue
      found.push({ item, entry, progress })
      if (found.length >= limit) return found
    }
  }
  return found
}
