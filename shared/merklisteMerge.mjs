import { coerceToSqliteBytes, deserializeSondraSqlite, serializeSondraSqlite } from './sqlite.mjs'

/** Alle Status der Merkliste. „Laufend“, „Hiatus“ und „Angekündigt“ gibt es in Sondra seit 1.3.11. */
export const STATUSES = ['watching', 'ongoing', 'hiatus', 'upcoming', 'later', 'paused', 'done', 'dropped']
export const LOCAL_PICTURE = 'sondra:lokal'
export const HINT_KEYS = { series: 'sondraSerie', season: 'sondraStaffel', episode: 'sondraFolge' }

export const seasonFolderName = (season) => (Number(season) === 0 ? 'Filme' : `Staffel ${season}`)

/**
 * Name des Serienordners in Google Drive – exakt wie die Sondra-App ihn bildet
 * (`src/lib/folder.ts`: nur Schrägstriche werden ersetzt). Doppelpunkte, Fragezeichen
 * usw. bleiben erhalten, sonst entsteht neben „Re:Zero“ ein zweiter Ordner „Re-Zero“.
 */
export const seriesFolderName = (title) =>
  String(title ?? '')
    .replace(/[/\\]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim() || 'Ohne Namen'

/** Ordnername für lokale Festplatten/WebDAV: zusätzlich ohne Zeichen, die Windows verbietet. */
export const localSeriesFolderName = (title) =>
  seriesFolderName(title)
    .replace(/[<>:"|?*\x00-\x1f]/g, '-')
    .replace(/[. ]+$/, '')
    .trim() || 'Ohne Namen'

/**
 * Vergleichsschlüssel für Serienordner: ignoriert Groß-/Kleinschreibung, Akzente,
 * Umlaut-Schreibweisen und alle Satz-/Sonderzeichen. So landen „Frieren: Beyond
 * Journey's End“, „Frieren - Beyond Journeys End“ und „frieren beyond journeys end“
 * im selben Ordner.
 */
export function folderMatchKey(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/&/g, 'und')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\band\b/g, 'und')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** Liest die Staffelnummer aus einem Ordnernamen („Staffel 2“, „Season 02“, „S2“, „Filme“, „Specials“). */
export function seasonNumberFromFolderName(name) {
  const s = String(name ?? '').trim()
  if (/^(?:filme?|movies?|specials?|extras?)$/i.test(s)) return 0
  const m = s.match(/^(?:staffel|season|s)\s*[-_.]?\s*0*(\d{1,3})$/i)
  return m ? Number(m[1]) : null
}

export const seasonPath = (title, season) => ['Serien', seriesFolderName(title), seasonFolderName(season)]

export const archiveSeasonPath = (title, season) => ['Archiv', seriesFolderName(title), seasonFolderName(season)]

export function hintProperties(hint) {
  return {
    [HINT_KEYS.series]: String(hint.series),
    [HINT_KEYS.season]: String(hint.season),
    [HINT_KEYS.episode]: String(hint.episode),
  }
}

export function hintOf(properties) {
  if (!properties || typeof properties !== 'object') return null
  const series = properties[HINT_KEYS.series]
  const season = Number(properties[HINT_KEYS.season])
  const episode = Number(properties[HINT_KEYS.episode])
  if (!series || !Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) return null
  return { series: String(series), season, episode }
}

const ANIWORLD_HOSTS = /^(?:(?:[a-z0-9-]+\.)*(?:aniworld\.(?:to|la)|s\.to|serienstream\.(?:to|sx))|186\.2\.175\.5)$/i

const isTestHost = (hostname) =>
  /^(?:127\.0\.0\.1|localhost)$/.test(hostname) && typeof process !== 'undefined' && process.env?.SONDRA_TEST_ALLOW_LOCAL === '1'

/**
 * Serienadresse von AniWorld/SerienStream. Beide Seiten haben umgebaut: neue Adressen
 * heißen `/anime/<name>` bzw. `/serie/<name>`, die alten `/anime/stream/<name>`. Beide
 * Formen gelten weiter – ohne `/stream/` aber nur auf den bekannten Domains, weil andere
 * Seiten ebenfalls `/anime/…`-Pfade haben.
 */
export function aniworldSeriesPath(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim())
    const m = u.pathname.match(/^\/(anime|serie)(\/stream)?\/(?!stream(?:\/|$))([^/?#]+)/i)
    if (!m) return null
    if (!m[2] && !ANIWORLD_HOSTS.test(u.hostname) && !isTestHost(u.hostname)) return null
    return { origin: u.origin, base: `/${m[1].toLowerCase()}${m[2] ? '/stream' : ''}/${m[3]}`, slug: m[3], legacy: Boolean(m[2]) }
  } catch {
    return null
  }
}

export function parseLinkEpisodeInfo(rawUrl) {
  const s = String(rawUrl ?? '').trim()
  if (!s) return { season: 1, episode: 1 }
  const filmMatch = s.match(/\/filme\/film-(\d+)/i)
  if (filmMatch) return { season: 0, episode: Number(filmMatch[1]) || 1 }
  const seasonMatch = s.match(/\/staffel-(\d+)/i)
  const epMatch = s.match(/\/episode-(\d+)/i)
  // „staffel-0“ sind auf den neuen Seiten die Filme.
  return {
    season: seasonMatch ? Number(seasonMatch[1]) : /\/filme\/?$/i.test(s) ? 0 : 1,
    episode: epMatch ? Number(epMatch[1]) || 1 : 1,
  }
}

export function deriveLinkTitle(rawUrl) {
  try {
    const series = aniworldSeriesPath(rawUrl)
    if (series) {
      return decodeURIComponent(series.slug)
        .replace(/-/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
    }
    const u = new URL(rawUrl)
    const last = u.pathname.split('/').filter(Boolean).pop()
    if (last) return decodeURIComponent(last).replace(/[-_]+/g, ' ')
    return u.hostname
  } catch {
    return 'Serie'
  }
}

export function buildAniworldEpisodeUrl(rawUrl, season, episode) {
  const series = aniworldSeriesPath(rawUrl)
  if (!series) return null
  const { origin, base, legacy } = series
  if (Number(season) === 0) return legacy ? `${origin}${base}/filme/film-${episode}` : `${origin}${base}/staffel-0/episode-${episode}`
  return `${origin}${base}/staffel-${season}/episode-${episode}`
}

/** Andere Adressen derselben Seiten: alte Spiegel, die auf die heutige Domain führen. */
const PORTAL_HOST_ALIASES = {
  's.to': 'serienstream.to',
  'www.s.to': 'serienstream.to',
  'serienstream.sx': 'serienstream.to',
  'www.serienstream.sx': 'serienstream.to',
  'www.serienstream.to': 'serienstream.to',
  '186.2.175.5': 'serienstream.to',
  'aniworld.la': 'aniworld.to',
  'www.aniworld.la': 'aniworld.to',
  'www.aniworld.to': 'aniworld.to',
}

/**
 * Vergleichsschlüssel einer Serienadresse, wie Sondra ihn bildet: alte und neue Domain,
 * mit und ohne `/stream/`, Serie, Staffel und Folge ergeben alle denselben.
 */
export function canonicalSeriesKey(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    const host = PORTAL_HOST_ALIASES[u.hostname.toLowerCase()] ?? u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname.replace(/\/+$/, '')
    const portal = path.match(/^\/(anime|serie)(?:\/stream)?\/(?!stream(?:\/|$))([^/]+)/i)
    return portal ? `${host}/${portal[1].toLowerCase()}/${portal[2].toLowerCase()}` : `${host}${path.toLowerCase()}`
  } catch {
    return trimmed
      .toLowerCase()
      .replace(/^https?:\/\/(www\.)?/, '')
      .replace(/\/+$/, '')
  }
}

/** Gehören zwei Adressen zur selben Serie – auch über alte Domains und `/stream/` hinweg? */
export function urlsMatchSeries(a, b) {
  if (!a || !b) return false
  const key = canonicalSeriesKey(a)
  return Boolean(key) && key === canonicalSeriesKey(b)
}

/**
 * Eine veraltete Adresse der Merkliste (`s.to`, `/anime/stream/…`, umbenannte Serie) auf die
 * heutige umschreiben. Zeigt sie auf eine Staffel oder Folge, bleibt dieser Teil erhalten.
 * Was schon stimmt, bleibt unverändert – ein `/stream/` kommt nie dazu.
 */
export function upgradeStoredSeriesUrl(storedUrl, liveCanonicalUrl) {
  const stored = String(storedUrl ?? '')
  const live = aniworldSeriesPath(liveCanonicalUrl)
  const own = aniworldSeriesPath(stored)
  if (!live || !own) return stored
  if (own.origin === live.origin && own.slug === live.slug && (!own.legacy || live.legacy)) return stored
  const suffix = new URL(stored).pathname.match(/(\/(?:staffel-\d+(?:\/episode-\d+)?|filme(?:\/film-\d+)?))\/?$/i)?.[1] ?? ''
  const today = live.legacy
    ? suffix
    : suffix.replace(/^\/filme\/film-(\d+)$/i, '/staffel-0/episode-$1').replace(/^\/filme$/i, '/staffel-0')
  return `${live.origin}${live.base}${today}`
}

const YMD = /^\d{4}-\d{2}-\d{2}$/
const AIRING_KEYS = ['weekday', 'time', 'remind', 'from', 'until', 'returnDate', 'returnNote']

/**
 * Sendetag einer Serie, wie Sondra ihn auf dem Merklisten-Eintrag ablegt (0 = Montag … 6 = Sonntag).
 * Seit Sondra 1.3.11 gehört der Zeitraum dazu: ab wann, bis wann, und wann es nach der Pause
 * weitergeht. Der Tag darf dabei fehlen. Angaben einer noch neueren Sondra-App bleiben stehen.
 */
export function normalizeAiring(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const { weekday, time, remind } = raw
  const day = (value) => (typeof value === 'string' && YMD.test(value.trim()) ? value.trim() : undefined)
  const hasWeekday = Number.isInteger(weekday) && weekday >= 0 && weekday <= 6
  const from = day(raw.from)
  const until = day(raw.until)
  const returnDate = day(raw.returnDate)
  if (!hasWeekday && !from && !until && !returnDate) return undefined
  const clock = typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : undefined
  const note = typeof raw.returnNote === 'string' && raw.returnNote.trim() ? raw.returnNote.trim().slice(0, 80) : undefined
  return {
    ...(hasWeekday ? { weekday } : {}),
    ...(clock ? { time: clock } : {}),
    ...(clock && Number.isInteger(remind) && remind >= 0 && remind <= 7 * 1440 ? { remind } : {}),
    ...(from ? { from } : {}),
    ...(until ? { until } : {}),
    ...(returnDate ? { returnDate } : {}),
    ...(note && (from || until || returnDate) ? { returnNote: note } : {}),
    ...Object.fromEntries(Object.entries(raw).filter(([key, value]) => !AIRING_KEYS.includes(key) && value !== undefined)),
  }
}

/** Archiv-Markierung von Hand („in“ = archiviert, „out“ = bewusst herausgeholt). */
export function normalizeArchiveMark(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const { state, at } = raw
  return (state === 'in' || state === 'out') && typeof at === 'number' && Number.isFinite(at) ? { state, at } : undefined
}

export const isArchivedInSondra = (item) => item?.archive?.state === 'in'

/** In Sondra einzeln gesperrt („Diese Serie sperren“). Sondra AD reicht die Angabe unverändert durch. */
export const isLocked = (item) => item?.locked === true || item?.extra?.locked === true

export const LOCKED_NAME = 'Gesperrte Serie'

/**
 * Ersetzt die Namen gesperrter Serien in einem Text – für Meldungen und Listen, die auch andere sehen können.
 * Ordner und Dateien schreiben manche Namen etwas anders; auch diese Schreibweisen zählen.
 */
export function maskLocked(text, items) {
  const names = (items ?? [])
    .filter(isLocked)
    .map((item) => String(item.title ?? '').trim())
    .filter((name) => name.length > 1)
    .flatMap((name) => [name, seriesFolderName(name), localSeriesFolderName(name)])
  let out = String(text ?? '')
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) out = out.split(name).join(LOCKED_NAME)
  return out
}

const uniqueSorted = (numbers) =>
  Array.from(new Set((Array.isArray(numbers) ? numbers : []).filter((n) => Number.isInteger(n) && n >= 1))).sort(
    (a, b) => a - b,
  )

export function normalizeMerkItem(raw) {
  const info = parseLinkEpisodeInfo(raw?.url || '')
  const season = typeof raw?.season === 'number' && Number.isFinite(raw.season) ? Math.max(0, Math.floor(raw.season)) : info.season
  const episode =
    raw?.episode === null
      ? null
      : typeof raw?.episode === 'number' && Number.isFinite(raw.episode)
        ? Math.max(1, Math.floor(raw.episode))
        : info.episode
  const seasons = Array.isArray(raw?.seasons)
    ? raw.seasons
        .filter((s) => Boolean(s) && typeof s.number === 'number')
        .map((s) => {
          const epCount = typeof s.episodes === 'number' && s.episodes > 0 ? Math.floor(s.episodes) : null
          const watched = uniqueSorted(s.watched).filter((n) => epCount === null || n <= epCount)
          return {
            number: Math.max(0, Math.floor(s.number)),
            episodes: epCount,
            watched,
            ...(s.title ? { title: String(s.title) } : {}),
            ...(s.cover ? { cover: String(s.cover) } : {}),
            ...(s.coverFrame ? { coverFrame: s.coverFrame } : {}),
            ...(Array.isArray(s.parts) ? { parts: s.parts } : {}),
          }
        })
    : undefined

  const airing = normalizeAiring(raw?.airing)
  const archive = normalizeArchiveMark(raw?.archive)
  const known = STATUSES.includes(raw?.status)
  // Ein Status, den erst eine neuere Sondra-App kennt: hier wie „Am Schauen“, in der Datei bleibt er stehen.
  const unknownStatus = known ? raw?.unknownStatus : raw?.status

  return {
    id: raw?.id || `merk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    url: String(raw?.url ?? ''),
    title: String(raw?.title || (raw?.url ? deriveLinkTitle(raw.url) : 'Ohne Namen')),
    language: raw?.language || 'auto',
    season,
    episode,
    mode: raw?.mode === 'audio' ? 'audio' : 'video',
    audioFormat: raw?.audioFormat || 'mp3',
    videoPref: raw?.videoPref || 'untouched',
    audioPref: raw?.audioPref || 'high',
    autoTranscribe: Boolean(raw?.autoTranscribe),
    updatedAt: typeof raw?.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    status: known ? raw.status : 'watching',
    ...(typeof unknownStatus === 'string' && unknownStatus && !STATUSES.includes(unknownStatus) ? { unknownStatus: unknownStatus.slice(0, 40) } : {}),
    ...(typeof raw?.lastOpenedAt === 'number' ? { lastOpenedAt: raw.lastOpenedAt } : {}),
    ...(seasons ? { seasons } : {}),
    ...(raw?.cover ? { cover: raw.cover } : {}),
    ...(raw?.coverFrame ? { coverFrame: raw.coverFrame } : {}),
    ...(raw?.tileFormat === 'manga' ? { tileFormat: 'manga' } : {}),
    ...(raw?.notes ? { notes: String(raw.notes) } : {}),
    ...(typeof raw?.rating === 'number' ? { rating: raw.rating } : {}),
    ...(typeof raw?.episodeDuration === 'number' ? { episodeDuration: raw.episodeDuration } : {}),
    ...(typeof raw?.filmDuration === 'number' ? { filmDuration: raw.filmDuration } : {}),
    ...(raw?.durations && typeof raw.durations === 'object' ? { durations: raw.durations } : {}),
    ...(Array.isArray(raw?.tags) ? { tags: raw.tags } : {}),
    ...(Array.isArray(raw?.history) ? { history: raw.history } : {}),
    ...(raw?.onlineAvailable && typeof raw.onlineAvailable === 'object' ? { onlineAvailable: raw.onlineAvailable } : {}),
    ...(typeof raw?.opening === 'number' ? { opening: raw.opening } : {}),
    ...(Array.isArray(raw?.intros) ? { intros: raw.intros } : {}),
    ...(raw?.goal && typeof raw.goal === 'object' ? { goal: raw.goal } : {}),
    ...(airing ? { airing } : {}),
    ...(archive ? { archive } : {}),
    ...(raw?.extra && typeof raw.extra === 'object' ? { extra: raw.extra } : {}),
  }
}

export function travelling(item) {
  const away = (holder) =>
    holder?.cover?.startsWith?.('data:') ? { ...holder, cover: LOCAL_PICTURE, coverFrame: undefined } : holder
  const { unknownStatus, ...known } = item
  return {
    ...away(known),
    ...(unknownStatus ? { status: unknownStatus } : {}),
    ...(item.seasons
      ? {
          seasons: item.seasons.map((s) => ({
            ...away(s),
            ...(s.parts ? { parts: s.parts.map((part) => away(part)) } : {}),
          })),
        }
      : {}),
  }
}

/**
 * Eigene Bilder, die auf einem anderen Gerät liegen, kommen nur als Marke an. Liegt das Bild auch
 * hier, wird es wieder eingesetzt; sonst bleibt die Marke stehen. Fehlte sie nach einer Änderung
 * durch Sondra AD, würde das andere Gerät sein eigenes Titelbild verlieren.
 */
function withLocalPictures(item, local) {
  const back = (holder, mine) =>
    holder?.cover === LOCAL_PICTURE && mine?.cover?.startsWith?.('data:')
      ? { ...holder, cover: mine.cover, coverFrame: mine.coverFrame }
      : holder
  const localSeasons = local?.seasons ?? []
  return {
    ...back(item, local),
    ...(item.seasons
      ? {
          seasons: item.seasons.map((s) => {
            const mine = localSeasons.find((entry) => entry.number === s.number)
            return {
              ...back(s, mine),
              ...(s.parts ? { parts: s.parts.map((part, i) => back(part, mine?.parts?.[i])) } : {}),
            }
          }),
        }
      : {}),
  }
}

const EXTRA_FIELDS = ['airing', 'archive', 'extra']
/** Status, die Sondra AD bis 1.1.0 nicht kannte und beim Lesen zu „Am Schauen“ gemacht hat. */
const NEWER_STATUSES = ['ongoing', 'hiatus', 'upcoming']
/**
 * Sondra AD ändert Zeitstempel nur um eine Winzigkeit (+1 je Prüfung). Liegen zwei Fassungen so nah
 * beieinander, hat dazwischen niemand etwas von Hand geändert.
 */
const SAME_MOMENT = 1000

/** Füllt Sendetag, Archiv-Markierung & Co. aus der anderen Seite auf, wo sie hier fehlen. */
function withMissingExtras(item, other) {
  if (!EXTRA_FIELDS.some((field) => item[field] === undefined && other[field] !== undefined)) return item
  const next = { ...item }
  for (const field of EXTRA_FIELDS) if (next[field] === undefined && other[field] !== undefined) next[field] = other[field]
  return next
}

/** Fehlt dem Sendetag nur, was ältere Versionen beim Lesen verworfen haben? */
function lostAiring(mine, theirs) {
  if (!mine || !theirs) return false
  const plain = ({ weekday, time, remind }) => JSON.stringify([weekday ?? null, time ?? null, remind ?? null])
  const more = (airing) => Object.keys(airing).some((key) => !['weekday', 'time', 'remind'].includes(key))
  return more(theirs) && !more(mine) && plain(mine) === plain(theirs)
}

/** Setzt die Marke „eigenes Bild auf einem anderen Gerät“ wieder ein, wo sie hier fehlt. */
function withPictureMarks(item, other) {
  const own = (cover) => cover === LOCAL_PICTURE || Boolean(cover?.startsWith?.('data:'))
  const mark = (holder, theirs) => (holder && !holder.cover && own(theirs?.cover) ? { ...holder, cover: LOCAL_PICTURE } : holder)
  const marked = mark(item, other)
  if (!Array.isArray(item.seasons) || !Array.isArray(other.seasons)) return marked
  let changed = false
  const seasons = item.seasons.map((season) => {
    const theirs = other.seasons.find((entry) => entry.number === season.number)
    let next = mark(season, theirs)
    if (Array.isArray(season.parts) && Array.isArray(theirs?.parts)) {
      const parts = season.parts.map((part, i) => mark(part, theirs.parts[i]))
      if (parts.some((part, i) => part !== season.parts[i])) next = { ...next, parts }
    }
    if (next !== season) changed = true
    return next
  })
  return changed ? { ...marked, seasons } : marked
}

/**
 * Holt aus der anderen Fassung zurück, was ältere Sondra-AD-Versionen beim Lesen verworfen haben:
 * neue Status, Pausen und Zeiträume, Archiv-Markierung und die Marke für eigene Bilder.
 */
function withLostDetails(item, other) {
  let next = withPictureMarks(withMissingExtras(item, other), other)
  if (item.status === 'watching' && !item.unknownStatus) {
    if (other.unknownStatus) next = { ...next, unknownStatus: other.unknownStatus }
    else if (NEWER_STATUSES.includes(other.status)) next = { ...next, status: other.status }
  }
  if (lostAiring(item.airing, other.airing)) next = { ...next, airing: other.airing }
  return next
}

const nameOf = (item) => String(item.title ?? '').trim().toLowerCase()

/**
 * Pro Serie gewinnt die zuletzt geänderte Fassung. Liegen beide praktisch im selben Moment, wird
 * ergänzt, was nur eine Seite hat: Ältere Sondra-AD-Versionen haben Angaben beim Speichern
 * verworfen, ohne dass jemand etwas geändert hätte. `fillOlder` ergänzt fehlende Angaben beim
 * ersten Abgleich nach dem Update auch dann, wenn hier bereits etwas geändert wurde.
 */
export function mergeMerkliste(current, incoming, { fillOlder = false } = {}) {
  const next = [...current]
  let added = 0
  let updated = 0
  let same = 0
  let kept = 0
  for (const entry of incoming) {
    const index = next.findIndex((item) => item.id === entry.id || nameOf(item) === nameOf(entry))
    if (index === -1) {
      next.push(entry)
      added += 1
      continue
    }
    const mine = next[index]
    const near = Math.abs(entry.updatedAt - mine.updatedAt) < SAME_MOMENT
    if (entry.updatedAt > mine.updatedAt) {
      next[index] = { ...(near ? withLostDetails(entry, mine) : entry), id: mine.id }
      updated += 1
    } else if (entry.updatedAt === mine.updatedAt) {
      const own = withLostDetails(mine, entry)
      const online = entry.onlineAvailable
      // Prüfungen ändern den Zeitstempel nicht: die jüngere gilt, sonst schreiben sich zwei Geräte ewig gegenseitig um.
      next[index] =
        (online?.checkedAt ?? 0) > (own.onlineAvailable?.checkedAt ?? 0) ? { ...own, onlineAvailable: online } : own
      same += 1
    } else {
      if (near) next[index] = withLostDetails(mine, entry)
      else if (fillOlder) next[index] = withMissingExtras(mine, entry)
      kept += 1
    }
  }
  return { items: next, added, updated, same, kept }
}

export function mergeShared(current, currentRemoved, remote, options = {}) {
  const removed = { ...currentRemoved }
  for (const [id, at] of Object.entries(remote.removed ?? {})) {
    if (typeof at === 'number' && !(removed[id] >= at)) removed[id] = at
  }
  const gone = (item) => removed[item.id] !== undefined && removed[item.id] >= item.updatedAt
  const arriving = (remote.items ?? []).filter((item) => !gone(item))
  const merged = mergeMerkliste(current, arriving, options)
  // Die Reihenfolge gehört Sondra: Was hier neu ist, steht wie dort zuoberst, der Rest wie in der Datei.
  const place = new Map(arriving.flatMap((item, index) => [[nameOf(item), index], [item.id, index]]))
  const items = merged.items
    .filter((item) => !gone(item))
    .map((item) => withLocalPictures(item, current.find((entry) => entry.id === item.id)))
    .map((item, index) => ({ item, index, at: place.get(item.id) ?? place.get(nameOf(item)) ?? -1 }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map(({ item }) => item)
  for (const item of items) if (removed[item.id] !== undefined) delete removed[item.id]
  return { items, removed, added: merged.added, updated: merged.updated }
}

/** Pro Schlüssel gewinnt der neuere Eintrag. */
export function mergeAppState(local = {}, remote = {}) {
  const next = { ...remote }
  for (const [key, entry] of Object.entries(local)) {
    if (!next[key] || (entry?.updatedAt ?? 0) > (next[key]?.updatedAt ?? 0)) next[key] = entry
  }
  return next
}

/**
 * Entscheidet, ob die Datei neu geschrieben werden muss. Was sich zwischen zwei einigen Geräten
 * unterscheidet, zählt nicht: die Reihenfolge der Einträge und Felder und die Marke für Bilder,
 * die auf dem anderen Gerät liegen. Sonst schreiben sich Geräte in jeder Runde gegenseitig um.
 */
export function sharedKey(list, removed) {
  const plain = (value) => {
    if (Array.isArray(value)) return value.map(plain)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined && value[key] !== LOCAL_PICTURE)
        .sort()
        .map((key) => [key, plain(value[key])]),
    )
  }
  const id = (item) => String(item?.id ?? '')
  const items = list.map(travelling).sort((a, b) => (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0))
  return JSON.stringify({ items: items.map(plain), removed: plain(removed ?? {}) })
}

export function sharedSqliteBytes(list, removed, appState = {}, otherTables = []) {
  return serializeSondraSqlite({
    items: list.map(travelling),
    removed,
    appState,
    otherTables,
  })
}

export function readSharedMerkliste(input) {
  const sqliteBytes = coerceToSqliteBytes(input)
  if (sqliteBytes) {
    try {
      const snap = deserializeSondraSqlite(sqliteBytes)
      const items = (snap.items ?? []).map((item) => normalizeMerkItem(item))
      const removed = snap.removed ?? {}
      return { items, removed, appState: snap.appState ?? {}, otherTables: snap.otherTables ?? [], key: sharedKey(items, removed) }
    } catch {
      return null
    }
  }
  const text = typeof input === 'string' ? input : new TextDecoder().decode(input)
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return null
    const removed = {}
    if (parsed.removed && typeof parsed.removed === 'object') {
      for (const [id, at] of Object.entries(parsed.removed)) if (typeof at === 'number') removed[id] = at
    }
    const items = parsed.items.filter((item) => Boolean(item) && typeof item === 'object').map((item) => normalizeMerkItem(item))
    return { items, removed, appState: {}, otherTables: [], key: sharedKey(items, removed) }
  } catch {
    return null
  }
}

/** Eine Staffel, die jetzt bis Folge `to` reicht. Ist sie in Teile geteilt, wächst der letzte. */
function extendSeason(season, to) {
  if (season.episodes !== null && season.episodes >= to) return season
  if (!Array.isArray(season.parts) || season.parts.length < 2) return { ...season, episodes: to }
  const last = season.parts.length - 1
  const before = season.parts.slice(0, last).reduce((sum, part) => sum + (part.episodes ?? 0), 0)
  const parts = season.parts.map((part, i) =>
    i === last ? { ...part, episodes: Math.max(1, to - before) } : { ...part, episodes: part.episodes ?? 1 },
  )
  return { ...season, parts, episodes: parts.reduce((sum, part) => sum + part.episodes, 0) }
}

/**
 * Nimmt auf, was es online gibt: fehlende Staffeln an ihrer Stelle (Filme zuletzt), mehr Folgen in
 * den vorhandenen. Weniger wird es nie, Titel, Bilder und Teile bleiben. Eine Serie, die bisher nur
 * eine Folge als Stand kennt, behält ihn: Alles davor gilt wie in Sondra als gesehen.
 */
export function mergeOnlineSeasons(item, online) {
  const seasons = item?.seasons?.length
    ? [...item.seasons]
    : item?.episode > 1
      ? [{ number: item.season, episodes: null, watched: Array.from({ length: item.episode - 1 }, (_, i) => i + 1) }]
      : []
  let changed = false
  for (const { number, episodes } of online ?? []) {
    if (!Number.isInteger(number) || number < 0 || !(episodes > 0)) continue
    const at = seasons.findIndex((season) => season.number === number)
    if (at !== -1) {
      const grown = extendSeason(seasons[at], episodes)
      if (grown === seasons[at]) continue
      seasons[at] = grown
    } else {
      const place = number === 0 ? -1 : seasons.findIndex((season) => season.number === 0 || season.number > number)
      seasons.splice(place === -1 ? seasons.length : place, 0, { number, episodes, watched: [] })
    }
    changed = true
  }
  return { seasons, changed }
}

export function isEpisodeWatched(item, seasonNum, episodeNum) {
  const seasons = Array.isArray(item?.seasons) ? item.seasons : []
  const found = seasons.find((s) => s.number === seasonNum)
  if (found && Array.isArray(found.watched) && found.watched.includes(episodeNum)) return true
  return false
}

export function lastActivityAt(item) {
  let latest = typeof item?.lastOpenedAt === 'number' ? item.lastOpenedAt : 0
  if (Array.isArray(item?.history)) {
    for (const h of item.history) {
      if (typeof h?.at === 'number' && h.at > latest) latest = h.at
    }
  }
  if (!latest && typeof item?.updatedAt === 'number') latest = item.updatedAt
  return latest
}
