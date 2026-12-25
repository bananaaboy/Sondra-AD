/** Was die Oberfläche an vielen Stellen über eine Serie wissen will: ihr Status, ob sie überwacht wird, was gesehen ist und was geladen. */
import { isArchivedInSondra, isEpisodeWatched, isLocked } from '../../shared/merklisteMerge.mjs'
import type { AdConfig, CheckResult, MerkMeta, SavedLinkItem, SavedLinkStatus } from '../types'
import { formatAmount } from './format'

export { isArchivedInSondra as isArchived, isLocked }

/** Dieselben acht Status wie in Sondra, in derselben Reihenfolge. */
export const STATUSES: { id: SavedLinkStatus; label: string; hint: string }[] = [
  { id: 'watching', label: 'Am Schauen', hint: 'Sie schauen diese Serie gerade' },
  { id: 'ongoing', label: 'Laufend', hint: 'Neue Folgen erscheinen gerade' },
  { id: 'hiatus', label: 'Hiatus', hint: 'Die Serie macht gerade Pause' },
  { id: 'upcoming', label: 'Angekündigt', hint: 'Startet demnächst' },
  { id: 'later', label: 'Später', hint: 'Vorgemerkt' },
  { id: 'paused', label: 'Pausiert', hint: 'Sie machen selbst gerade Pause' },
  { id: 'done', label: 'Fertig', hint: 'Zu Ende geschaut' },
  { id: 'dropped', label: 'Abgebrochen', hint: 'Sondra AD lädt nichts mehr davon' },
]

export const statusOf = (item: Pick<SavedLinkItem, 'status'>): SavedLinkStatus => item.status ?? 'watching'

export const statusLabel = (status: SavedLinkStatus) => STATUSES.find((entry) => entry.id === status)?.label ?? 'Am Schauen'

/** Lädt Sondra AD neue Folgen dieser Serie von selbst? Dieselbe Regel wie `shouldWatchSeries` im Hintergrunddienst. */
export function isMonitored(item: SavedLinkItem, config: AdConfig): boolean {
  if (isArchivedInSondra(item)) return false
  const own = config.seriesOverrides?.[item.id]?.enabled
  if (typeof own === 'boolean') return own
  const status = statusOf(item)
  return Boolean(item.url) && status !== 'dropped' && config.watchStatuses.includes(status)
}

/** Schon geschaut – einzeln abgehakt oder vor dem Stand der Merkliste. Filme (Staffel 0) stehen vor keiner Staffel. */
export const isSeen = (item: SavedLinkItem, season: number, episode: number) =>
  isEpisodeWatched(item, season, episode) || (season > 0 && season < item.season) || (season === item.season && episode < (item.episode ?? 1))

/** Eine Staffel, von der noch etwas ungesehen ist. */
export interface OpenSeason {
  /** 0 sind die Filme. */
  number: number
  /** So viele Folgen sind noch nicht gesehen; `null`, solange niemand weiß, wie lang die Staffel ist. */
  open: number | null
  /** So viele davon sind geladen … */
  here: number
  /** … und so viele laden gerade. */
  loading: number
}

/**
 * Das Ungesehene einer Serie und wie viel davon schon da ist, Staffel für Staffel, die Filme zuletzt. Leer, wenn alles
 * gesehen ist; `null`, wenn es nichts zu zählen gibt: Die Serie ist fertig, abgebrochen, archiviert oder noch nie geprüft.
 */
export function openSeasons(item: SavedLinkItem, loaded: { season: number; episode: number }[], running: { season: number; episode: number }[]): OpenSeason[] | null {
  if (!item.seasons?.length || ['done', 'dropped'].includes(statusOf(item)) || isArchivedInSondra(item)) return null
  const unseen = (list: typeof loaded, season: number) =>
    new Set(list.filter((one) => one.season === season && !isSeen(item, season, one.episode)).map(({ episode }) => episode))
  return [...item.seasons]
    .sort((a, b) => (a.number || Infinity) - (b.number || Infinity))
    .flatMap(({ number, episodes }) => {
      if (isSeen(item, number, Infinity)) return []
      const here = unseen(loaded, number)
      const coming = [...unseen(running, number)].filter((episode) => !here.has(episode))
      // Was da ist oder gerade lädt, gibt es – auch wenn die Staffel länger ist, als die Merkliste weiß.
      const last = Math.max(episodes ?? 0, ...here, ...coming)
      const open = episodes === null ? null : Array.from({ length: last }, (_, at) => at + 1).filter((episode) => !isSeen(item, number, episode)).length
      return open === 0 ? [] : [{ number, open, here: here.size, loading: coming.length }]
    })
}

/** „6 von 9 ungesehenen geladen · 1 lädt gerade“. Gezählt werden Folgen, Filme nur, wenn sonst nichts mehr offen ist. */
export function openLine(parts: OpenSeason[]): string {
  const episodes = parts.filter(({ number }) => number > 0)
  const counted = episodes.length > 0 ? episodes : parts
  const here = counted.reduce((sum, part) => sum + part.here, 0)
  const open = counted.some((part) => part.open === null) ? null : counted.reduce((sum, part) => sum + (part.open ?? 0), 0)
  const loading = parts.reduce((sum, part) => sum + part.loading, 0)
  let line = `${here} von ${open} ungesehenen geladen`
  if (episodes.length === 0) line = `Alle Folgen gesehen${open === null ? '' : ` · ${here} von ${formatAmount(open, 'Film', 'Filmen')} geladen`}`
  else if (open === null) line = here > 0 ? `${here} ungesehene geladen` : 'Noch nichts geladen'
  else if (here === open) line = 'Alle ungesehenen Folgen geladen'
  else if (open === 1) line = 'Eine ungesehene Folge fehlt noch'
  return loading > 0 ? `${line} · ${loading}\u00a0${loading === 1 ? 'lädt' : 'laden'} gerade` : line
}

/** Die Serien, deren Seite bei der letzten Prüfung nicht zu lesen war, und warum. */
export const unreadSeries = (items: SavedLinkItem[], { unread = {} }: MerkMeta) =>
  items.flatMap((item) => (unread[item.id] ? [{ id: item.id, name: item.title, text: unread[item.id].text }] : []))

/** Was eine Prüfung ergab, kurz genug für den Knopf. */
export function checkWord({ checkedSeries, totalQueued, unread }: CheckResult): string {
  if (totalQueued > 0) return formatAmount(totalQueued, 'neue Folge', 'neue Folgen')
  if (unread.length > 0) return checkedSeries > 0 ? `${unread.length} nicht lesbar` : 'Nicht lesbar'
  return checkedSeries > 0 ? 'Alles aktuell' : 'Nichts zu prüfen'
}
