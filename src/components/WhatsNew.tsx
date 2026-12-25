/**
 * „Was ist neu“, gestaltet wie in Sondra: oben die Fassung in der Hand unter ihren drei Formen, darunter eine Suche und
 * je eine Pille pro Versionsreihe, dann jede Fassung als Form an einer Linie – die zwei neusten offen, die übrigen auf
 * ihren ersten Punkt gefaltet. Die Wörter vor einem Doppelpunkt tragen den Punkt und stehen in Tinte.
 *
 * Alles kommt aus `src/changelog.json`; die erste Fassung dort ist die laufende.
 */

import { useEffect, useMemo, useState, type CSSProperties } from 'react'

import changelog from '../changelog.json'
import { ART_STEPS, shapePath, type ShapeName } from '../lib/shapes'
import { Dialog, TextInput } from './ui/primitives'

interface Release {
  version: string
  date: string
  items: string[]
}

export const RELEASES: Release[] = changelog.versions
export const APP_VERSION: string = RELEASES[0]?.version ?? ''

const OPEN_EVENT = 'sondra-ad:was-ist-neu'
const SEEN_KEY = 'sondra-ad:gesehene-version'

export function openWhatsNew() {
  window.dispatchEvent(new Event(OPEN_EVENT))
}

/** „28. Okt. 2026“ */
function dateLabel(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('de-CH', { day: 'numeric', month: 'short', year: 'numeric' })
}

/** „Kalender: …“ – die Wörter vor dem Doppelpunkt, wenn sie eine kurze Überschrift sind. */
function splitLead(item: string): [string | null, string] {
  const colon = item.indexOf(': ')
  if (colon > 2 && colon < 48 && !item.slice(0, colon).includes('. ')) return [item.slice(0, colon), item.slice(colon + 2)]
  return [null, item]
}

/** Die Reihe einer Fassung: „1.0“ von „1.0.7“. */
const lineOf = (version: string) => version.split('.').slice(0, 2).join('.')

/** Jede Fassung hat ihre eigene Form, nie dieselbe wie die davor. */
const shapeAt = (index: number): ShapeName => ART_STEPS[index % ART_STEPS.length]

const fold = (text: string) => text.toLocaleLowerCase('de').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/** Drei Formen übereinander, die der Fassung aussen. */
function VersionArt({ index, size }: { index: number; size: number }) {
  const layers = [
    { scale: 1, offset: 0, turn: 16, tint: 'bg-canvas' },
    { scale: 0.72, offset: 3, turn: -24, tint: 'bg-panel-mid' },
    { scale: 0.46, offset: 6, turn: 38, tint: 'bg-accent' },
  ]
  return (
    <span aria-hidden className="relative grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      {layers.map((layer, n) => (
        <span
          key={n}
          className="shape-morph shape-in absolute"
          style={
            {
              width: size * layer.scale,
              height: size * layer.scale,
              clipPath: shapePath(shapeAt(index + layer.offset)),
              transform: `rotate(${layer.turn}deg)`,
              animationDelay: `${n * 70}ms`,
            } as CSSProperties
          }
        >
          <span className={`absolute inset-0 ${layer.tint}`} />
        </span>
      ))}
    </span>
  )
}

/** Eine Fassung: ihre Form an der Linie, die Nummer und was sie brachte. */
function ReleaseRow({ release, index, open, onToggle, only, last }: { release: Release; index: number; open: boolean; onToggle: () => void; only: string[] | null; last: boolean }) {
  const current = release.version === APP_VERSION
  const items = only ?? release.items
  const [lead] = splitLead(release.items[0] ?? '')
  return (
    <li className={`relative flex max-w-none gap-[14px] pb-[18px] ${open ? '' : 'cv-release'}`} data-release={release.version}>
      {/* Die Linie, die die Formen verbindet. */}
      {last ? null : <span aria-hidden className="absolute bottom-0 left-[13px] top-[30px] w-[2px] rounded-pill bg-rule/70" />}
      <span aria-hidden className="relative mt-[2px] grid size-[28px] shrink-0 place-items-center">
        <span className={`shape-morph absolute inset-0 ${current ? 'bg-accent' : open ? 'bg-panel-mid' : 'bg-panel-soft'}`} style={{ clipPath: shapePath(shapeAt(index)) }} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[8px]">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="press flex min-w-0 flex-wrap items-baseline gap-x-[10px] gap-y-[2px] rounded-nav text-left"
        >
          <span className="value text-body font-semibold text-ink">{release.version}</span>
          <span className="text-small text-prose">{dateLabel(release.date)}</span>
          {current ? <span className="rounded-pill bg-ink px-[8px] py-[1px] text-micro font-semibold text-on-ink">Diese Fassung</span> : null}
          {open ? null : (
            <span className="min-w-0 basis-full truncate text-small text-prose sm:basis-auto sm:flex-1">
              {lead ?? release.items[0]}
              {release.items.length > 1 ? ` · und ${release.items.length - 1} mehr` : ''}
            </span>
          )}
        </button>
        {open ? (
          <ul className="rise-list m-0 flex list-none flex-col gap-[10px] p-0">
            {items.map((item) => {
              const [head, rest] = splitLead(item)
              return (
                <li key={item} className="max-w-[68ch] text-small leading-[1.55] text-prose">
                  {head ? <span className="font-semibold text-ink">{head}: </span> : null}
                  {rest}
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </li>
  )
}

export function WhatsNewDialog() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [line, setLine] = useState<string>('alle')
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set(RELEASES.slice(0, 2).map((release) => release.version)))
  useEffect(() => {
    const show = () => {
      setQuery('')
      setLine('alle')
      setUnfolded(new Set(RELEASES.slice(0, 2).map((release) => release.version)))
      setOpen(true)
    }
    window.addEventListener(OPEN_EVENT, show)
    return () => window.removeEventListener(OPEN_EVENT, show)
  }, [])
  const lines = useMemo(() => [...new Set(RELEASES.map((release) => lineOf(release.version)))], [])
  const shown = useMemo(() => {
    const words = fold(query.trim()).split(/\s+/).filter(Boolean)
    return RELEASES.map((release, index) => ({ release, index }))
      .filter(({ release }) => line === 'alle' || lineOf(release.version) === line)
      .map(({ release, index }) => ({
        release,
        index,
        only: words.length ? release.items.filter((item) => words.every((word) => fold(item).includes(word))) : null,
      }))
      .filter(({ only }) => only === null || only.length > 0)
  }, [query, line])
  if (!open) return null
  const newest = RELEASES.find((release) => release.version === APP_VERSION) ?? RELEASES[0]
  const newestIndex = RELEASES.indexOf(newest)
  const searching = query.trim().length > 0
  return (
    <Dialog open onClose={() => setOpen(false)} title="Was ist neu" size="md">
      <div className="flex flex-col gap-[20px]" data-whats-new>
        <header className="flex items-center gap-[18px] rounded-card bg-panel-soft px-[18px] py-[16px]">
          <VersionArt index={newestIndex} size={84} />
          <div className="flex min-w-0 flex-col gap-[4px]">
            <p className="m-0 text-small text-prose">Sie haben</p>
            <p className="m-0 text-[24px] font-semibold leading-tight text-ink">
              Sondra AD <span className="value">{newest.version}</span>
            </p>
            <p className="m-0 text-small text-prose">
              {dateLabel(newest.date)} · {newest.items.length} {newest.items.length === 1 ? 'Neuerung' : 'Neuerungen'} · {RELEASES.length} Fassungen bisher
            </p>
          </div>
        </header>

        <div className="flex flex-col gap-[10px]">
          <TextInput type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Suchen, z. B. „Drive“ oder „Kalender“" aria-label="In den Neuerungen suchen" />
          <div role="radiogroup" aria-label="Fassungen" className="flex flex-wrap gap-[6px]">
            {['alle', ...lines].map((entry) => (
              <button
                key={entry}
                type="button"
                role="radio"
                aria-checked={line === entry}
                onClick={() => setLine(entry)}
                className={`press rounded-pill px-[12px] py-[5px] text-small transition-colors ${line === entry ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-ink hover:bg-panel-mid'}`}
              >
                {entry === 'alle' ? 'Alle' : entry}
              </button>
            ))}
          </div>
        </div>

        {shown.length ? (
          <ol className="m-0 flex list-none flex-col p-0">
            {shown.map(({ release, index, only }, n) => (
              <ReleaseRow
                key={release.version}
                release={release}
                index={index}
                only={only}
                last={n === shown.length - 1}
                open={searching || unfolded.has(release.version)}
                onToggle={() =>
                  setUnfolded((current) => {
                    const next = new Set(current)
                    if (next.has(release.version)) next.delete(release.version)
                    else next.add(release.version)
                    return next
                  })
                }
              />
            ))}
          </ol>
        ) : (
          <p className="m-0 text-small text-prose">Keine Neuerung enthält „{query.trim()}“.</p>
        )}
      </div>
    </Dialog>
  )
}

/** Einmal nach einem Update: was diese Fassung brachte, in Stichworten. An den Rändern bleibt Platz für die Festtage. */
export function WhatsNewLine() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    try {
      const seen = localStorage.getItem(SEEN_KEY)
      if (seen && seen !== APP_VERSION && RELEASES.some((release) => release.version === APP_VERSION)) setShown(true)
      if (!seen) localStorage.setItem(SEEN_KEY, APP_VERSION)
    } catch {
      // Ohne Speicher gibt es kein „seit dem letzten Mal“.
    }
  }, [])
  const release = RELEASES.find((entry) => entry.version === APP_VERSION)
  if (!shown || !release) return null
  const leads = release.items.flatMap((item) => splitLead(item)[0] ?? [])
  const done = () => {
    setShown(false)
    try {
      localStorage.setItem(SEEN_KEY, APP_VERSION)
    } catch {
      // Dann erscheint die Zeile beim nächsten Mal wieder.
    }
  }
  return (
    <div role="status" className="shell flex items-center justify-center gap-x-[12px] pt-[14px] text-small text-prose max-sm:px-[78px] sm:px-[130px] lg:px-[160px]">
      <span className="shrink-0 font-semibold text-ink">Neu in {release.version}</span>
      <span className="min-w-0 truncate max-sm:hidden">{leads.length > 0 ? leads.slice(0, 4).join(' · ') : release.items[0]}</span>
      <button
        type="button"
        onClick={() => {
          done()
          openWhatsNew()
        }}
        className="press shrink-0 text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
      >
        Ansehen
      </button>
      <button type="button" onClick={done} aria-label="Hinweis schließen" className="press shrink-0 rounded-nav p-[2px] text-prose hover:text-ink">
        <svg viewBox="0 0 16 16" className="size-[14px]" fill="none" aria-hidden>
          <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}
