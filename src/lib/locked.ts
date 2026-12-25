/**
 * Gesperrte Serien liegen in Sondra hinter einer PIN. Sondra AD lädt sie weiter, zeigt aber nirgends, wie sie heißen,
 * bis man sie in der Merkliste einblendet – und nur, solange das Fenster zu sehen ist.
 *
 * Das passiert an einer Stelle: Alles, was der Hintergrunddienst schickt, geht hier durch, bevor es in den Zustand der
 * Oberfläche kommt. Kein Bereich muss selbst daran denken.
 */
import { isLocked, LOCKED_NAME, maskLocked, urlsMatchSeries } from '../../shared/merklisteMerge.mjs'
import type { EpisodeRecord, LogRecord, QueueJob, ReleaseSnapshot, SavedLinkItem, SeriesOffer } from '../types'
import type { EpisodeIndex } from './upcoming'

/** Die Teile des Zustands, in denen Namen stehen. */
export interface Concealable {
  merkItems?: SavedLinkItem[]
  queue?: QueueJob[]
  logs?: LogRecord[]
  episodeIndex?: EpisodeIndex
  releases?: ReleaseSnapshot
  seriesOffer?: SeriesOffer | null
}

/** Die gesperrten Serien mit ihren echten Namen – nur hier, damit sie in Texten zu finden sind. */
let locked: SavedLinkItem[] = []

/** Ein Text ohne die Namen gesperrter Serien, etwa der Pfad einer Datei. */
export const concealText = (text: string) => (locked.length > 0 ? maskLocked(text, locked) : text)

/** Steht der Name dieser Serie gerade nicht in der Oberfläche? Dann gibt es an ihr auch nichts zu bearbeiten. */
export const isConcealed = (item: SavedLinkItem) => isLocked(item) && item.title === LOCKED_NAME

const concealItem = (item: SavedLinkItem): SavedLinkItem =>
  isLocked(item) ? { ...item, title: LOCKED_NAME, cover: undefined, notes: undefined } : item

export function conceal<T extends Concealable>(patch: T, shown: boolean): T {
  if (patch.merkItems) locked = shown ? [] : patch.merkItems.filter((item) => isLocked(item) && !isConcealed(item))
  if (shown || locked.length === 0) return patch
  const ids = new Set(locked.map((item) => item.id))
  const next: T = { ...patch }

  if (patch.merkItems) next.merkItems = patch.merkItems.map(concealItem)
  if (patch.queue) {
    next.queue = patch.queue.map((job) => {
      const own = ids.has(job.seriesId ?? '')
      const title = concealText(job.title)
      return {
        ...job,
        // Der Anbieter schreibt den Namen manchmal anders als die Merkliste: dann bleibt nur die Folge.
        title: own && !title.includes(LOCKED_NAME) ? `${LOCKED_NAME} - S${job.season}E${job.episode}` : title,
        seriesTitle: own ? LOCKED_NAME : job.seriesTitle && concealText(job.seriesTitle),
        ...(own ? { url: '', drivePath: null, localPath: null, webdavPath: null } : {}),
        error: job.error && concealText(job.error),
      }
    })
  }
  if (patch.logs) {
    next.logs = patch.logs.map((entry) => ({
      ...entry,
      title: concealText(entry.title),
      message: concealText(entry.message),
      ...(entry.seriesTitle ? { seriesTitle: concealText(entry.seriesTitle) } : {}),
      ...(entry.detail ? { detail: concealText(entry.detail) } : {}),
    }))
  }
  if (patch.episodeIndex) {
    const bare = (records: Record<string, EpisodeRecord>) =>
      Object.fromEntries(
        Object.entries(records ?? {}).map(([key, record]) => [
          key,
          ids.has(record.seriesId)
            ? { ...record, fileName: undefined, drivePath: null, localPath: null, localArchivePath: null, webdavPath: null }
            : record,
        ]),
      )
    next.episodeIndex = { downloaded: bare(patch.episodeIndex.downloaded), archived: bare(patch.episodeIndex.archived) }
  }
  if (patch.releases) {
    next.releases = {
      ...patch.releases,
      entries: patch.releases.entries.map((entry) =>
        ids.has(entry.seriesId ?? '') ? { ...entry, title: LOCKED_NAME, url: '', seriesUrl: '', coverUrl: '' } : entry,
      ),
    }
  }
  const offer = patch.seriesOffer
  if (offer && locked.some(({ id, url }) => id === offer.seriesId || urlsMatchSeries(url, offer.url))) {
    next.seriesOffer = {
      ...offer,
      title: LOCKED_NAME,
      cover: null,
      seasons: offer.seasons.map((season) => ({ ...season, episodes: season.episodes && season.episodes.map((episode) => ({ ...episode, name: '' })) })),
    }
  }
  return next
}
