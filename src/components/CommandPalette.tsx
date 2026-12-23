/**
 * Die Schnellsuche, geöffnet mit Strg+K (⌘K) oder dem Knopf im Kopf – dasselbe Fenster wie in Sondra, gefüllt mit dem,
 * was Sondra AD hat. Eine eingefügte Adresse lässt sich gleich hier in die Warteschlange stellen.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { dayLong, itemsOn, merkItemsForCalendar, todayYmd, weekDates, weekStart, WEEKDAYS_LONG } from '../lib/calendar'
import { episodeLabel } from '../lib/format'
import { pastedUrl, quickSearch, type QuickCategory, type QuickEntry } from '../lib/quickSearch'
import type { ShapeName } from '../lib/shapes'
import type { ThemeChoice } from '../lib/theme'
import { useAppStore } from '../state/appStore'
import type { QueueStatus, SavedLinkStatus } from '../types'
import { PANELS, panelMeta } from './panelMeta'
import { PARTS } from './settings/parts'
import { ShapeMark } from './ShapeArt'
import { openWhatsNew } from './WhatsNew'

export const OPEN_PALETTE_EVENT = 'sondra-ad:suche'

interface Entry extends QuickEntry {
  shape: ShapeName
  glyph: ReactNode
  run: () => void
}

const CATEGORY_SHAPE: Record<QuickCategory, ShapeName> = {
  aktion: 'cookie4',
  serie: 'clover',
  download: 'flower',
  kalender: 'squircle',
  bereich: 'cookie9',
  einstellung: 'gem',
}

const STATUS: Record<SavedLinkStatus, string> = {
  watching: 'Am Schauen',
  later: 'Später',
  done: 'Fertig',
  paused: 'Pausiert',
  dropped: 'Abgebrochen',
}

const JOB: Partial<Record<QueueStatus, string>> = {
  downloading: 'Lädt gerade',
  uploading: 'Wird hochgeladen',
  queued: 'Eingereiht',
  retrying: 'Wird erneut versucht',
  waiting_language: 'Wartet auf die Wunschsprache',
  failed: 'Fehlgeschlagen',
}

const SUGGESTIONS = ['Jetzt prüfen', 'Drive', 'Wunschsprache', 'Herunterfahren']

const GLYPH = {
  pruefen: <path d="M19 12a7 7 0 1 1-2-4.9M19.2 4v3.6h-3.6" />,
  abgleich: <path d="M5 9h12l-3-3M19 15H7l3 3" />,
  pause: <path d="M9 6v12M15 6v12" />,
  weiter: <path d="M9 6.5v11l8.5-5.5z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  neu: <path d="M12 4l2 5.5 5.5 2-5.5 2-2 5.5-2-5.5-5.5-2 5.5-2z" />,
}

export function CommandPalette({ themeChoice, onThemeChange }: { themeChoice: ThemeChoice; onThemeChange: (choice: ThemeChoice) => void }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const activeRow = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setOpen((value) => !value)
      }
    }
    const onOpen = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen)
    }
  }, [])

  useEffect(() => {
    const node = dialogRef.current
    if (!node) return
    if (open && !node.open) {
      node.showModal()
      inputRef.current?.focus()
    }
    if (!open) {
      if (node.open) node.close()
      // Schon beim Schließen leeren: beim nächsten Öffnen zählt gleich der erste Buchstabe.
      setQuery('')
      setCursor(0)
      setNotice(null)
    }
  }, [open])

  const close = () => setOpen(false)

  return (
    <dialog
      ref={dialogRef}
      data-command-palette
      aria-label="Schnellsuche"
      onClose={close}
      onClick={(event) => {
        if (event.target === dialogRef.current) close()
      }}
      className="m-auto w-[min(680px,calc(100vw-20px))] overflow-hidden rounded-card bg-canvas p-0 text-prose shadow-2xl ring-1 ring-line backdrop:bg-ink/45 dark:backdrop:bg-black/60"
    >
      {open ? (
        <PaletteBody
          {...{ query, setQuery, cursor, setCursor, notice, setNotice, inputRef, activeRow, close, themeChoice, onThemeChange }}
        />
      ) : null}
    </dialog>
  )
}

/** Der Inhalt lebt nur, solange das Fenster offen ist: geschlossen rechnet die Suche bei keinem Download mit. */
function PaletteBody({
  query,
  setQuery,
  cursor,
  setCursor,
  notice,
  setNotice,
  inputRef,
  activeRow,
  close,
  themeChoice,
  onThemeChange,
}: {
  query: string
  setQuery: (value: string) => void
  cursor: number
  setCursor: (value: number) => void
  notice: string | null
  setNotice: (value: string | null) => void
  inputRef: React.RefObject<HTMLInputElement | null>
  activeRow: React.RefObject<HTMLButtonElement | null>
  close: () => void
  themeChoice: ThemeChoice
  onThemeChange: (choice: ThemeChoice) => void
}) {
  const merkItems = useAppStore((s) => s.merkItems)
  const queue = useAppStore((s) => s.queue)
  const calendar = useAppStore((s) => s.calendar)
  const enabled = useAppStore((s) => s.config?.enabled ?? true)
  const connected = useAppStore((s) => Boolean(s.drive?.connected))
  const [busy, setBusy] = useState(false)

  const entries = useMemo<Entry[]>(() => {
    const store = useAppStore.getState
    const list: Entry[] = []
    const add = (category: QuickCategory, entry: Omit<Entry, 'category' | 'shape'> & { shape?: ShapeName }) =>
      list.push({ category, shape: CATEGORY_SHAPE[category], ...entry })
    const quietly = (work: Promise<unknown>) => void work.catch(() => {})

    add('aktion', {
      id: 'pruefen',
      title: 'Jetzt prüfen',
      subtitle: 'Die ganze Merkliste auf neue Folgen durchsehen',
      words: 'suchen aktualisieren neu starten',
      glyph: GLYPH.pruefen,
      quick: true,
      run: () => quietly(store().checkNow()),
    })
    if (connected) {
      add('aktion', {
        id: 'abgleich',
        title: 'Mit Drive abgleichen',
        subtitle: 'Merkliste und Kalender sofort mit Sondra austauschen',
        words: 'sync synchronisieren google',
        glyph: GLYPH.abgleich,
        quick: true,
        run: () => quietly(store().syncMerkliste()),
      })
    }
    add('aktion', {
      id: 'pause',
      title: enabled ? 'Überwachung pausieren' : 'Überwachung fortsetzen',
      subtitle: enabled ? 'Es wird nichts mehr automatisch geladen' : 'Neue Folgen wieder automatisch laden',
      words: 'stopp anhalten weiter start',
      glyph: enabled ? GLYPH.pause : GLYPH.weiter,
      quick: true,
      run: () => quietly(store().toggleEngine()),
    })
    add('aktion', {
      id: 'serie-neu',
      title: 'Serie hinzufügen',
      subtitle: 'Eine Adresse auf die Merkliste setzen',
      words: 'neu eintragen anlegen',
      glyph: GLYPH.plus,
      quick: true,
      run: () => store().openMerkliste({ add: true }),
    })
    if (queue.some((job) => job.status === 'failed' || job.status === 'retrying')) {
      add('aktion', {
        id: 'wiederholen',
        title: 'Fehlgeschlagene sofort wiederholen',
        subtitle: 'Alle wartenden Wiederholungen jetzt starten',
        words: 'retry erneut fehler',
        glyph: GLYPH.pruefen,
        run: () => quietly(store().retryAllFailed()),
      })
    }
    const nextTheme: ThemeChoice = themeChoice === 'dark' ? 'light' : 'dark'
    add('aktion', {
      id: 'theme',
      title: nextTheme === 'dark' ? 'Dunkel anzeigen' : 'Hell anzeigen',
      subtitle: 'Das Erscheinungsbild wechseln',
      words: 'theme modus hell dunkel',
      glyph: PARTS.find((part) => part.id === 'darstellung')?.glyph,
      run: () => onThemeChange(nextTheme),
    })
    add('aktion', {
      id: 'neu',
      title: 'Was ist neu',
      subtitle: 'Was die letzten Fassungen brachten',
      words: 'changelog version update',
      glyph: GLYPH.neu,
      run: openWhatsNew,
    })

    for (const item of merkItems) {
      add('serie', {
        id: `serie:${item.id}`,
        title: item.title,
        subtitle: [
          item.archive?.state === 'in' ? 'In Sondra archiviert' : STATUS[item.status ?? 'watching'],
          episodeLabel(item.season ?? 1, item.episode ?? 1),
        ].join(' · '),
        words: item.url,
        glyph: panelMeta('merkliste').glyph,
        run: () => store().openMerkliste({ query: item.title }),
      })
    }

    for (const job of queue) {
      const state = JOB[job.status]
      if (!state) continue
      add('download', {
        id: `job:${job.id}`,
        title: job.title,
        subtitle: state,
        glyph: panelMeta('warteschlange').glyph,
        run: () => store().setPanel('warteschlange'),
      })
    }

    const series = merkItemsForCalendar(merkItems, calendar.airing)
    const seen = new Set<string>()
    for (const ymd of weekDates(weekStart(todayYmd()))) {
      for (const item of itemsOn(ymd, calendar.events, series)) {
        if (seen.has(item.key)) continue
        seen.add(item.key)
        add('kalender', {
          id: `tag:${item.key}`,
          title: item.title,
          subtitle: `${dayLong(ymd)}${item.time ? `, ${item.time}` : ''}`,
          words: `kalender termin sendetag ${WEEKDAYS_LONG.join(' ')}`,
          glyph: panelMeta('kalender').glyph,
          run: () => store().setPanel('kalender'),
        })
      }
    }

    for (const panel of PANELS) {
      add('bereich', {
        id: `bereich:${panel.id}`,
        title: panel.label,
        subtitle: panel.summary,
        shape: panel.shapes[0],
        glyph: panel.glyph,
        quick: true,
        run: () => store().setPanel(panel.id),
      })
    }
    for (const part of PARTS) {
      add('einstellung', {
        id: `teil:${part.id}`,
        title: part.title,
        subtitle: part.line,
        words: `einstellungen ${part.words}`,
        shape: part.shapes[0],
        glyph: part.glyph,
        run: () => store().openSettings(part.id),
      })
    }
    return list
  }, [merkItems, queue, calendar, enabled, connected, themeChoice, onThemeChange])

  const url = pastedUrl(query)
  const groups = useMemo(() => {
    if (!url) return quickSearch(query, entries)
    const load: Entry = {
      id: 'laden',
      category: 'aktion',
      title: 'Diese Adresse laden',
      subtitle: url,
      shape: 'cookie4',
      glyph: panelMeta('warteschlange').glyph,
      run: () => {},
    }
    const known = entries.filter((entry) => entry.category === 'serie' && url.startsWith(entry.words ?? '\0'))
    return [
      { category: 'aktion' as const, label: 'Aktionen', items: [load] },
      ...(known.length ? [{ category: 'serie' as const, label: 'Merkliste', items: known.slice(0, 5) }] : []),
    ]
  }, [query, url, entries])
  const flat = groups.flatMap((group) => group.items)
  const at = flat.length ? Math.min(cursor, flat.length - 1) : 0

  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [at, activeRow])

  const choose = async (entry: Entry | undefined) => {
    if (!entry || busy) return
    if (entry.id !== 'laden' || !url) {
      close()
      entry.run()
      return
    }
    // Das Auflösen dauert einen Moment und kann scheitern: das Fenster bleibt offen, bis die Antwort da ist.
    setBusy(true)
    setNotice('Adresse wird geprüft …')
    try {
      const count = await useAppStore.getState().addQueueUrl({ url })
      if (count > 0) {
        close()
        useAppStore.getState().setPanel('warteschlange')
      } else setNotice('Steht schon in der Warteschlange.')
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  let index = -1
  return (
    <div
      className="part-in flex max-h-[min(80dvh,640px)] flex-col"
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (flat.length) setCursor((at + (event.key === 'ArrowDown' ? 1 : flat.length - 1)) % flat.length)
        } else if (event.key === 'Enter' && event.target === inputRef.current) {
          event.preventDefault()
          void choose(flat[at])
        }
      }}
    >
      <div className="flex items-center gap-[10px] border-b border-line bg-panel-soft/60 px-[14px] py-[12px] sm:gap-[12px] sm:px-[18px]">
        <ShapeMark shape="squircle" tint="bg-accent" className="size-[34px] text-on-accent">
          <svg viewBox="0 0 16 16" className="size-[16px]" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <circle cx="7" cy="7" r="4.4" />
            <path d="M10.4 10.4L14 14" />
          </svg>
        </ShapeMark>
        <input
          ref={inputRef}
          // Kein `type="search"`: dort leert Esc in Chrome erst das Feld, statt das Fenster zu schließen.
          type="text"
          enterKeyHint="go"
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded
          aria-controls="sondra-ad-suche"
          aria-activedescendant={flat.length ? `suche-${at}` : undefined}
          aria-autocomplete="list"
          aria-label="In Sondra AD suchen"
          data-own-focus
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setCursor(0)
            setNotice(null)
          }}
          placeholder="Serie, Einstellung, Aktion oder Adresse …"
          className="min-w-0 flex-1 border-0 bg-transparent text-body text-ink outline-none placeholder:text-muted"
        />
        <button
          type="button"
          onClick={close}
          aria-label="Schließen"
          className="press flex h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-nav bg-canvas text-ink hover:bg-panel-mid sm:h-[28px] sm:px-[10px]"
        >
          <span className="value hidden text-micro text-muted sm:inline">Esc</span>
          <svg viewBox="0 0 16 16" className="size-[15px] sm:hidden" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>

      {notice ? (
        <p role="status" className="border-b border-line px-[18px] py-[10px] text-small text-ink">
          {notice}
        </p>
      ) : null}

      <div id="sondra-ad-suche" role="listbox" aria-label="Treffer" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[10px] py-[10px] sm:px-[14px]">
        {flat.length === 0 ? (
          <div data-search-empty className="flex flex-col gap-[12px] rounded-card bg-panel-soft p-[16px]">
            <div className="flex flex-col gap-[2px]">
              <p className="text-small font-semibold text-ink">Nichts gefunden für „{query.trim()}“</p>
              <p className="text-small text-prose">Suchen Sie nach einem Serientitel, einer Einstellung oder fügen Sie eine Adresse ein.</p>
            </div>
            <div className="flex flex-wrap gap-[6px]">
              {SUGGESTIONS.map((example) => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    setQuery(example)
                    setCursor(0)
                    inputRef.current?.focus()
                  }}
                  className="press rounded-pill bg-canvas px-[11px] py-[5px] text-small text-ink hover:bg-panel-mid"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-[10px]">
            {groups.map((group) => (
              <section key={group.category} role="group" aria-label={group.label} data-search-group={group.category}>
                <div className="flex items-center gap-[8px] px-[10px] pb-[5px] pt-[4px]">
                  <ShapeMark shape={CATEGORY_SHAPE[group.category]} tint="bg-accent" className="size-[10px]" />
                  <span className="text-small font-semibold text-prose">{group.label}</span>
                </div>
                <div className="flex flex-col gap-[2px]">
                  {group.items.map((entry) => {
                    index += 1
                    const mine = index
                    const selected = mine === at
                    return (
                      <button
                        key={entry.id}
                        id={`suche-${mine}`}
                        ref={selected ? activeRow : undefined}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={selected}
                        data-search-result={entry.id}
                        onPointerMove={(event) => {
                          if (event.pointerType === 'mouse' && !selected) setCursor(mine)
                        }}
                        onClick={() => void choose(entry)}
                        className={`press flex min-h-[46px] w-full items-center gap-[12px] rounded-card px-[10px] py-[7px] text-left ${
                          selected ? 'bg-ink text-on-ink' : 'text-ink'
                        }`}
                      >
                        <ShapeMark shape={entry.shape} tint={selected ? 'bg-on-ink/18' : 'bg-panel-mid'} className="size-[32px]">
                          <svg
                            viewBox="0 0 24 24"
                            className="size-[17px]"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={1.9}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            {entry.glyph}
                          </svg>
                        </ShapeMark>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-small font-semibold leading-[1.3]">{entry.title}</span>
                          <span className={`block truncate text-small leading-[1.35] ${selected ? 'text-on-ink/85' : 'text-prose'}`}>
                            {entry.subtitle}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>

      <div className="hidden items-center gap-[14px] border-t border-line bg-panel-soft/45 px-[18px] py-[9px] text-small text-muted sm:flex">
        {[
          ['↑↓', 'Auswählen'],
          ['↵', 'Öffnen'],
          ['Esc', 'Schließen'],
        ].map(([key, label]) => (
          <span key={key} className="flex items-center gap-[6px]">
            <kbd className="value rounded-[6px] bg-canvas px-[6px] py-[1px] text-micro text-ink">{key}</kbd>
            {label}
          </span>
        ))}
      </div>
    </div>
  )
}
