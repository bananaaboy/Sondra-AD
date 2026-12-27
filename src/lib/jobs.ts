/** Wie es um einen Auftrag steht, in Worten – in der Warteschlange, auf der Übersicht und im Kalender dieselben. */
import { aniworldSeriesPath } from '../../shared/merklisteMerge.mjs'
import type { AddResult, QueueJob } from '../types'
import { formatAmount, formatBytes, formatEta, formatNames, formatRelativeTime, formatSpeed, groupByText } from './format'

/** Das Zeichen vor der Zeile (`RowMark`). Wartet ein Auftrag nur auf die Hoster, ist nichts schiefgegangen. */
export function jobMark(job: QueueJob): 'done' | 'running' | 'error' | 'pending' {
  if (job.status === 'completed') return 'done'
  if (job.status === 'downloading' || job.status === 'uploading') return 'running'
  return job.status === 'failed' || (job.status === 'retrying' && job.attempts > 0) ? 'error' : 'pending'
}

/** Die Seite führt es nicht: Weder ein neuer Versuch noch ein anderer Hoster hilft. */
const isMissing = (job: QueueJob) => job.reason === 'not-there'

/** Wo eine geladene Datei liegt: in Google Drive, auf der Festplatte oder auf dem WebDAV-Server. */
export const placeOf = ({ drivePath, localPath, webdavPath }: Pick<QueueJob, 'drivePath' | 'localPath' | 'webdavPath'>): string | null =>
  drivePath ? `Sondra/${drivePath}` : localPath || (webdavPath ? `WebDAV/${webdavPath}` : null)

/** Hilft hier ein anderer Hoster? Nur, wenn es zur Folge mehrere gibt und es an ihnen lag, nicht an der Seite. */
export const canSwitchHoster = (job: QueueJob) =>
  (job.status === 'retrying' || job.status === 'failed') && job.triedHosters?.length > 0 && aniworldSeriesPath(job.url) !== null

/**
 * Wie die Warteschlange sie zeigt: was läuft, was als Nächstes drankommt, was wartet, was nicht ging, zuletzt der Verlauf.
 * Die Plätze hängen nur an festen Zeitpunkten, nie am letzten Fortschritt: Sonst tauschten sie bei jeder Meldung.
 */
export function orderJobs(queue: QueueJob[]): QueueJob[] {
  const rank = ({ status }: QueueJob) =>
    ({ downloading: 0, uploading: 0, queued: 1, retrying: 2, waiting_language: 2, failed: 3, completed: 4, cancelled: 4 })[status]
  const ended = (job: QueueJob) => (job.status === 'completed' ? job.completedAt : null) ?? job.updatedAt
  return [...queue].sort((a, b) => {
    const at = rank(a)
    if (at !== rank(b)) return at - rank(b)
    // Wer zuerst angefangen hat, bleibt oben, bis er fertig ist; ein neuer stellt sich darunter.
    if (at === 0) return (a.startedAt ?? 0) - (b.startedAt ?? 0)
    // Eingereihte bleiben, wie sie stehen: In dieser Reihenfolge laden sie auch.
    if (at === 1) return 0
    return at === 2 ? (a.nextRetryAt ?? 0) - (b.nextRetryAt ?? 0) : ended(b) - ended(a)
  })
}

/** Was aus einer eingeworfenen Adresse oder Auswahl wurde, in ein, zwei Sätzen. */
export function addedLine({ count, skipped = 0, already = 0, note, unread = [] }: AddResult): string {
  if (note) return `${note} Der Link wartet solange in der Warteschlange.`
  const there = [
    skipped > 0 && `${formatAmount(skipped, 'ist', 'sind')} schon geladen`,
    already > 0 && `${formatAmount(already, 'steht', 'stehen')} schon in der Warteschlange`,
  ].filter(Boolean)
  const lines = [
    count > 0 && `${formatAmount(count, 'Eintrag', 'Einträge')} eingereiht.`,
    there.length > 0 && `${there.join(', ')}.`,
    ...groupByText(unread.map(({ season, text }) => ({ name: season === 0 ? 'Filme' : `Staffel ${season}`, text }))).map(
      ({ names, text }) => `Nicht eingereiht: ${formatNames(names)}. ${text}`,
    ),
  ].filter(Boolean)
  return lines.join(' ') || 'Steht schon in der Warteschlange.'
}

/** „in 25 Min.“ – oder „gleich“, wenn es schon so weit ist. */
const soon = (at: number | null, now: number) => (at && at > now ? formatRelativeTime(at, now) : 'gleich')

/** Ein, zwei Worte für eine schmale Zeile. */
export function jobWord(job: QueueJob, now: number): string {
  switch (job.status) {
    case 'downloading':
      return job.progress > 0 ? `Lädt ${Math.round(job.progress)} %` : 'Lädt'
    case 'uploading':
      return 'Wird hochgeladen'
    case 'retrying':
      return `Neuer Versuch ${soon(job.nextRetryAt, now)}`
    case 'waiting_language':
      return 'Wartet auf Wunschsprache'
    case 'completed':
      return 'Geladen'
    case 'failed':
      return isMissing(job) ? 'Nicht gefunden' : 'Fehlgeschlagen'
    case 'cancelled':
      return 'Abgebrochen'
    default:
      return 'Eingereiht'
  }
}

/** Die ganze Auskunft, mit Hoster, Tempo und dem nächsten Versuch. */
export function jobLine(job: QueueJob, now: number): string {
  const list = (...parts: unknown[]) => parts.filter(Boolean).join(' · ')
  switch (job.status) {
    case 'downloading':
      return list('Lädt', job.activeHoster, formatSpeed(job.speedBps), job.etaSeconds && `Rest ${formatEta(job.etaSeconds)}`)
    case 'uploading':
      return list('Wird hochgeladen', formatSpeed(job.speedBps))
    case 'retrying':
      // Gab nur gerade kein Hoster das Video heraus, war das kein Fehlversuch.
      return list(job.attempts > 0 && `Fehlversuch ${job.attempts}`, jobWord(job, now))
    case 'waiting_language':
      return list(jobWord(job, now), `prüft ${soon(job.nextRetryAt, now)}`)
    case 'completed':
      return list('Fertig', job.totalBytes > 0 && formatBytes(job.totalBytes), job.activeHoster)
    case 'failed':
      return isMissing(job) ? jobWord(job, now) : `Dauerhaft fehlgeschlagen (${formatAmount(job.attempts, 'Versuch', 'Versuche')})`
    default:
      return jobWord(job, now)
  }
}
