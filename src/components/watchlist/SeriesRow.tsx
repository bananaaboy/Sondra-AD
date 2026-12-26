/** Eine Serie der Merkliste: wer sie ist, wie viel vom Ungesehenen schon da ist und was man mit ihr tun kann. */
import { useState } from 'react'

import { aniworldSeriesPath } from '../../../shared/merklisteMerge.mjs'
import { episodeCode, formatRelativeTime } from '../../lib/format'
import { isArchived, isLocked, isMonitored, openLine, statusLabel, statusOf, type OpenSeason } from '../../lib/series'
import { useAppStore } from '../../state/appStore'
import type { AdConfig, SavedLinkItem } from '../../types'
import { ShapeMark, stateShape } from '../ShapeArt'
import { Button, PartBar, SourceTitle, Toggle, type BarPart } from '../ui/primitives'

const OUTLINED = 'rounded-pill px-[8px] py-[1px] text-micro font-medium text-ink ring-1 ring-inset ring-rule'

const barPart = ({ number, open, here, loading }: OpenSeason, current: number): BarPart => ({
  key: number,
  label: number === 0 ? 'Filme' : String(number),
  name: `${number === 0 ? 'Filme' : `Staffel ${number}`}: ${open === null ? 'noch nicht gelesen' : `${here} von ${open} ungesehenen geladen`}`,
  weight: open ?? 12,
  fraction: open === null ? 0 : here / open,
  running: open === null ? 0 : loading / open,
  unknown: open === null,
  current: number === current,
})

export function SeriesRow({
  item,
  config,
  open,
  loaded,
  archived,
  unread,
  checkLabel,
  checking,
  picked = false,
  onPick,
  onCheck,
  onRules,
  onEdit,
}: {
  item: SavedLinkItem
  config: AdConfig
  /** Das Ungesehene, siehe `openSeasons`. */
  open: OpenSeason[] | null
  loaded: number
  archived: number
  /** Warum ihre Seite zuletzt nicht zu lesen war. */
  unread?: string
  checkLabel: string
  checking: boolean
  /** Beim Auswählen mehrerer Serien: angekreuzt oder nicht. Ohne `onPick` wird gerade nichts ausgewählt. */
  picked?: boolean
  onPick?: (on: boolean) => void
  onCheck: () => void
  onRules: () => void
  onEdit: () => void
}) {
  const setSeriesOverride = useAppStore((s) => s.setSeriesOverride)
  const setSeriesArchived = useAppStore((s) => s.setSeriesArchived)
  const addQueueUrl = useAppStore((s) => s.addQueueUrl)
  const setPanel = useAppStore((s) => s.setPanel)
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const autoOn = isMonitored(item, config)
  const own = config.seriesOverrides?.[item.id]
  const online = item.onlineAvailable
  const series = aniworldSeriesPath(item.url)
  const bar = Boolean(open?.length)
  const missing = open?.some((part) => part.open === null || part.here + part.loading < part.open)

  /** Öffnet die Auswahl der Staffeln und Folgen in der Warteschlange. */
  const chooseEpisodes = async () => {
    if (!series) return
    setReading(true)
    setProblem(null)
    try {
      await addQueueUrl(series.origin + series.base)
      setPanel('warteschlange')
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setReading(false)
    }
  }

  return (
    <li data-series={item.id} className="@container border-t border-line py-[16px]">
      <div className="grid items-center gap-x-[28px] gap-y-[14px] @min-[860px]:grid-cols-[minmax(0,1fr)_auto] @min-[1200px]:grid-cols-[minmax(0,430px)_minmax(0,1fr)_auto]">
        <div className={`flex min-w-0 items-center gap-[14px] ${bar ? '' : '@min-[1200px]:col-span-2'}`}>
          {onPick ? (
            <label className="-my-[16px] flex shrink-0 cursor-pointer items-center self-stretch py-[16px] pr-[4px]">
              <input
                type="checkbox"
                aria-label={`${item.title} auswählen`}
                checked={picked}
                onChange={(e) => onPick(e.target.checked)}
                className="size-[18px]"
              />
            </label>
          ) : null}
          {item.cover && !item.cover.startsWith('sondra:') ? (
            <img src={item.cover} alt="" className="h-[68px] w-[48px] shrink-0 rounded-nav object-cover ring-1 ring-line" />
          ) : (
            <div className="flex h-[68px] w-[48px] shrink-0 items-center justify-center rounded-nav bg-panel-soft text-small font-semibold text-ink ring-1 ring-inset ring-line">
              {item.title.slice(0, 2).toUpperCase()}
            </div>
          )}

          <div className="flex min-w-0 flex-col gap-[4px]">
            <div className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
              <SourceTitle url={item.url} className="text-body font-semibold text-ink">
                {item.title}
              </SourceTitle>
              <span className="inline-flex items-center gap-[6px] rounded-pill bg-panel-soft px-[8px] py-[2px] text-micro font-medium text-ink">
                <ShapeMark shape={stateShape(statusOf(item))} tint="bg-ink" className="size-[9px]" />
                {statusLabel(statusOf(item))}
              </span>
              {isArchived(item) ? (
                <span data-archived title="Sie haben diese Serie in Sondra archiviert. Sondra AD lädt deshalb nichts von ihr." className={OUTLINED}>
                  In Sondra archiviert
                </span>
              ) : null}
              {isLocked(item) ? <span className={OUTLINED}>Gesperrt</span> : null}
              {own ? <span className="rounded-pill bg-panel-mid px-[8px] py-[2px] text-micro font-medium text-ink">Eigene Regel</span> : null}
            </div>

            <p className="value m-0 max-w-none text-small text-pretty text-prose">
              Stand {episodeCode(item.season ?? 1, item.episode ?? 1)}
              {online ? ` · online bis ${episodeCode(online.maxSeason, online.maxEpisode)}` : ''}
              {open?.length === 0 ? ' · alles gesehen' : ''}
              {!bar && loaded > 0 ? ` · ${loaded} geladen` : ''}
              {archived > 0 ? ` · ${archived} im Archiv` : ''}
            </p>

            {unread ? <p className="m-0 max-w-[56em] text-small text-ink">{unread}</p> : null}
            {item.url ? null : <p className="m-0 max-w-none text-micro text-muted">Ohne Adresse lädt Sondra AD hier nichts.</p>}
          </div>
        </div>

        {open?.length ? (
          <div
            data-open
            className="flex min-w-0 flex-col gap-[7px] @min-[860px]:col-start-1 @min-[860px]:row-start-2 @min-[1200px]:col-start-2 @min-[1200px]:row-start-1"
          >
            <PartBar parts={open.map((part) => barPart(part, item.season))} />
            <p className="m-0 flex max-w-none items-baseline justify-between gap-[16px] text-small text-pretty text-prose">
              {openLine(open)}
              {missing && series ? (
                <button
                  type="button"
                  disabled={reading}
                  onClick={() => void chooseEpisodes()}
                  className="press shrink-0 rounded-nav text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
                >
                  {reading ? 'Wird gelesen …' : 'Folgen wählen'}
                </button>
              ) : null}
            </p>
            {problem ? (
              <p role="alert" className="m-0 max-w-none text-small text-ink">
                {problem}
              </p>
            ) : null}
          </div>
        ) : null}

        {onPick ? null : (
          <div
            className={`flex shrink-0 flex-wrap items-center gap-[10px] @min-[860px]:col-start-2 @min-[860px]:row-start-1 @min-[1200px]:col-start-3 ${
              bar ? '@min-[860px]:row-end-3 @min-[1200px]:row-end-2' : ''
            }`}
          >
            {isArchived(item) ? (
              <Button variant="quiet" size="sm" onClick={() => void setSeriesArchived(item.id, false)}>
                Aus dem Archiv holen
              </Button>
            ) : (
              <div className="w-full sm:w-[172px]">
                <Toggle
                  label={autoOn ? 'Auto-Download an' : 'Auto-Download aus'}
                  checked={autoOn}
                  disabled={!item.url}
                  onChange={(val) => void setSeriesOverride(item.id, { ...(own || {}), enabled: val })}
                />
              </div>
            )}

            {item.url && !isArchived(item) ? (
              <Button
                variant="quiet"
                size="sm"
                disabled={checking}
                title={online?.checkedAt ? `Zuletzt geprüft ${formatRelativeTime(online.checkedAt)}` : undefined}
                onClick={onCheck}
              >
                {checkLabel}
              </Button>
            ) : null}
            <Button variant="quiet" size="sm" onClick={onRules}>
              Regeln
            </Button>
            <Button variant="ghost" size="sm" onClick={onEdit}>
              Bearbeiten
            </Button>
          </div>
        )}
      </div>
    </li>
  )
}
