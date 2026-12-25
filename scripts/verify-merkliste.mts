/**
 * Was die Merkliste und „Als Nächstes“ über eine Serie sagen: was ungesehen ist, wie viel davon schon da ist, und dass
 * ein Film nicht als gesehen gilt, nur weil man in einer späteren Staffel ist.
 */
import assert from 'node:assert/strict'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'
import { addDays, todayYmd } from '../src/lib/calendar'
import { openLine, openSeasons, type OpenSeason } from '../src/lib/series'
import { upcomingEpisodes } from '../src/lib/upcoming'
import type { ReleaseEntry, SavedLinkItem } from '../src/types'

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => from + at)
const files = (season: number, from: number, to: number) => range(from, to).map((episode) => ({ season, episode }))
const series = (fields: Partial<SavedLinkItem>) =>
  normalizeMerkItem({ id: 'n', title: 'Nordlichter', url: 'https://aniworld.to/anime/nordlichter', ...fields }) as unknown as SavedLinkItem
const season = (number: number, episodes: number | null, watched = 0) => ({ number, episodes, watched: range(1, watched) })

function verifyOpen() {
  const item = series({ season: 3, episode: 5, seasons: [season(0, 2), season(1, 24, 24), season(2, 25), season(3, 13, 4)] })
  // Gesehenes zählt nicht mit, auch wenn es noch da ist: Staffel 2 liegt vor dem Stand, in Staffel 3 sind vier abgehakt.
  const parts = openSeasons(item, [...files(2, 1, 3), ...files(3, 3, 10)], [{ season: 3, episode: 11 }, { season: 3, episode: 10 }])!
  assert.deepEqual(parts, [{ number: 3, open: 9, here: 6, loading: 1 }, { number: 0, open: 2, here: 0, loading: 0 }])
  assert.equal(openLine(parts), '6 von 9 ungesehenen geladen · 1\u00a0lädt gerade')
  assert.equal(openLine(openSeasons(item, files(3, 5, 13), [{ season: 0, episode: 1 }, { season: 0, episode: 2 }])!), 'Alle ungesehenen Folgen geladen · 2\u00a0laden gerade')

  // Sind alle Folgen gesehen, zählen die Filme. Der erste ist hier abgehakt.
  const films = series({ season: 2, episode: 13, seasons: [season(1, 12), season(2, 12), season(0, 3, 1)] })
  assert.equal(openLine(openSeasons(films, files(0, 1, 2), [])!), 'Alle Folgen gesehen · 1 von 2 Filmen geladen')

  // Weiß niemand, wie lang eine Staffel ist, wird keine Gesamtzahl behauptet; liegt mehr da als bekannt, zählt es mit.
  const unknown = series({ season: 1, episode: 1, seasons: [season(1, 12), season(2, null)] })
  assert.deepEqual(openSeasons(unknown, files(1, 1, 4), [])!.map(({ open }) => open), [12, null])
  assert.equal(openLine(openSeasons(unknown, files(1, 1, 4), [])!), '4 ungesehene geladen')
  assert.equal(openLine(openSeasons(unknown, [], [])!), 'Noch nichts geladen')
  const longer = series({ season: 1, episode: 12, seasons: [season(1, 12)] })
  assert.deepEqual(openSeasons(longer, files(1, 13, 13), []), [{ number: 1, open: 2, here: 1, loading: 0 }])
  assert.deepEqual(openSeasons(longer, [], files(1, 13, 13)), [{ number: 1, open: 2, here: 0, loading: 1 }])

  const line = (open: number, here: number) => openLine([{ number: 1, open, here, loading: 0 }] satisfies OpenSeason[])
  assert.deepEqual([line(1, 0), line(1, 1), line(175, 0)], ['Eine ungesehene Folge fehlt noch', 'Alle ungesehenen Folgen geladen', '0 von 175 ungesehenen geladen'])

  // Leer heißt: alles gesehen. `null` heißt: Hier gibt es nichts zu zählen.
  const seasons = [season(1, 12, 12)]
  assert.deepEqual(openSeasons(series({ season: 1, episode: 13, seasons }), files(1, 10, 12), []), [])
  const open = [season(1, 12)]
  for (const fields of [{ status: 'done' }, { status: 'dropped' }, { archive: { state: 'in', at: 1 } }, { seasons: undefined }] as Partial<SavedLinkItem>[]) {
    assert.equal(openSeasons(series({ season: 1, episode: 1, seasons: open, ...fields }), files(1, 1, 2), []), null, JSON.stringify(fields))
  }
}

function verifyUpcoming() {
  const now = Date.now()
  const date = addDays(todayYmd(new Date(now)), 2)
  const release = (seasonNo: number, episode: number) =>
    ({ id: `${seasonNo}-${episode}`, title: 'Nordlichter', seriesId: 'n', season: seasonNo, episode, date, time: '18:00', released: false }) as ReleaseEntry
  const shown = (item: SavedLinkItem, ...releases: ReleaseEntry[]) =>
    upcomingEpisodes({ items: [item], airing: {}, releases, queue: [], index: { downloaded: {}, archived: {} }, now, limit: 9 })
      .map(({ entry }) => entry.release!.id)
  // In Staffel 2 angekommen: Was in Staffel 1 noch einmal läuft, ist gesehen – der Film, der erst erscheint, nicht.
  const item = series({ season: 2, episode: 3, seasons: [season(1, 12), season(2, 12), season(0, 2, 1)] })
  assert.deepEqual(shown(item, release(1, 4), release(2, 2), release(2, 4), release(0, 1), release(0, 2)).sort(), ['0-2', '2-4'])
}

export function verifyMerkliste() {
  verifyOpen()
  verifyUpcoming()
}
