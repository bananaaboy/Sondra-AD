/** Wie es um einen Auftrag steht, in Worten – in der Warteschlange, auf der Übersicht und im Kalender dieselben. */
import type { QueueJob } from '../types'
import { formatBytes, formatEta, formatRelativeTime, formatSpeed } from './format'

/** Das Zeichen vor der Zeile (`RowMark`). Wartet ein Auftrag nur auf die Hoster, ist nichts schiefgegangen. */
export function jobMark(job: QueueJob): 'done' | 'running' | 'error' | 'pending' {
  if (job.status === 'completed') return 'done'
  if (job.status === 'downloading' || job.status === 'uploading') return 'running'
  return job.status === 'failed' || (job.status === 'retrying' && job.attempts > 0) ? 'error' : 'pending'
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
      return 'Fehlgeschlagen'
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
      return `Dauerhaft fehlgeschlagen (${job.attempts} Versuche)`
    default:
      return jobWord(job, now)
  }
}
