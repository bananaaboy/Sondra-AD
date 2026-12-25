/** Release-Kalender: einbinden und anpassen, dazu das Fenster zu einem einzelnen Termin – wie in Sondra 1.3.11. */
import { useEffect, useMemo, useState } from 'react'

import { FEED_PRESETS } from '../../../shared/releaseFeeds.mjs'
import { aniworldSeriesPath } from '../../../shared/merklisteMerge.mjs'
import { dayLong } from '../../lib/calendar'
import { isConcealed } from '../../lib/locked'
import { progressText, type EpisodeProgress } from '../../lib/upcoming'
import { useAppStore } from '../../state/appStore'
import type { FeedFields, FeedMode, ReleaseEntry, ReleaseFeed, ReleasePreview } from '../../types'
import { ShapeMark } from '../ShapeArt'
import { Button, Choice, Dialog, Field, ManyChoice, Problem, TextInput } from '../ui/primitives'

const PRESET_HINTS: Record<string, string> = {
  AniWorld: 'Anime-Releases (DE, Ger-Sub, Eng-Sub)',
  SerienStream: 'Serien-Releases (DE, EN)',
  AniList: 'Japanische Ausstrahlungszeiten',
  LiveChart: 'Internationaler Anime-Sendeplan',
}
const LANGUAGES = [
  { id: 'ger_dub', label: 'Deutsch' },
  { id: 'ger_sub', label: 'Deutsch Sub' },
  { id: 'eng_sub', label: 'Englisch Sub' },
]
const FIELDS: { id: keyof FeedFields; label: string }[] = [
  { id: 'time', label: 'Uhrzeit' },
  { id: 'episode', label: 'Staffel & Folge' },
  { id: 'language', label: 'Sprache' },
  { id: 'link', label: 'Link zur Folge' },
]
const ALL_FIELDS: FeedFields = { time: true, episode: true, language: true, link: true }

/** „Merkliste“, „Alle“ oder „3 gewählt“. */
export const feedModeLabel = (feed: Pick<ReleaseFeed, 'mode' | 'selectedSeries'>) =>
  feed.mode === 'merkliste' ? 'Merkliste' : feed.mode === 'all' ? 'Alle' : `${feed.selectedSeries.length} gewählt`

const toggled = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value])

/** Einzelne Serien einer Quelle auswählen. */
function SeriesPicker({ series, selected, onChange }: { series: ReleasePreview['series']; selected: string[]; onChange: (next: string[]) => void }) {
  const [query, setQuery] = useState('')
  const shown = series.filter((entry) => entry.title.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div className="flex flex-col gap-[10px] rounded-card bg-panel-soft p-[12px]">
      <div className="flex flex-wrap items-center gap-[8px]">
        <TextInput aria-label="Serien durchsuchen" placeholder="Serien filtern …" value={query} onChange={(e) => setQuery(e.target.value)} className="min-w-[160px] flex-1" />
        <Button type="button" size="sm" variant="quiet" onClick={() => onChange(series.map((entry) => entry.key))}>
          Alle
        </Button>
        <Button type="button" size="sm" variant="quiet" onClick={() => onChange(series.filter((entry) => entry.onMerkliste).map((entry) => entry.key))}>
          Aus Merkliste
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange([])}>
          Keine
        </Button>
      </div>
      <div className="grid max-h-[230px] grid-cols-1 gap-[2px] overflow-y-auto pr-[4px] sm:grid-cols-2">
        {shown.map((entry) => (
          <label key={entry.key} className="flex min-w-0 cursor-pointer items-center gap-[10px] rounded-nav px-[8px] py-[6px] text-small text-prose hover:bg-panel-mid">
            <input type="checkbox" checked={selected.includes(entry.key)} onChange={() => onChange(toggled(selected, entry.key))} className="size-[15px] shrink-0" />
            <span className="min-w-0 flex-1 truncate text-ink">{entry.title}</span>
            <span className="value shrink-0 text-micro text-muted">{entry.count}</span>
          </label>
        ))}
      </div>
      {shown.length === 0 ? <p className="m-0 px-[8px] text-small text-muted">Keine passende Serie gefunden.</p> : null}
    </div>
  )
}

/** Einbinden oder anpassen. `feed`: `null` fügt eine Quelle hinzu, `undefined` heisst geschlossen. */
export function ReleaseFeedDialog({ feed, onClose }: { feed: ReleaseFeed | null | undefined; onClose: () => void }) {
  return (
    <Dialog open={feed !== undefined} onClose={onClose} title={feed ? `${feed.label} anpassen` : 'Release-Kalender einbinden'} size="md">
      {feed !== undefined ? <FeedForm key={feed?.id ?? 'neu'} feed={feed} onClose={onClose} /> : null}
    </Dialog>
  )
}

function FeedForm({ feed, onClose }: { feed: ReleaseFeed | null; onClose: () => void }) {
  const previewReleases = useAppStore((s) => s.previewReleases)
  const saveReleaseFeed = useAppStore((s) => s.saveReleaseFeed)
  const deleteReleaseFeed = useAppStore((s) => s.deleteReleaseFeed)

  const [url, setUrl] = useState(feed?.url ?? '')
  const [preview, setPreview] = useState<ReleasePreview | null>(null)
  const [label, setLabel] = useState(feed?.label ?? '')
  const [mode, setMode] = useState<FeedMode>(feed?.mode ?? 'merkliste')
  const [selected, setSelected] = useState<string[]>(feed?.selectedSeries ?? [])
  const [languages, setLanguages] = useState<string[]>(feed?.languages ?? [])
  const [fields, setFields] = useState<FeedFields>(feed?.fields ?? ALL_FIELDS)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)

  const load = async (address: string) => {
    setUrl(address)
    setBusy(true)
    setProblem(null)
    try {
      const found = await previewReleases(address)
      setPreview(found)
      if (!feed) {
        setLabel(found.label)
        setSelected(found.series.filter((entry) => entry.onMerkliste).map((entry) => entry.key))
      }
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  // Beim Anpassen fehlt nur noch, welche Serien die Quelle gerade nennt.
  useEffect(() => {
    if (feed) void load(feed.url)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const offered = useMemo(() => {
    const codes = new Set([...(preview?.series.flatMap((entry) => entry.languages) ?? []), ...languages])
    return LANGUAGES.filter((entry) => codes.has(entry.id))
  }, [preview, languages])
  const mine = preview?.series.filter((entry) => entry.onMerkliste).length ?? 0

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
      onClose()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  const save = () => {
    if (mode === 'selected' && selected.length === 0) return setProblem('Wählen Sie mindestens eine Serie aus oder wechseln Sie auf „Nur meine Merkliste“ oder „Alle“.')
    const source = preview ?? feed
    if (!source) return
    void run(() =>
      saveReleaseFeed({
        // Felder einer neueren Sondra-App reisen mit.
        ...feed,
        url: source.url,
        provider: source.provider,
        label: label.trim() || source.label,
        mode,
        selectedSeries: selected,
        languages,
        fields,
        enabled: true,
      }),
    )
  }

  return (
    <div className="flex flex-col gap-[20px]">
      {!feed && !preview ? (
        <>
          <p className="m-0 max-w-[40em] text-small leading-[1.55] text-prose">
            Der Sendeplan einer Seite erscheint in Ihrem Kalender und bleibt von selbst aktuell. Kommt eine Folge Ihrer Merkliste, sieht Sondra AD genau dann nach.
          </p>
          <div className="flex flex-col gap-[8px]">
            <span className="text-small text-prose">Direkt wählen:</span>
            <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
              {FEED_PRESETS.map((preset) => (
                <button
                  key={preset.url}
                  type="button"
                  disabled={busy}
                  onClick={() => void load(preset.url)}
                  className="press flex items-center gap-[12px] rounded-card bg-panel-soft px-[14px] py-[11px] text-left hover:bg-panel-mid disabled:opacity-50"
                >
                  <ShapeMark shape="clover" tint="bg-accent" className="size-[12px]" />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-small font-semibold text-ink">{preset.label}</span>
                    <span className="truncate text-small text-prose">{PRESET_HINTS[preset.label]}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
          <form
            className="flex flex-col gap-[8px] sm:flex-row sm:items-end"
            onSubmit={(event) => {
              event.preventDefault()
              void load(url)
            }}
          >
            <Field label="Oder die Adresse eines Release-Kalenders (auch .ics)" className="min-w-0 flex-1">
              <TextInput inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://aniworld.to/animekalender" value={url} onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Button type="submit" size="sm" disabled={busy || !url.trim()}>
              {busy ? 'Lädt …' : 'Laden'}
            </Button>
          </form>
        </>
      ) : (
        <>
          <Field
            label="Bezeichnung im Kalender"
            hint={
              preview ? (
                <span aria-live="polite">
                  {preview.count} Einträge aus {preview.series.length} Serien gefunden, {mine === 0 ? 'keine' : mine} davon auf Ihrer Merkliste.
                </span>
              ) : busy ? (
                'Liest den Kalender …'
              ) : undefined
            }
          >
            <TextInput autoComplete="off" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
          </Field>

          <Choice
            label="Welche Serien sollen erscheinen?"
            value={mode}
            options={[
              { value: 'merkliste', label: 'Nur meine Merkliste' },
              { value: 'selected', label: 'Auswahl' },
              { value: 'all', label: 'Alle' },
            ]}
            onChange={(next) => {
              setMode(next)
              setProblem(null)
            }}
          />
          {mode === 'merkliste' && preview && mine === 0 ? (
            <p className="m-0 text-small text-muted">Gerade ist keine Ihrer Serien dabei. Sobald eine dabei ist, erscheint sie von selbst.</p>
          ) : null}
          {mode === 'selected' && preview ? <SeriesPicker series={preview.series} selected={selected} onChange={setSelected} /> : null}

          {offered.length > 0 ? (
            <ManyChoice label="Sprachen" hint="(leer = alle)" options={offered} on={(id) => languages.includes(id)} onToggle={(id) => setLanguages(toggled(languages, id))} />
          ) : null}
          <ManyChoice label="Welche Daten im Kalender anzeigen?" options={FIELDS} on={(id) => fields[id]} onToggle={(id) => setFields({ ...fields, [id]: !fields[id] })} />
        </>
      )}

      {problem ? <Problem>{problem}</Problem> : null}

      {feed || preview ? (
        <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[8px]">
          <Button type="button" disabled={busy && !feed} onClick={save}>
            {feed ? 'Änderungen speichern' : 'In den Kalender übernehmen'}
          </Button>
          <Button type="button" variant="quiet" onClick={onClose}>
            Abbrechen
          </Button>
          {feed ? (
            <Button type="button" variant="ghost" onClick={() => (confirmRemove ? void run(() => deleteReleaseFeed(feed.id)) : setConfirmRemove(true))}>
              {confirmRemove ? 'Wirklich entfernen?' : 'Quelle entfernen'}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Eine Adresse, die Sondra AD selbst laden kann – die Seite einer Folge, nicht ein Eintrag bei AniList oder LiveChart. */
const isLoadable = (url: string) => /\/(?:staffel-\d+\/episode|filme\/film)-\d+/i.test(url) && aniworldSeriesPath(url) !== null

/** Ein Termin: wann, was, woher – und was man damit machen kann. */
export function ReleaseEntryDialog({
  entry,
  progress,
  onClose,
  onEditFeed,
}: {
  entry: ReleaseEntry | null
  /** Nur bei Serien, die Sondra AD von selbst lädt. */
  progress: EpisodeProgress | null
  onClose: () => void
  onEditFeed: (feed: ReleaseFeed) => void
}) {
  const feed = useAppStore((s) => s.releases.feeds.find((candidate) => candidate.id === entry?.feedId))
  const item = useAppStore((s) => s.merkItems.find((candidate) => candidate.id === entry?.seriesId))
  const addQueueUrl = useAppStore((s) => s.addQueueUrl)
  const checkNow = useAppStore((s) => s.checkNow)
  const upsertSeries = useAppStore((s) => s.upsertSeries)
  const openMerkliste = useAppStore((s) => s.openMerkliste)
  const setPanel = useAppStore((s) => s.setPanel)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    setBusy(false)
    setProblem(null)
  }, [entry])

  if (!entry || !feed) {
    return (
      <Dialog open={false} onClose={onClose} title="Release" size="md">
        {null}
      </Dialog>
    )
  }

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setProblem(null)
    try {
      await work()
      onClose()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }
  const addToMerkliste = () => {
    if (!aniworldSeriesPath(entry.seriesUrl || entry.url)) {
      // AniList und LiveChart nennen nur den Titel: Die Adresse zum Laden fehlt noch.
      onClose()
      openMerkliste({ add: { title: entry.title, status: 'ongoing' } })
      return
    }
    void run(() =>
      upsertSeries({
        title: entry.title,
        url: entry.seriesUrl || entry.url,
        ...(entry.coverUrl ? { cover: entry.coverUrl } : {}),
        status: 'ongoing',
        season: entry.season ?? 1,
        episode: entry.episode ?? 1,
      }),
    )
  }

  const state = progress ? progressText(progress, Date.now()) : ''
  const isOut = entry.released || new Date(`${entry.date}T${entry.time || '00:00'}`).getTime() <= Date.now()
  const missing = isOut && !(progress && ['loaded', 'loading', 'waiting'].includes(progress.state))

  return (
    <Dialog open onClose={onClose} title={entry.title} size="md">
      <div className="flex flex-col gap-[18px]">
        <div className="flex flex-col gap-[2px]">
          <p className="m-0 text-body font-semibold text-ink">
            {dayLong(entry.date)}
            {entry.time ? `, ${entry.time} Uhr` : ''}
          </p>
          <p className="m-0 text-small text-prose">{[entry.sub, state].filter(Boolean).join(' · ')}</p>
          <p className="m-0 text-small text-muted">Quelle: {feed.label}</p>
        </div>

        {problem ? <Problem>{problem}</Problem> : null}

        <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[8px]">
          {missing && isLoadable(entry.url) ? (
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await addQueueUrl(entry.url)
                  setPanel('warteschlange')
                })
              }
            >
              In die Warteschlange
            </Button>
          ) : missing && item ? (
            <Button disabled={busy} onClick={() => void run(() => checkNow(item.id))}>
              {busy ? 'Sieht nach …' : 'Jetzt nachsehen'}
            </Button>
          ) : null}
          {item ? (
            isConcealed(item) ? null : (
              <Button
                variant="quiet"
                onClick={() => {
                  onClose()
                  openMerkliste({ query: item.title })
                }}
              >
                Zur Serie in der Merkliste
              </Button>
            )
          ) : (
            <Button variant="quiet" disabled={busy} onClick={addToMerkliste}>
              Auf die Merkliste
            </Button>
          )}
          {feed.fields.link && (entry.url || entry.seriesUrl) ? (
            <a
              href={entry.url || entry.seriesUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="press rounded-nav px-[8px] py-[8px] text-small font-medium text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
            >
              Beim Anbieter öffnen
            </a>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onClose()
              onEditFeed(feed)
            }}
          >
            Quelle anpassen
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
