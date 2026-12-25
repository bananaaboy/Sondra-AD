/** Die Auswahl aus einer ganzen Serie, ohne Oberfläche: Was ist angekreuzt, und was wird daraus geladen? */
import type { EpisodeOffer, SeasonOffer, SeasonPick } from '../types'

/** Je Staffel die angekreuzten Folgen – oder `'all'`, die ganze Staffel, auch wenn ihre Folgen noch niemand gelesen hat. */
export type Picked = Record<number, 'all' | number[]>

const missingIn = (episodes: EpisodeOffer[]) => episodes.filter(({ state }) => state !== 'loaded' && state !== 'queued')

/** Was ein Haken an der Staffel meint: alles, was noch fehlt. Fehlt nichts, noch einmal alles. */
function wholeSeason({ episodes }: SeasonOffer): 'all' | number[] {
  if (!episodes) return 'all'
  const missing = missingIn(episodes)
  return (missing.length > 0 ? missing : episodes).map(({ number }) => number)
}

export function pickedIn(season: SeasonOffer, picked: Picked): 'all' | number[] {
  const pick = picked[season.number] ?? []
  return pick === 'all' ? wholeSeason(season) : pick
}

/** Der Haken an der Staffel selbst; `some` heißt: nur ein Teil. */
export function seasonTick(season: SeasonOffer, picked: Picked): 'none' | 'some' | 'all' {
  const pick = pickedIn(season, picked)
  if (pick === 'all') return 'all'
  const whole = wholeSeason(season)
  if (whole !== 'all' && whole.length > 0 && whole.every((number) => pick.includes(number))) return 'all'
  return pick.length > 0 ? 'some' : 'none'
}

export const tickSeason = (season: SeasonOffer, picked: Picked): Picked => ({
  ...picked,
  [season.number]: seasonTick(season, picked) === 'all' ? [] : 'all',
})

/** „Alles auswählen“: jede Staffel, in der noch etwas fehlt. Fehlt nirgends etwas, jede. */
export function tickAll(seasons: SeasonOffer[]): Picked {
  const open = seasons.filter(({ episodes }) => !episodes || missingIn(episodes).length > 0)
  return Object.fromEntries((open.length > 0 ? open : seasons).map(({ number }) => [number, 'all']))
}

/** Eine Folge an oder ab. Mit `since`, der zuletzt berührten, gilt es für alles dazwischen mit. */
export function tickEpisode(season: SeasonOffer, picked: Picked, number: number, since = number): Picked {
  const pick = pickedIn(season, picked)
  if (pick === 'all') return picked
  const numbers = (season.episodes ?? []).map((episode) => episode.number)
  const [from, to] = [numbers.indexOf(since), numbers.indexOf(number)].sort((a, b) => a - b)
  const touched = numbers.slice(Math.max(0, from), to + 1)
  const rest = pick.filter((entry) => !touched.includes(entry))
  return { ...picked, [season.number]: pick.includes(number) ? rest : [...rest, ...touched] }
}

/** Was davon an den Hintergrunddienst geht, in der Reihenfolge der Staffeln. */
export function picksOf(seasons: SeasonOffer[], picked: Picked): SeasonPick[] {
  return seasons.flatMap((season): SeasonPick[] => {
    const pick = pickedIn(season, picked)
    if (pick === 'all') return [{ season: season.number, episodes: null }]
    const episodes = (season.episodes ?? []).filter(({ number }) => pick.includes(number)).map(({ number, name }) => ({ number, name }))
    return episodes.length > 0 ? [{ season: season.number, episodes }] : []
  })
}

/** Wie viele Folgen das sind; `null`, solange eine Staffel dabei ist, deren Folgen noch niemand gelesen hat. */
export const amountOf = (picks: SeasonPick[]) =>
  picks.some(({ episodes }) => !episodes) ? null : picks.reduce((sum, { episodes }) => sum + (episodes?.length ?? 0), 0)

/** Was davon eingereiht ist, steht danach auch so da; `missed` sind die Staffeln, die nicht zu lesen waren. */
export function markQueued(seasons: SeasonOffer[], picks: SeasonPick[], missed: number[]): SeasonOffer[] {
  return seasons.map((season) => {
    const taken = picks.find((pick) => pick.season === season.number && !missed.includes(pick.season))?.episodes
    if (!taken || !season.episodes) return season
    const numbers = new Set(taken.map(({ number }) => number))
    return { ...season, episodes: season.episodes.map((episode) => (numbers.has(episode.number) ? { ...episode, state: 'queued' } : episode)) }
  })
}
