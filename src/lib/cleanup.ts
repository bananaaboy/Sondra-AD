/** Was das Aufräumen löschen würde oder gelöscht hat, und ob der Platz danach reicht. */
import { formatAmount, formatBytes } from './format'

export interface CleanupPlan {
  neededDriveBytes: number
  neededLocalBytes: number
  /** Nur in der Vorschau. */
  reclaimableBytes?: number
  /** Nur nach dem Löschen. */
  deletedCount?: number
  deletedBytes?: number
  /** So viele ließen sich nicht löschen, etwa weil sie gerade offen sind. */
  failedCount?: number
  /** Was gelöscht würde oder gelöscht ist. */
  candidates: { target: 'drive' | 'local'; reason: string; id: string; name: string; path: string; sizeBytes: number }[]
}

export function cleanupHead({ candidates, reclaimableBytes, deletedCount, deletedBytes }: CleanupPlan): string {
  const files = (count: number, bytes = 0) => `${formatAmount(count, 'Datei', 'Dateien')}, ${formatBytes(bytes)}`
  if (deletedCount !== undefined) return deletedCount > 0 ? `Gelöscht: ${files(deletedCount, deletedBytes)}` : 'Nichts gelöscht'
  return candidates.length > 0 ? `Wird gelöscht: ${files(candidates.length, reclaimableBytes)}` : 'Es wird nichts gelöscht'
}

export function cleanupNote({ candidates, neededDriveBytes, neededLocalBytes, failedCount = 0 }: CleanupPlan): string {
  if (failedCount > 0) return `${formatAmount(failedCount, 'Datei ließ', 'Dateien ließen')} sich nicht löschen. Warum, steht im Protokoll.`
  const freed = (target: 'drive' | 'local') => candidates.filter((c) => c.target === target).reduce((sum, c) => sum + c.sizeBytes, 0)
  const lacking = [
    { where: 'in Google Drive', bytes: neededDriveBytes - freed('drive') },
    { where: 'auf der Festplatte', bytes: neededLocalBytes - freed('local') },
  ].flatMap(({ where, bytes }) => (bytes > 0 ? [`${where} fehlen${candidates.length > 0 ? ' noch' : ''} ${formatBytes(bytes)}`] : []))
  if (lacking.length === 0) return candidates.length > 0 ? 'Damit ist wieder genug Platz.' : 'Es ist genug Platz.'
  const text = `${lacking.join(', ')}. ${candidates.length > 0 ? 'Mehr darf nach diesen Regeln nicht' : 'Nach diesen Regeln darf aber nichts'} gelöscht werden.`
  return text[0].toUpperCase() + text.slice(1)
}
