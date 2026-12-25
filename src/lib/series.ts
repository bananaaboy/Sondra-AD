/** Was die Oberfläche an vielen Stellen über eine Serie wissen will: ihr Status, ob sie überwacht wird und ob sie gesperrt ist. */
import { isArchivedInSondra, isLocked } from '../../shared/merklisteMerge.mjs'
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

/** Die Serien, deren Seite bei der letzten Prüfung nicht zu lesen war, und warum. */
export const unreadSeries = (items: SavedLinkItem[], { unread = {} }: MerkMeta) =>
  items.flatMap((item) => (unread[item.id] ? [{ id: item.id, name: item.title, text: unread[item.id].text }] : []))

/** Was eine Prüfung ergab, kurz genug für den Knopf. */
export function checkWord({ checkedSeries, totalQueued, unread }: CheckResult): string {
  if (totalQueued > 0) return formatAmount(totalQueued, 'neue Folge', 'neue Folgen')
  if (unread.length > 0) return checkedSeries > 0 ? `${unread.length} nicht lesbar` : 'Nicht lesbar'
  return checkedSeries > 0 ? 'Alles aktuell' : 'Nichts zu prüfen'
}
