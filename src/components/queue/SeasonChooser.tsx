/**
 * Die Auswahl zu einem Serienlink, gleich unter dem Eingabefeld der Warteschlange: jede Staffel und die Filme eine Zeile
 * mit Haken, aufgeklappt mit ihren Folgen. Die liest Sondra AD erst dann, eine Staffel nach der anderen.
 */
import { useMemo, useRef, useState } from 'react'

import { urlsMatchSeries } from '../../../shared/merklisteMerge.mjs'
import { formatAmount } from '../../lib/format'
import { addedLine } from '../../lib/jobs'
import { amountOf, picksOf, pickedIn, seasonTick, tickAll, tickEpisode, tickSeason } from '../../lib/seriesOffer'
import { useAppStore } from '../../state/appStore'
import type { EpisodeOffer, SeasonOffer, SeriesOffer } from '../../types'
import { Button, CloseButton, Problem, Reveal } from '../ui/primitives'

const STATE_WORDS: Record<NonNullable<EpisodeOffer['state']>, string> = { queued: 'Eingereiht', loaded: 'Geladen', watched: 'Gesehen' }

/** „2 Staffeln und Filme“ */
function offerLine(seasons: SeasonOffer[]): string {
  const numbered = seasons.filter(({ number }) => number > 0).length
  return [numbered > 0 && formatAmount(numbered, 'Staffel', 'Staffeln'), numbered < seasons.length && 'Filme'].filter(Boolean).join(' und ')
}

/** „12 Folgen · 3 geladen“ – leer, solange niemand weiß, wie viele es sind. */
function seasonLine({ number, count, episodes }: SeasonOffer): string {
  if (count === null) return ''
  const loaded = episodes?.filter(({ state }) => state === 'loaded').length ?? 0
  return [number === 0 ? formatAmount(count, 'Film', 'Filme') : formatAmount(count, 'Folge', 'Folgen'), loaded > 0 && `${loaded} geladen`].filter(Boolean).join(' · ')
}

export function SeasonChooser({ offer, onDone }: { offer: SeriesOffer; onDone: (line: string) => void }) {
  const readOfferedSeason = useAppStore((s) => s.readOfferedSeason)
  const addPicks = useAppStore((s) => s.addPicks)
  const close = useAppStore((s) => s.closeSeriesOffer)
  const openMerkliste = useAppStore((s) => s.openMerkliste)
  const merkItems = useAppStore((s) => s.merkItems)
  const listed = useMemo(() => offer.seriesId !== null || merkItems.some((item) => urlsMatchSeries(item.url, offer.url)), [merkItems, offer])
  const picked = useAppStore((s) => s.picked)
  const setPicked = useAppStore((s) => s.setPicked)

  const [unread, setUnread] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const reading = useRef(new Set<number>())
  /** Die zuletzt berührte Folge: Mit der Umschalttaste gilt der nächste Klick für alles dazwischen mit. */
  const last = useRef<{ season: number; episode: number } | null>(null)

  const { seasons } = offer
  const picks = picksOf(seasons, picked)
  const amount = amountOf(picks)
  const everything = tickAll(seasons)
  const allTicked = seasons.every((season) => !everything[season.number] || seasonTick(season, picked) === 'all')

  const read = async (season: SeasonOffer) => {
    if (season.episodes || reading.current.has(season.number)) return
    reading.current.add(season.number)
    setUnread(({ [season.number]: _, ...others }) => others)
    try {
      await readOfferedSeason(season.number)
    } catch (err) {
      setUnread((others) => ({ ...others, [season.number]: err instanceof Error ? err.message : String(err) }))
    } finally {
      reading.current.delete(season.number)
    }
  }

  const tick = (season: SeasonOffer, episode: number, range: boolean) => {
    const since = range && last.current?.season === season.number ? last.current.episode : episode
    last.current = { season: season.number, episode }
    setPicked(tickEpisode(season, picked, episode, since))
  }

  const load = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await addPicks(picks)
      if (result.unread?.length) setProblem(addedLine(result))
      else onDone(addedLine(result))
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-season-chooser role="group" aria-label={`Auswahl aus ${offer.title}`} className="rise flex flex-col gap-[14px]">
      <div className="flex items-center gap-[14px]">
        {offer.cover && !offer.cover.startsWith('sondra:') ? (
          <img src={offer.cover} alt="" className="h-[68px] w-[48px] shrink-0 rounded-nav object-cover ring-1 ring-line" />
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="text-body font-semibold text-ink">{offer.title}</p>
          <p className="text-small text-prose">{offerLine(seasons)}. Geladen wird, was Sie ankreuzen.</p>
        </div>
        <CloseButton onClick={close} className="self-start" />
      </div>

      <ul className="flex flex-col border-b border-line">
        {seasons.map((season) => (
          <li key={season.number} data-season={season.number} className="flex items-start gap-[12px] border-t border-line">
            <input
              type="checkbox"
              aria-label={`${season.label} ganz auswählen`}
              checked={seasonTick(season, picked) === 'all'}
              ref={(box) => {
                if (box) box.indeterminate = seasonTick(season, picked) === 'some'
              }}
              onChange={() => setPicked(tickSeason(season, picked))}
              className="mt-[10px] size-[15px] shrink-0"
            />
            <Reveal
              rule={false}
              className="min-w-0 flex-1"
              defaultOpen={seasons.length === 1}
              onOpen={() => void read(season)}
              label={
                <span className="flex flex-wrap items-baseline gap-x-[10px]">
                  <span className="font-semibold text-ink">{season.label}</span>
                  <span className="value text-micro">{seasonLine(season)}</span>
                </span>
              }
            >
              {season.episodes ? (
                <EpisodeList season={season} picked={pickedIn(season, picked)} onTick={(episode, range) => tick(season, episode, range)} />
              ) : unread[season.number] ? (
                <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[6px]">
                  <Problem>{unread[season.number]}</Problem>
                  <Button type="button" size="sm" variant="ghost" onClick={() => void read(season)}>
                    Erneut versuchen
                  </Button>
                </div>
              ) : (
                <p role="status" className="py-[6px] text-small text-muted">
                  Liest die Folgen …
                </p>
              )}
            </Reveal>
          </li>
        ))}
      </ul>

      {problem ? <Problem>{problem}</Problem> : null}

      <div className="flex flex-col gap-x-[12px] gap-y-[4px] sm:flex-row sm:items-center">
        <Button type="button" size="sm" disabled={busy || picks.length === 0} onClick={() => void load()}>
          {busy ? 'Reiht ein …' : amount ? `Auswahl laden (${amount})` : 'Auswahl laden'}
        </Button>
        <div className="-mx-[12px] flex flex-wrap items-center sm:mx-0">
          <Button type="button" size="sm" variant="ghost" onClick={() => setPicked(allTicked ? {} : { ...picked, ...everything })}>
            {allTicked ? 'Nichts auswählen' : 'Alles auswählen'}
          </Button>
          {listed ? null : (
            <Button type="button" size="sm" variant="ghost" onClick={() => openMerkliste({ add: { title: offer.title, url: offer.url } })}>
              Auf die Merkliste
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function EpisodeList({ season, picked, onTick }: { season: SeasonOffer; picked: 'all' | number[]; onTick: (episode: number, range: boolean) => void }) {
  const on = new Set(picked === 'all' ? [] : picked)
  return (
    <div role="group" aria-label={season.label} className="grid max-h-[300px] grid-cols-1 gap-x-[16px] overflow-y-auto pr-[4px] lg:grid-cols-2">
      {season.episodes?.map(({ number, name, state }) => (
        <label key={number} className="flex min-w-0 cursor-pointer select-none items-center gap-[10px] rounded-nav px-[8px] py-[6px] text-small text-prose hover:bg-panel-mid">
          <input
            type="checkbox"
            checked={on.has(number)}
            onChange={(event) => onTick(number, (event.nativeEvent as MouseEvent).shiftKey === true)}
            className="size-[15px] shrink-0"
          />
          <span className="value min-w-[3ch] shrink-0 text-right text-ink">{number}</span>
          <span className="min-w-0 flex-1 truncate">{name || (season.number === 0 ? `Film ${number}` : `Folge ${number}`)}</span>
          {state ? <span className="shrink-0 text-micro text-muted">{STATE_WORDS[state]}</span> : null}
        </label>
      ))}
    </div>
  )
}
