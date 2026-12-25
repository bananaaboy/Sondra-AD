/**
 * Warum es zu einer Adresse gerade kein Video gibt: je Grund ein Satz, und nach welcher Zeit Sondra AD wieder nachsieht.
 * Die Kürzel schreibt `api/extractors.js` in `options.report`; die Sätze sind die von Sondra seit 1.3.12. Vorher stand
 * bei allem „Kein funktionierender Stream“, und jeder Grund zählte als Fehlversuch.
 */
import { isAniworldUrl } from '../api/extractors.js'

/** Nach so vielen Minuten sieht Sondra AD wieder nach, mit jedem Mal die nächste Zahl; die letzte gilt weiter. */
const WAITS = {
  unreachable: [5, 10, 20, 40, 60],
  'site-error': [15, 30, 60, 120, 180],
  'no-hosters': [30, 60, 120, 180, 180, 180, 360, 720],
  'no-episodes': [30, 60, 120, 180, 180, 180, 360, 720],
  'hoster-gone': [60, 240, 720],
  // Ob wieder Platz ist, lässt sich vor dem Laden nachsehen; nur ein WebDAV-Server sagt es erst beim Ablegen.
  'disk-full': [5, 10, 15],
  'drive-full': [5, 15, 30],
  'webdav-full': [30, 60, 120],
}
const USUAL = [30, 60, 120, 240, 360]

/** Gründe, die an der Seite selbst liegen und nicht an der einen Folge: Die nächste Anfrage dort ginge genauso aus. */
export const isSiteTrouble = (reason) => reason === 'unreachable' || reason === 'site-blocked' || reason === 'site-error'

/** Gründe, die am Ziel liegen: Dort ist kein Platz mehr, auch nicht für die nächste Folge. */
export const isNoRoom = (reason) => reason === 'disk-full' || reason === 'drive-full' || reason === 'webdav-full'

/** Scheiterte ein Download am Platz, sagt das Kürzel, welches Ziel voll ist. */
export function noRoomReason(error) {
  if (error?.code === 'quota') return 'drive-full'
  if (error?.code === 'webdav-full') return 'webdav-full'
  return error?.code === 'ENOSPC' || /ENOSPC|no space left on device|Errno 28|WinError 112/i.test(String(error?.message ?? error)) ? 'disk-full' : null
}

/** Der Grund aus dem Zettel eines Lesers. */
export const reasonOf = (report) => report?.reason ?? report?.last ?? 'no-stream'

/** Wie lange (in Millisekunden) etwas wartet, das zum `times`-ten Mal in Folge am selben Grund hängt. */
export function waitFor(reason, times = 1) {
  const steps = WAITS[reason] ?? USUAL
  return steps[Math.min(steps.length, Math.max(1, times)) - 1] * 60_000
}

export function siteOf(address) {
  try {
    return new URL(address).hostname.replace(/^www\./, '')
  } catch {
    return 'Die Seite'
  }
}

/** Eine Folge oder ein Film; sonst geht es um die Seite einer Serie oder Staffel. */
function single(address) {
  if (/\/(?:filme\/film|staffel-0\/episode)-\d+/i.test(address)) return 'diesen Film'
  return /\/episode-\d+/i.test(address) ? 'diese Folge' : null
}

function notThere(address) {
  const site = siteOf(address)
  const one = single(address)
  if (!isAniworldUrl(address)) return `Bei ${site} gibt es unter dieser Adresse nichts mehr — die Datei wurde gelöscht oder verschoben.`
  if (one) return `${site} kennt ${one} unter dieser Nummer nicht. Stimmen Staffel und Nummer noch mit der Seite überein?`
  if (/\/(?:staffel-0|filme)\/?$/i.test(address)) return `${site} führt zu dieser Serie keine Filme.`
  if (/\/staffel-\d+\/?$/i.test(address)) return `${site} kennt diese Staffel nicht. Stimmt die Nummer noch mit der Seite überein?`
  return `${site} kennt diese Serie unter dieser Adresse nicht. Vielleicht heißt sie dort inzwischen anders.`
}

/** Der Grund als Satz, mit der Seite beim Namen. */
export function missText(reason, address) {
  const site = siteOf(address)
  const one = isAniworldUrl(address) ? single(address) : 'dieses Video'
  switch (reason) {
    case 'not-there':
      return notThere(address)
    case 'no-hosters':
      return `Die Seite für ${one ?? 'diese Serie'} ist da, aber ${site} führt dort zurzeit keinen Stream.`
    case 'no-episodes':
      return `${site} führt unter dieser Adresse keine Folgen.`
    case 'site-blocked':
      return `${site} hat die Anfrage abgelehnt (Schutz gegen automatische Abrufe).${one ? ' Das Video selbst kann trotzdem da sein.' : ''}`
    case 'unreachable':
      return `${site} war nicht zu erreichen: keine Antwort, oder der Anschluss sperrt die Adresse.`
    case 'site-error':
      return `${site} antwortet gerade mit einem Fehler.`
    case 'drive-full':
      return 'In Ihrem Google-Speicher ist nicht genug Platz. Sobald dort wieder genug frei ist, lädt Sondra AD von selbst weiter.'
    case 'disk-full':
      return 'Auf der Festplatte ist nicht genug Platz. Sobald dort wieder genug frei ist, lädt Sondra AD von selbst weiter.'
    case 'webdav-full':
      return 'Auf dem WebDAV-Server ist nicht genug Platz. Sondra AD versucht es von selbst wieder.'
    default:
      return `${site} gibt zu dieser Adresse keinen Stream heraus, den Sondra AD lesen kann.`
  }
}

/** Womit ein Eintrag im Protokoll beginnt. */
export const MISS_TITLES = {
  'not-there': 'Nicht gefunden',
  'no-hosters': 'Noch kein Stream',
  'no-episodes': 'Keine Folgen',
  'site-blocked': 'Seite lehnt ab',
  unreachable: 'Seite nicht erreichbar',
  'site-error': 'Seite gestört',
  'hoster-gone': 'Bei den Hostern gelöscht',
  'hoster-blocked': 'Hoster gesperrt',
  'hoster-silent': 'Kein Hoster liefert',
  'drive-full': 'Kein Platz in Google Drive',
  'disk-full': 'Kein Platz auf der Festplatte',
  'webdav-full': 'Kein Platz auf dem WebDAV-Server',
}

const HOSTER_SAYS = [
  ['site-blocked', 'weist automatische Abrufe ab', 'weisen automatische Abrufe ab'],
  ['not-there', 'hat die Datei gelöscht', 'haben die Datei gelöscht'],
  ['unreachable', 'antwortet nicht', 'antworten nicht'],
  ['site-error', 'meldet einen Fehler', 'melden einen Fehler'],
  ['no-stream', 'gibt keinen Stream heraus, den Sondra AD lesen kann', 'geben keinen Stream heraus, den Sondra AD lesen kann'],
]

const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} und ${names.at(-1)}` : (names[0] ?? ''))

/**
 * Die Seite der Folge nennt Hoster, aber keiner gibt das Video heraus – und zwar jeder aus seinem eigenen Grund.
 * `hosterReasons`: `{ VOE: 'site-blocked', Filemoon: 'not-there' }`.
 */
export function hosterMiss(hosterReasons, address) {
  const entries = Object.entries(hosterReasons ?? {})
  const one = single(address) ?? 'dieses Video'
  const parts = HOSTER_SAYS.map(([reason, says, say]) => {
    const names = entries.filter(([, why]) => why === reason).map(([name]) => name)
    return names.length > 0 ? `${listed(names)} ${names.length > 1 ? say : says}` : ''
  }).filter(Boolean)
  const reasons = new Set(entries.map(([, why]) => why))
  return {
    reason: reasons.has('site-blocked') ? 'hoster-blocked' : reasons.size === 1 && reasons.has('not-there') ? 'hoster-gone' : 'hoster-silent',
    text: `Kein Hoster liefert ${one} gerade${parts.length > 0 ? `: ${parts.join('; ')}` : ''}.`,
  }
}
