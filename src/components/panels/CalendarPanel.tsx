/**
 * „Kalender“ – derselbe Kalender wie in Sondra (`src/components/panels/CalendarPanel.tsx` in bananaaboy/Sondra): die
 * Woche auf einen Blick, mit Sendetagen, eingebundenen Release-Kalendern und eigenen Terminen.
 *
 * Sieben Spalten am Rechner, eine Liste von Tagen auf dem Handy – dieselben Einträge, derselbe Klick: ein Tag öffnet
 * einen neuen Eintrag, ein Eintrag öffnet sich selbst. Dazu steht hier, wie weit Sondra AD mit einer Folge ist.
 * Gespeichert, abgeglichen und erinnert wird vom Hintergrunddienst.
 */
import { useEffect, useMemo, useState } from 'react'

import { ACTIVE_AIRING_STATUSES } from '../../../shared/calendarRules.mjs'
import {
  addDays,
  dayHeading,
  dayItems,
  dayLong,
  merkItemsForCalendar,
  todayYmd,
  weekDates,
  weekLabel,
  weekStart,
  type Badge,
  type DayItem,
} from '../../lib/calendar'
import { isConcealed } from '../../lib/locked'
import { isMonitored, statusOf } from '../../lib/series'
import type { ShapeName } from '../../lib/shapes'
import { bringsEpisode, progressOf, type EpisodeProgress } from '../../lib/upcoming'
import { useAppStore } from '../../state/appStore'
import type { ReleaseFeed, SavedLinkItem } from '../../types'
import { EntryDialog, eventDraft, seriesDraft, type Draft } from '../calendar/EntryDialog'
import { EpisodeMark } from '../calendar/EpisodeMark'
import { feedModeLabel, ReleaseEntryDialog, ReleaseFeedDialog } from '../calendar/ReleaseDialogs'
import { PanelHead } from '../PageHead'
import { ShapeMark } from '../ShapeArt'
import { Button } from '../ui/primitives'

const BADGE_SHAPE: Record<Badge, ShapeName> = { start: 'cookie7', hiatus: 'cookie5', return: 'burst' }

/** Wie `positionLabel` in Sondra (`src/lib/merkRows.ts`). */
function nextLabel({ season, episode, url }: SavedLinkItem): string {
  if (/[?&]list=|\/playlist\b|\/sets\//i.test(url)) return episode ? `Nr. ${episode}` : 'ganze Liste'
  if (season === 0) return episode ? `Film ${episode}` : 'Alle Filme'
  return episode ? `Staffel ${season}, Folge ${episode}` : `Staffel ${season}, alle Folgen`
}

/** Tickt jede halbe Minute: „heute“ rückt um Mitternacht weiter, der Stand der Folgen bleibt aktuell. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

const Plus = () => (
  <svg viewBox="0 0 16 16" className="size-[14px]" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
    <path d="M8 3.4v9.2M3.4 8h9.2" />
  </svg>
)

/** Ein Eintrag eines Tages, ein Knopf: die Uhrzeit, der Name, und was dazu zu sagen ist. */
function Entry({ item, series, progress, now, onOpen }: { item: DayItem; series?: SavedLinkItem; progress: EpisodeProgress | null; now: number; onOpen: () => void }) {
  const sub = item.release ? item.release.sub : item.kind === 'series' ? series && `Nächste: ${nextLabel(series)}` : item.note
  const extra = [
    item.repeat === 'weekly' ? 'jede Woche' : item.repeat === 'daily' ? 'jeden Tag' : null,
    item.remind !== undefined ? 'mit Erinnerung' : null,
  ].filter(Boolean)
  return (
    <button
      type="button"
      data-calendar-entry={item.kind}
      onClick={onOpen}
      className="press rise flex w-full min-w-0 flex-col gap-[2px] rounded-nav bg-panel-soft px-[10px] py-[8px] text-left ring-1 ring-inset ring-line transition-colors duration-[var(--dur-fast)] hover:bg-panel-mid"
    >
      <span className="flex min-w-0 items-baseline gap-[8px]">
        {item.time ? (
          <span className="value shrink-0 text-micro text-ink">
            {item.time}
            {item.endTime ? `–${item.endTime}` : ''}
          </span>
        ) : null}
        <span className="min-w-0 truncate text-small font-semibold text-ink" title={item.title}>
          {item.title}
        </span>
      </span>
      {item.badge && item.subLabel ? (
        <span className="flex min-w-0 items-center gap-[5px] text-micro font-medium text-ink" title={item.subLabel}>
          <ShapeMark shape={BADGE_SHAPE[item.badge]} tint="bg-ink" className="size-[8px]" />
          <span className="truncate">{item.subLabel}</span>
        </span>
      ) : null}
      {sub ? (
        <span className="truncate text-micro text-prose" title={sub}>
          {sub}
        </span>
      ) : null}
      {progress ? <EpisodeMark progress={progress} now={now} className="text-micro" /> : null}
      {extra.length > 0 ? <span className="text-micro text-muted">{extra.join(' · ')}</span> : null}
    </button>
  )
}

/** Welche Quellen eingebunden sind, wie alt ihr Stand ist und ob eine gerade nicht antwortet. */
function FeedBar({ onEdit }: { onEdit: (feed: ReleaseFeed | null) => void }) {
  const { feeds, refreshing } = useAppStore((s) => s.releases)
  const refreshReleases = useAppStore((s) => s.refreshReleases)
  if (feeds.length === 0) return null
  const fetchedAt = Math.max(...feeds.map((feed) => feed.fetchedAt))
  const failed = feeds.find((feed) => feed.error)
  return (
    <div data-release-feeds className="flex flex-wrap items-center gap-x-[8px] gap-y-[6px] text-small">
      {feeds.map((feed) => (
        <button
          key={feed.id}
          type="button"
          onClick={() => onEdit(feed)}
          title={`${feed.label} anpassen`}
          className="press inline-flex max-w-full items-center gap-[7px] rounded-pill bg-panel-soft px-[12px] py-[5px] font-medium text-ink hover:bg-panel-mid"
        >
          <ShapeMark shape="clover" tint="bg-accent" className="size-[9px]" />
          <span className="truncate">{feed.label}</span>
          <span className="font-normal text-muted">{feedModeLabel(feed)}</span>
        </button>
      ))}
      <button
        type="button"
        onClick={() => onEdit(null)}
        aria-label="Weiteren Release-Kalender einbinden"
        title="Weiteren Release-Kalender einbinden"
        className="press grid size-[28px] place-items-center rounded-pill text-muted hover:bg-panel-soft hover:text-ink"
      >
        <Plus />
      </button>
      <button
        type="button"
        disabled={refreshing}
        onClick={() => void refreshReleases().catch(() => {})}
        title="Release-Kalender jetzt aktualisieren"
        className="press inline-flex items-center gap-[6px] rounded-pill px-[8px] py-[5px] text-muted hover:text-ink"
      >
        <svg viewBox="0 0 16 16" className={`size-[13px] ${refreshing ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.6v2.6h-2.6" />
        </svg>
        {refreshing ? 'Wird aktualisiert …' : fetchedAt > 0 ? `Stand ${new Date(fetchedAt).toTimeString().slice(0, 5)}` : 'Aktualisieren'}
      </button>
      {failed ? (
        <span role="status" className="text-ink">
          {failed.label}: {failed.error}
        </span>
      ) : null}
    </div>
  )
}

export function CalendarPanel() {
  const config = useAppStore((state) => state.config)
  const { events, airing } = useAppStore((state) => state.calendar)
  const releases = useAppStore((state) => state.releases)
  const merkItems = useAppStore((state) => state.merkItems)
  const queue = useAppStore((state) => state.queue)
  const episodeIndex = useAppStore((state) => state.episodeIndex)
  const connected = useAppStore((state) => Boolean(state.drive?.connected))
  const openMerkliste = useAppStore((state) => state.openMerkliste)
  const openSettings = useAppStore((state) => state.openSettings)

  const now = useNow()
  const today = todayYmd(new Date(now))
  const [start, setStart] = useState(() => weekStart(todayYmd()))
  const [draft, setDraft] = useState<Draft | null>(null)
  const [feed, setFeed] = useState<ReleaseFeed | null | undefined>(undefined)
  const [release, setRelease] = useState<DayItem | null>(null)

  const byId = useMemo(() => new Map(merkItems.map((item) => [item.id, item])), [merkItems])
  const week = useMemo(() => {
    const series = merkItemsForCalendar(merkItems, airing)
    return weekDates(start).map((ymd) => ({ ymd, items: dayItems(ymd, events, series, releases.entries) }))
  }, [start, events, airing, merkItems, releases.entries])
  const total = week.reduce((sum, day) => sum + day.items.length, 0)
  const isThisWeek = start === weekStart(today)

  /** Serien zur Auswahl: die laufenden, die ohne Sendetag zuerst. */
  const choices = useMemo(() => {
    const open = merkItems.filter((item) => !isConcealed(item))
    const active = open.filter((item) => ACTIVE_AIRING_STATUSES.includes(statusOf(item)))
    return [...(active.length > 0 ? active : open)].sort((a, b) => Number(Boolean(airing[a.id])) - Number(Boolean(airing[b.id])))
  }, [merkItems, airing])

  const progressFor = (item: DayItem): EpisodeProgress | null => {
    const series = byId.get(item.release ? (item.release.seriesId ?? '') : item.kind === 'series' ? item.id : '')
    if (!series || !config || !isMonitored(series, config) || !bringsEpisode(item, series, airing)) return null
    return progressOf(series, item, queue, episodeIndex, now)
  }

  const addOn = (ymd: string) => setDraft(eventDraft({ date: ymd }))
  const addSeries = () => setDraft(seriesDraft(choices[0]?.id ?? '', airing[choices[0]?.id ?? '']))
  const open = (item: DayItem) => {
    if (item.release) return setRelease(item)
    if (item.kind === 'series') return setDraft(seriesDraft(item.id, airing[item.id], true))
    const event = events.find((entry) => entry.id === item.id)
    if (event) setDraft(eventDraft(event))
  }

  return (
    <div className="flex flex-col gap-[20px]">
      <PanelHead
        panel="kalender"
        live
        line={weekLabel(start)}
        facts={[{ value: String(total), label: total === 1 ? 'Eintrag in dieser Woche' : 'Einträge in dieser Woche' }]}
        actions={
          <>
            <Button size="sm" variant="quiet" aria-label="Eine Woche zurück" onClick={() => setStart(addDays(start, -7))}>
              ‹
            </Button>
            <Button size="sm" variant="quiet" disabled={isThisWeek} onClick={() => setStart(weekStart(today))}>
              Heute
            </Button>
            <Button size="sm" variant="quiet" aria-label="Eine Woche weiter" onClick={() => setStart(addDays(start, 7))}>
              ›
            </Button>
            {releases.feeds.length === 0 && total > 0 ? (
              <Button size="sm" variant="quiet" onClick={() => setFeed(null)}>
                <span>
                  Release<span className="max-sm:hidden">-Kalender</span>
                  <span className="sm:hidden">s</span>
                </span>
              </Button>
            ) : null}
            <Button size="sm" onClick={() => addOn(isThisWeek ? today : start)}>
              Eintrag
            </Button>
          </>
        }
      />

      <FeedBar onEdit={setFeed} />

      {/* Am Rechner sieben Spalten, auf dem Handy eine Liste von Tagen. */}
      <div className="grid grid-cols-1 gap-x-[12px] gap-y-[4px] md:grid-cols-7">
        {week.map(({ ymd, items }) => {
          const isToday = ymd === today
          return (
            <section key={ymd} aria-label={dayLong(ymd)} className={`flex min-w-0 flex-col gap-[8px] border-t pt-[10px] ${isToday ? 'border-ink' : 'border-line'} md:min-h-[200px]`}>
              <div className="flex items-baseline justify-between gap-[8px]">
                <h3 className={`m-0 text-small ${isToday ? 'font-semibold text-ink' : 'font-medium text-prose'}`}>
                  {dayHeading(ymd)}
                  {isToday ? <span className="ml-[6px] text-micro font-normal text-muted">heute</span> : null}
                </h3>
                <button
                  type="button"
                  aria-label={`Eintrag am ${dayLong(ymd)}`}
                  onClick={() => addOn(ymd)}
                  className="press grid size-[24px] place-items-center rounded-nav text-muted transition-colors hover:bg-panel-soft hover:text-ink"
                >
                  <Plus />
                </button>
              </div>
              <div className="flex flex-col gap-[6px] pb-[8px] md:pb-0">
                {items.map((item) => (
                  <Entry key={item.key} item={item} series={byId.get(item.id)} progress={progressFor(item)} now={now} onOpen={() => open(item)} />
                ))}
              </div>
            </section>
          )
        })}
      </div>

      {total === 0 ? (
        <div className="flex max-w-[36em] flex-col gap-[10px] rounded-card bg-panel-soft p-[16px]">
          <p className="m-0 text-body font-semibold text-ink">Diese Woche ist leer.</p>
          <p className="m-0 text-small leading-[1.55] text-prose">
            Tragen Sie einen Termin ein, geben Sie einer Serie ihren Sendetag oder binden Sie den Sendeplan einer Seite ein. Dann sieht Sondra AD genau zur
            Erscheinungszeit nach.
          </p>
          <div className="flex flex-wrap gap-[8px]">
            <Button size="sm" onClick={() => addOn(isThisWeek ? today : start)}>
              Termin eintragen
            </Button>
            {choices.length > 0 ? (
              <Button size="sm" variant="quiet" onClick={addSeries}>
                Serie mit Sendetag
              </Button>
            ) : null}
            {releases.feeds.length === 0 ? (
              <Button size="sm" variant="quiet" onClick={() => setFeed(null)}>
                Release-Kalender einbinden
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <footer className="flex flex-col gap-[6px] border-t border-line pt-[12px]">
        <p className="m-0 max-w-[34em] text-small leading-[1.5] text-muted">
          Erinnerungen kommen, solange Sondra AD läuft, auch mit geschlossenem Fenster.{' '}
          {connected
            ? 'Es ist derselbe Kalender wie in Sondra: Termine, Sendetage und Release-Kalender gleichen sich über Google Drive in beide Richtungen ab.'
            : 'Ihre Einträge liegen auf diesem Gerät. Mit Google Drive ist es derselbe Kalender wie in Sondra.'}
        </p>
        <button
          type="button"
          onClick={() => openSettings('meldungen')}
          className="press self-start rounded-nav text-small text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
        >
          Benachrichtigungen aufs Handy einrichten
        </button>
      </footer>

      <EntryDialog
        draft={draft}
        series={draft?.mode === 'series' && draft.editing ? merkItems : choices}
        onClose={() => setDraft(null)}
        onOpenSeries={(id) => openMerkliste({ query: byId.get(id)?.title })}
      />
      <ReleaseFeedDialog feed={feed} onClose={() => setFeed(undefined)} />
      <ReleaseEntryDialog entry={release?.release ?? null} progress={release && progressFor(release)} onClose={() => setRelease(null)} onEditFeed={setFeed} />
    </div>
  )
}
