/**
 * Die Regeln des Kalenders – dieselben wie in Sondra (`src/lib/calendar.ts` in bananaaboy/Sondra) und
 * hier eine Stelle für beide Seiten: den Hintergrunddienst (`engine/calendar.mjs`), der erinnert und
 * nachsieht, und die Oberfläche (`src/lib/calendar.ts`), die die Woche zeigt.
 *
 * Tage sind `YYYY-MM-DD`, Uhrzeiten `HH:MM` der Wanduhr. Gerechnet wird am Datum, nie in Millisekunden –
 * auch in der Woche der Zeitumstellung.
 */

/** Status, bei denen eine Serie gerade verfolgt wird – sie stehen im Kalender und werden überwacht. */
export const ACTIVE_AIRING_STATUSES = ['watching', 'ongoing', 'hiatus', 'upcoming']

const pad = (n) => String(n).padStart(2, '0')

export function formatYmd(year, month, day) {
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`
}

export function parseYmd(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ''))
  if (!match) return null
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const check = new Date(Date.UTC(y, m - 1, d))
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d ? { y, m, d } : null
}

export function addDays(ymd, n) {
  const parts = parseYmd(ymd)
  if (!parts) return ymd
  const moved = new Date(Date.UTC(parts.y, parts.m - 1, parts.d + n))
  return formatYmd(moved.getUTCFullYear(), moved.getUTCMonth() + 1, moved.getUTCDate())
}

/** 0 = Montag … 6 = Sonntag. */
export function weekdayOf(ymd) {
  const parts = parseYmd(ymd)
  if (!parts) return 0
  return (new Date(Date.UTC(parts.y, parts.m - 1, parts.d)).getUTCDay() + 6) % 7
}

export function todayYmd(now = new Date()) {
  return formatYmd(now.getFullYear(), now.getMonth() + 1, now.getDate())
}

export const isTime = (text) => typeof text === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(text)

export function startsAt(ymd, time) {
  const parts = parseYmd(ymd)
  const [hours, minutes] = isTime(time) ? time.split(':').map(Number) : [0, 0]
  return parts ? new Date(parts.y, parts.m - 1, parts.d, hours, minutes) : new Date(NaN)
}

export function occursOn(event, ymd) {
  if (ymd < event.date) return false
  if (event.repeat === 'daily') return true
  if (event.repeat === 'weekly') return weekdayOf(ymd) === weekdayOf(event.date)
  return ymd === event.date
}

/** Kommt an diesem Tag eine Folge? Zeitraum, Pause und Rückkehr eingerechnet – wie `airsOn` in Sondra. */
export function airsOn(series, ymd) {
  const airing = series.airing
  if (!airing || typeof airing.weekday !== 'number') return false
  const status = series.status ?? 'watching'
  if (!ACTIVE_AIRING_STATUSES.includes(status) || airing.weekday !== weekdayOf(ymd)) return false
  if (airing.returnDate && ymd >= airing.returnDate) return true
  if (airing.from && ymd < airing.from) return false
  if (airing.until && ymd > airing.until) return false
  // In der Pause ohne bekanntes Ende davor und vor dem Start gibt es nichts, bis der Tag da ist.
  if (status === 'hiatus' && !airing.until) return false
  if (status === 'upcoming' && !airing.from && airing.returnDate) return false
  return true
}

/** Ein besonderer Tag einer Serie: Start, letzte Folge vor der Pause, Rückkehr. */
export function seriesMilestoneOn(series, ymd) {
  const airing = series.airing
  if (!airing || !ACTIVE_AIRING_STATUSES.includes(series.status ?? 'watching')) return null
  const note = airing.returnNote ? ` · ${airing.returnNote}` : ''
  if (airing.returnDate === ymd) return { badge: 'return', subLabel: `Geht weiter${note}` }
  if (airing.until === ymd) {
    return { badge: 'hiatus', subLabel: `${airing.weekday === weekdayOf(ymd) ? 'Bis hier · danach Pause' : 'Pause (Hiatus)'}${note}` }
  }
  return airing.from === ymd ? { badge: 'start', subLabel: 'Startet' } : null
}

/**
 * Ruht die Serie an diesem Tag? In der Pause bis zur Rückkehr, angekündigt bis zum Start.
 * Ohne eingetragenen Tag ruht sie, solange der Status das sagt.
 */
export function restsOn(series, ymd) {
  const airing = series.airing ?? {}
  const status = series.status ?? 'watching'
  if (airing.returnDate && ymd >= airing.returnDate) return false
  if (status === 'upcoming') return airing.from ? ymd < airing.from : true
  if (status === 'hiatus') return airing.until ? ymd > airing.until : true
  return Boolean((airing.from && ymd < airing.from) || (airing.until && ymd > airing.until))
}

export function itemsOn(ymd, events, series) {
  const own = events
    .filter((event) => occursOn(event, ymd))
    .map((event) => ({
      key: `event:${event.id}`,
      kind: 'event',
      id: event.id,
      title: event.title,
      date: ymd,
      ...(event.time ? { time: event.time } : {}),
      ...(event.endTime ? { endTime: event.endTime } : {}),
      ...(event.note ? { note: event.note } : {}),
      ...(event.remind !== undefined ? { remind: event.remind } : {}),
      repeat: event.repeat,
    }))
  const airing = series.flatMap((entry) => {
    const weekly = airsOn(entry, ymd)
    const milestone = seriesMilestoneOn(entry, ymd)
    if (!weekly && !milestone) return []
    return [
      {
        key: `series:${entry.id}`,
        kind: 'series',
        id: entry.id,
        title: entry.title,
        date: ymd,
        ...(entry.airing.time ? { time: entry.airing.time } : {}),
        ...(weekly && entry.airing.remind !== undefined ? { remind: entry.airing.remind } : {}),
        ...(milestone ?? {}),
      },
    ]
  })
  return [...own, ...airing].sort(
    (a, b) => (a.time ?? '').localeCompare(b.time ?? '') || a.title.localeCompare(b.title, 'de'),
  )
}
