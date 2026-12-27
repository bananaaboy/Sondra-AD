import { useEffect, useMemo, useState } from 'react'
import { useAppStore } from '../../state/appStore'
import { episodeLabel, formatRelativeTime } from '../../lib/format'
import { WEEKDAYS_LONG, type Airing } from '../../lib/calendar'
import { isConcealed } from '../../lib/locked'
import { checkWord, isArchived, isLocked, isMonitored, openSeasons, statusOf, STATUSES, unreadSeries } from '../../lib/series'
import type {
  AniworldLanguagePref,
  BacklogMode,
  EpisodeRecord,
  SavedLinkItem,
  SavedLinkStatus,
  SeasonDownloadRule,
  SeriesOverride,
  VideoFilePref,
} from '../../types'
import { PanelHead } from '../PageHead'
import { SyncNotice } from '../SyncNotice'
import { Button, Card, Dialog, Field, SectionHead, Select, TextInput, Toggle } from '../ui/primitives'
import { BulkRulesDialog, PickBar } from '../watchlist/BulkRules'
import { optionTags, RULE_BACKLOG, RULE_LANGUAGES, RULE_MODES, RULE_QUALITIES } from '../watchlist/ruleOptions'
import { SeriesRow } from '../watchlist/SeriesRow'

const EMPTY_FORM = {
  title: '',
  url: '',
  status: 'watching' as SavedLinkStatus,
  season: 1,
  episode: 1,
  language: 'auto' as AniworldLanguagePref,
}

export function WatchlistPanel() {
  const config = useAppStore((s) => s.config)
  const drive = useAppStore((s) => s.drive)
  const checking = useAppStore((s) => s.checking)
  const merkItems = useAppStore((s) => s.merkItems)
  const episodeIndex = useAppStore((s) => s.episodeIndex)
  const merkMeta = useAppStore((s) => s.merkMeta)
  const merkFocus = useAppStore((s) => s.merkFocus)
  const showLocked = useAppStore((s) => s.showLocked)
  const setShowLocked = useAppStore((s) => s.setShowLocked)
  /** Was gerade lädt, als Text: So zeichnet nicht jeder Fortschritt die ganze Liste neu. */
  const runningKey = useAppStore((s) =>
    JSON.stringify(
      s.queue
        .filter((job) => job.seriesId && (job.status === 'downloading' || job.status === 'uploading'))
        .map(({ seriesId, season, episode }) => ({ seriesId, season, episode })),
    ),
  )

  const syncMerkliste = useAppStore((s) => s.syncMerkliste)
  const checkNow = useAppStore((s) => s.checkNow)
  const upsertSeries = useAppStore((s) => s.upsertSeries)
  const removeSeries = useAppStore((s) => s.removeSeries)
  const setSeriesOverride = useAppStore((s) => s.setSeriesOverride)
  const removeWatchHistory = useAppStore((s) => s.removeWatchHistory)

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'unread' | 'archived' | SavedLinkStatus>('all')
  const [syncing, setSyncing] = useState(false)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  /** Was die letzte Prüfung ergab, ein paar Sekunden lang auf ihrem Knopf; ohne `id` galt sie allen. */
  const [checked, setChecked] = useState<{ id?: string; word: string } | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)

  const [addOpen, setAddOpen] = useState(false)
  const [formItem, setFormItem] = useState<typeof EMPTY_FORM & { id?: string }>(EMPTY_FORM)

  const [overrideTarget, setOverrideTarget] = useState<SavedLinkItem | null>(null)
  /** Angekreuzte Serien, solange mehrere auf einmal angepasst werden. */
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [bulkOpen, setBulkOpen] = useState(false)

  // Die Schnellsuche und der Kalender öffnen hier eine bestimmte Serie oder gleich das Formular.
  useEffect(() => {
    if (!merkFocus) return
    if (merkFocus.query) {
      setSearch(merkFocus.query)
      setStatusFilter('all')
    }
    if (merkFocus.add) {
      setFormItem({ ...EMPTY_FORM, ...merkFocus.add })
      setAddOpen(true)
    }
    // Verbraucht: ein späterer Besuch der Merkliste beginnt wieder mit der ganzen Liste.
    useAppStore.setState({ merkFocus: null })
  }, [merkFocus])

  /** Was von jeder Serie geladen ist, das Archiv eingeschlossen. */
  const filesBySeries = useMemo(() => {
    const map = new Map<string, { loaded: EpisodeRecord[]; archived: number }>()
    const add = (rec: EpisodeRecord, archived: number) => {
      const files = map.get(rec.seriesId) ?? { loaded: [], archived: 0 }
      files.loaded.push(rec)
      files.archived += archived
      map.set(rec.seriesId, files)
    }
    for (const rec of Object.values(episodeIndex.downloaded || {})) add(rec, 0)
    for (const rec of Object.values(episodeIndex.archived || {})) add(rec, 1)
    return map
  }, [episodeIndex])

  /** Was von jeder Serie ungesehen ist und wie viel davon schon da. */
  const openBySeries = useMemo(() => {
    const running: { seriesId: string; season: number; episode: number }[] = JSON.parse(runningKey)
    return new Map(
      merkItems.map((item) => [
        item.id,
        openSeasons(item, filesBySeries.get(item.id)?.loaded ?? [], running.filter((job) => job.seriesId === item.id)),
      ]),
    )
  }, [merkItems, filesBySeries, runningKey])

  const watchHistoryEntries = useMemo(() => {
    const entries: Array<{
      seriesId: string
      seriesTitle: string
      entryId: string
      season: number
      episode: number
      at: number
    }> = []
    for (const item of merkItems) {
      if (isConcealed(item)) continue
      for (const h of item.history || []) {
        entries.push({
          seriesId: item.id,
          seriesTitle: item.title,
          entryId: h.id,
          season: h.season,
          episode: h.episode,
          at: h.at,
        })
      }
    }
    entries.sort((a, b) => b.at - a.at)
    return entries
  }, [merkItems])

  if (!config) return null

  const lockedCount = merkItems.filter(isLocked).length
  const visible = merkItems.filter((item) => !isConcealed(item))
  const unread = new Map(unreadSeries(visible, merkMeta).map(({ id, text }) => [id, text]))
  const filtered = visible.filter((item) => {
    if (statusFilter === 'archived') {
      if (!isArchived(item)) return false
    } else if (statusFilter === 'unread') {
      if (!unread.has(item.id)) return false
    } else if (statusFilter !== 'all' && statusOf(item) !== statusFilter) return false
    const q = search.trim().toLowerCase()
    return !q || item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q)
  })
  const archivedCount = visible.filter(isArchived).length
  // Was inzwischen gesperrt oder gelöscht ist, zählt nicht mehr mit.
  const pickedItems = visible.filter((item) => picked?.has(item.id))
  const allPicked = filtered.length > 0 && filtered.every((item) => picked?.has(item.id))
  const setPickedFor = (items: SavedLinkItem[], on: boolean) =>
    setPicked((now) => {
      const next = new Set(now)
      for (const { id } of items) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  // Nur Status, die vorkommen – acht leere Knöpfe helfen niemandem.
  const filters: { key: typeof statusFilter; label: string }[] = [
    { key: 'all', label: `Alle (${visible.length})` },
    ...STATUSES.map(({ id, label }) => ({ key: id, label, count: visible.filter((item) => statusOf(item) === id).length }))
      .filter(({ key, count }) => statusFilter === key || count > 0)
      .map(({ key, label, count }) => ({ key, label: `${label} (${count})` })),
    ...(archivedCount > 0 || statusFilter === 'archived' ? [{ key: 'archived' as const, label: `Archiviert (${archivedCount})` }] : []),
    ...(unread.size > 0 || statusFilter === 'unread' ? [{ key: 'unread' as const, label: `Nicht lesbar (${unread.size})` }] : []),
  ]

  const openAddDialog = (existing?: SavedLinkItem) => {
    setFormItem(
      existing
        ? {
            id: existing.id,
            title: existing.title,
            url: existing.url,
            status: statusOf(existing),
            season: existing.season ?? 1,
            episode: existing.episode ?? 1,
            language: existing.language || 'auto',
          }
        : EMPTY_FORM,
    )
    setAddOpen(true)
  }

  const handleSaveSeries = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!formItem.url.trim() && !formItem.title.trim()) return
    await upsertSeries({
      ...(formItem.id ? { id: formItem.id } : {}),
      title: formItem.title.trim(),
      url: formItem.url.trim(),
      status: formItem.status,
      // Staffel 0 sind die Filme.
      season: Math.max(0, Math.trunc(formItem.season) || 0),
      episode: Math.max(1, Number(formItem.episode) || 1),
      language: formItem.language,
      checkImmediately: true,
    })
    setAddOpen(false)
  }

  const handleSync = async () => {
    setSyncing(true)
    try {
      await syncMerkliste()
    } finally {
      setSyncing(false)
    }
  }

  const handleCheck = async (id?: string) => {
    setCheckingId(id ?? null)
    try {
      const mine = { id, word: checkWord(await checkNow(id)) }
      setChecked(mine)
      window.setTimeout(() => setChecked((now) => (now === mine ? null : now)), 4000)
    } catch {
      // Eben hat von selbst eine Prüfung begonnen: Was sie findet, erscheint ohnehin.
    } finally {
      setCheckingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-[24px]">
      <PanelHead
        panel="merkliste"
        line="Dieselben Serien wie in Sondra. Kommt dort eine dazu, steht sie kurz darauf auch hier, und neue Folgen lädt Sondra AD von selbst."
        facts={[
          { value: String(merkItems.length), label: merkItems.length === 1 ? 'Serie' : 'Serien' },
          { value: String(merkItems.filter((item) => isMonitored(item, config)).length), label: 'werden überwacht' },
          ...(archivedCount > 0 ? [{ value: String(archivedCount), label: 'in Sondra archiviert' }] : []),
        ]}
        actions={
          <>
            <Button size="sm" onClick={() => openAddDialog()}>
              Serie hinzufügen
            </Button>
            <Button variant="quiet" size="sm" disabled={checking} onClick={() => void handleCheck()}>
              {checking ? 'Prüft …' : checked && !checked.id ? checked.word : 'Alle prüfen'}
            </Button>
            {drive?.connected ? (
              <Button variant="quiet" size="sm" disabled={syncing} onClick={() => void handleSync()}>
                {syncing ? 'Gleicht ab …' : 'Mit Drive abgleichen'}
              </Button>
            ) : null}
            {visible.length > 1 && !picked ? (
              <Button variant="quiet" size="sm" onClick={() => setPicked(new Set())}>
                Mehrere anpassen
              </Button>
            ) : null}
            <Button variant="quiet" size="sm" onClick={() => setHistoryOpen(true)}>
              {watchHistoryEntries.length > 0 ? `Verlauf (${watchHistoryEntries.length})` : 'Verlauf'}
            </Button>
          </>
        }
      />

      <SyncNotice />

      <div className="flex flex-col justify-between gap-[12px] sm:flex-row sm:items-center">
        <div className="flex flex-wrap gap-[6px]">
          {filters.map(({ key, label }) => {
            const active = statusFilter === key
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(key)}
                className={`press rounded-pill px-[12px] py-[6px] text-small font-medium ${
                  active
                    ? 'bg-ink font-semibold text-on-ink'
                    : 'bg-panel-soft text-prose hover:text-ink'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>

        <div className="w-full sm:w-[260px]">
          <TextInput
            placeholder="Serie oder Adresse suchen …"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Card tone="mint" className="flex flex-col items-start gap-[12px] p-[24px]">
          <p className="text-body font-semibold text-ink">
            {merkItems.length === 0 ? 'Noch keine Serien' : 'Keine Serie passt zum gewählten Filter'}
          </p>
          <p className="max-w-[34em] text-small text-prose">
            {merkItems.length === 0
              ? 'Fügen Sie eine Serie per Adresse hinzu (z. B. AniWorld, SerienStream, RSS oder Playlist) oder verbinden Sie Google Drive, um Ihre Serien aus Sondra automatisch zu laden.'
              : 'Passen Sie den Suchbegriff oder den Status-Filter oben an.'}
          </p>
          {merkItems.length === 0 ? (
            <Button size="sm" onClick={() => openAddDialog()}>
              Erste Serie eintragen
            </Button>
          ) : null}
        </Card>
      ) : (
        <ul className="rise-list grid grid-cols-1 gap-x-[48px] min-[1900px]:grid-cols-2">
          {filtered.map((item) => {
            const files = filesBySeries.get(item.id) ?? { loaded: [], archived: 0 }
            return (
              <SeriesRow
                key={item.id}
                item={item}
                config={config}
                open={openBySeries.get(item.id) ?? null}
                loaded={files.loaded.length - files.archived}
                archived={files.archived}
                unread={unread.get(item.id)}
                checkLabel={checkingId === item.id ? 'Prüft …' : checked?.id === item.id ? checked.word : 'Prüfen'}
                checking={checking}
                picked={picked?.has(item.id)}
                onPick={picked ? (on) => setPickedFor([item], on) : undefined}
                onCheck={() => void handleCheck(item.id)}
                onRules={() => setOverrideTarget(item)}
                onEdit={() => openAddDialog(item)}
              />
            )
          })}
        </ul>
      )}

      {picked ? (
        <PickBar
          count={pickedItems.length}
          allPicked={allPicked}
          onAll={() => setPickedFor(filtered, !allPicked)}
          onRules={() => setBulkOpen(true)}
          onDone={() => setPicked(null)}
        />
      ) : null}
      {bulkOpen && pickedItems.length > 0 ? (
        <BulkRulesDialog
          items={pickedItems}
          onClose={() => setBulkOpen(false)}
          onDone={() => {
            setBulkOpen(false)
            setPicked(null)
          }}
        />
      ) : null}

      {lockedCount > 0 ? (
        <div data-locked-series className="flex flex-wrap items-baseline justify-between gap-x-[16px] gap-y-[4px] border-t border-line pt-[12px] text-small">
          <p className="m-0 max-w-[44em] leading-[1.5] text-muted">
            <span className="font-medium text-ink">{lockedCount === 1 ? 'Eine gesperrte Serie' : `${lockedCount} gesperrte Serien`}.</span> Sondra AD lädt wie
            gewohnt, nennt aber nirgends einen Namen. Einblenden geht hier ohne PIN und gilt, bis das Fenster in den Hintergrund rückt.
          </p>
          <button
            type="button"
            onClick={() => setShowLocked(!showLocked)}
            className="press shrink-0 rounded-nav text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
          >
            {showLocked ? 'Ausblenden' : 'Einblenden'}
          </button>
        </div>
      ) : null}

      <Dialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title={formItem.id ? 'Serie bearbeiten' : 'Serie hinzufügen'}
        size="md"
      >
        <form onSubmit={(e) => void handleSaveSeries(e)} className="flex flex-col gap-[16px]">
          <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2">
            <Field
              label="Quell-Adresse (AniWorld, SerienStream, Playlist, RSS)"
              hint="Aus der Adresse liest Sondra AD automatisch alle Staffeln und neuen Episoden."
              className="sm:col-span-2"
            >
              <TextInput
                placeholder="https://aniworld.to/anime/…"
                value={formItem.url}
                onChange={(e) => setFormItem({ ...formItem, url: e.target.value })}
                autoFocus
              />
            </Field>

            <Field label="Titel der Serie" hint="Leer lassen, um den Namen aus der Adresse abzuleiten.">
              <TextInput
                placeholder="z. B. Frieren"
                value={formItem.title}
                onChange={(e) => setFormItem({ ...formItem, title: e.target.value })}
              />
            </Field>

            <Field label="Status" hint={STATUSES.find(({ id }) => id === formItem.status)?.hint}>
              <Select
                value={formItem.status}
                onChange={(e) => setFormItem({ ...formItem, status: e.target.value as SavedLinkStatus })}
              >
                {STATUSES.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Aktuelle Staffel (0 = Filme)">
              <TextInput
                type="number"
                min={0}
                value={formItem.season}
                onChange={(e) => setFormItem({ ...formItem, season: Number(e.target.value) })}
              />
            </Field>

            <Field label="Nächste ungesehene Folge">
              <TextInput
                type="number"
                min={1}
                value={formItem.episode}
                onChange={(e) => setFormItem({ ...formItem, episode: Number(e.target.value) })}
              />
            </Field>

            <Field label="Bevorzugte Sprache dieser Serie" className="sm:col-span-2">
              <Select
                value={formItem.language}
                onChange={(e) => setFormItem({ ...formItem, language: e.target.value as AniworldLanguagePref })}
              >
                <option value="auto">Standard aus Einstellungen übernehmen</option>
                <option value="ger_sub">Deutsch Untertitel (Ger-Sub)</option>
                <option value="ger_dub">Deutsch Synchronisation (Ger-Dub)</option>
                <option value="eng_sub">Englisch Untertitel (Eng-Sub)</option>
              </Select>
            </Field>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-[12px] border-t border-line pt-[16px]">
            {formItem.id ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  const id = formItem.id!
                  setAddOpen(false)
                  void removeSeries(id)
                }}
              >
                Serie entfernen
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-[10px]">
              <Button type="button" variant="quiet" size="sm" onClick={() => setAddOpen(false)}>
                Abbrechen
              </Button>
              <Button type="submit" size="sm">
                Speichern & prüfen
              </Button>
            </div>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title="Zuletzt geschaut (Verlauf)"
        size="md"
      >
        <div className="flex flex-col gap-[16px]">
          {watchHistoryEntries.length === 0 ? (
            <p className="py-[12px] text-small text-muted">
              Noch keine geschauten Folgen im Verlauf hinterlegt.
            </p>
          ) : (
            <ul className="flex max-h-[380px] flex-col overflow-y-auto pr-[4px]">
              {watchHistoryEntries.map((entry) => (
                <li
                  key={`${entry.seriesId}-${entry.entryId}`}
                  className="flex items-baseline justify-between gap-[12px] border-t border-line py-[10px] first:border-t-0"
                >
                  <div className="flex min-w-0 flex-col gap-[2px]">
                    <span className="truncate text-small font-semibold text-ink">
                      {entry.seriesTitle} · {episodeLabel(entry.season, entry.episode)}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-[10px]">
                    <span className="value text-micro text-muted">{formatRelativeTime(entry.at)}</span>
                    <button
                      type="button"
                      onClick={() =>
                        void removeWatchHistory({
                          seriesId: entry.seriesId,
                          entryId: entry.entryId,
                        })
                      }
                      className="press text-micro text-muted hover:text-ink"
                    >
                      Löschen
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-between gap-[10px] border-t border-line pt-[14px]">
            {watchHistoryEntries.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void removeWatchHistory({ clearAll: true })}
              >
                Verlauf leeren
              </Button>
            ) : (
              <span />
            )}
            <Button variant="quiet" size="sm" onClick={() => setHistoryOpen(false)}>
              Schließen
            </Button>
          </div>
        </div>
      </Dialog>

      {overrideTarget ? (
        <SeriesOverrideDialog
          item={overrideTarget}
          current={config.seriesOverrides?.[overrideTarget.id]}
          onClose={() => setOverrideTarget(null)}
          onSave={async (next) => {
            await setSeriesOverride(overrideTarget.id, next)
            setOverrideTarget(null)
          }}
        />
      ) : null}
    </div>
  )
}

function SeriesOverrideDialog({
  item,
  current,
  onClose,
  onSave,
}: {
  item: SavedLinkItem
  current: SeriesOverride | undefined
  onClose: () => void
  onSave: (override: SeriesOverride | null) => Promise<void>
}) {
  const config = useAppStore((s) => s.config)
  /** Ohne eigenen Schalter entscheidet der Status der Serie. */
  const [wasOn] = useState(() => Boolean(config) && isMonitored(item, config!))
  const [enabled, setEnabled] = useState(wasOn)
  const [language, setLanguage] = useState<AniworldLanguagePref | ''>(current?.language ?? '')
  const [mode, setMode] = useState<'video' | 'audio' | ''>(current?.mode ?? '')
  const [videoPref, setVideoPref] = useState<VideoFilePref | ''>(current?.videoPref ?? '')
  const [backlogMode, setBacklogMode] = useState<BacklogMode | ''>(current?.backlogMode ?? '')
  const [lookaheadLimit, setLookaheadLimit] = useState<string>(
    typeof current?.lookaheadLimit === 'number' ? String(current.lookaheadLimit) : '',
  )
  const [maxStorageGb, setMaxStorageGb] = useState<string>(
    typeof current?.maxStorageGb === 'number' && current.maxStorageGb > 0 ? String(current.maxStorageGb) : '',
  )
  const currentAiring = useAppStore((s) => s.calendar.airing[item.id])
  const setSeriesAiring = useAppStore((s) => s.setSeriesAiring)
  const [airWeekday, setAirWeekday] = useState<string>(currentAiring?.weekday === undefined ? '' : String(currentAiring.weekday))

  const discoveredNumbers = (() => {
    const nums = new Set<number>()
    for (const s of item.seasons || []) {
      if (s.number >= 0) nums.add(s.number)
    }
    const maxS = Math.max(item.onlineAvailable?.maxSeason || 0, item.season || 1, 1)
    for (let i = 1; i <= maxS; i += 1) nums.add(i)
    if (item.season === 0) nums.add(0)
    for (const key of Object.keys(current?.seasonRules || {})) {
      const n = Number(key)
      if (Number.isFinite(n) && n >= 0) nums.add(n)
    }
    return [...nums].sort((a, b) => a - b)
  })()

  const hasRegularSeason = discoveredNumbers.some((n) => n > 0)
  const [seasonNumbers, setSeasonNumbers] = useState<number[]>(discoveredNumbers)
  const [seasonRules, setSeasonRules] = useState<Record<string, SeasonDownloadRule>>(() => {
    const init: Record<string, SeasonDownloadRule> = {}
    for (const n of discoveredNumbers) {
      const existing = current?.seasonRules?.[String(n)]
      const defaultEnabled = n === 0 ? item.season === 0 || !hasRegularSeason : true
      init[String(n)] = existing
        ? {
            enabled: existing.enabled !== false,
            fromEpisode: existing.fromEpisode ?? null,
            toEpisode: existing.toEpisode ?? null,
            maxEpisodes: existing.maxEpisodes ?? null,
          }
        : { enabled: defaultEnabled, fromEpisode: null, toEpisode: null, maxEpisodes: null }
    }
    return init
  })

  const seasonEpisodeCounts = new Map<number, number | null>()
  for (const s of item.seasons || []) {
    seasonEpisodeCounts.set(s.number, s.episodes)
  }

  const updateSeasonRule = (seasonNum: number, patch: Partial<SeasonDownloadRule>) => {
    const key = String(seasonNum)
    setSeasonRules((prev) => ({
      ...prev,
      [key]: {
        ...(prev[key] || { enabled: true, fromEpisode: null, toEpisode: null, maxEpisodes: null }),
        ...patch,
      },
    }))
  }

  const setAllSeasonsEnabled = (flag: boolean) => {
    setSeasonRules((prev) => {
      const next: Record<string, SeasonDownloadRule> = {}
      for (const n of seasonNumbers) {
        const key = String(n)
        next[key] = { ...(prev[key] || { fromEpisode: null, toEpisode: null, maxEpisodes: null }), enabled: flag }
      }
      return next
    })
  }

  const addNextSeason = () => {
    const nextNum = seasonNumbers.length > 0 ? Math.max(...seasonNumbers) + 1 : 1
    setSeasonNumbers((prev) => [...prev, nextNum])
    setSeasonRules((prev) => ({
      ...prev,
      [String(nextNum)]: { enabled: true, fromEpisode: null, toEpisode: null, maxEpisodes: null },
    }))
  }

  const handleApply = () => {
    const cleanedRules: Record<string, SeasonDownloadRule> = {}
    let hasCustomSeasonRule = false
    for (const n of seasonNumbers) {
      const r = seasonRules[String(n)]
      if (!r) continue
      const fromEpisode = typeof r.fromEpisode === 'number' && r.fromEpisode > 0 ? r.fromEpisode : null
      const toEpisode = typeof r.toEpisode === 'number' && r.toEpisode > 0 ? r.toEpisode : null
      const maxEpisodes = typeof r.maxEpisodes === 'number' && r.maxEpisodes > 0 ? r.maxEpisodes : null
      const defaultEnabled = n === 0 ? item.season === 0 || !hasRegularSeason : true
      if (r.enabled !== defaultEnabled || fromEpisode || toEpisode || maxEpisodes) {
        hasCustomSeasonRule = true
      }
      cleanedRules[String(n)] = {
        enabled: r.enabled,
        ...(fromEpisode ? { fromEpisode } : {}),
        ...(toEpisode ? { toEpisode } : {}),
        ...(maxEpisodes ? { maxEpisodes } : {}),
      }
    }

    const weekday = airWeekday === '' ? undefined : Number(airWeekday)
    if (weekday !== currentAiring?.weekday) {
      // Ohne Sendetag bleibt eine eingetragene Pause stehen; ist auch die nicht da, fällt der Eintrag weg.
      const next: Airing = { ...currentAiring, weekday }
      const dated = next.from || next.until || next.returnDate
      void setSeriesAiring(item.id, weekday !== undefined || dated ? next : null).catch(() => {})
    }

    const next: SeriesOverride = {
      ...(typeof current?.enabled === 'boolean' || enabled !== wasOn ? { enabled } : {}),
      ...(language ? { language } : {}),
      ...(mode ? { mode } : {}),
      ...(videoPref ? { videoPref } : {}),
      ...(backlogMode ? { backlogMode } : {}),
      ...(lookaheadLimit.trim() !== '' ? { lookaheadLimit: Math.max(0, Number(lookaheadLimit) || 0) } : {}),
      ...(maxStorageGb.trim() !== '' ? { maxStorageGb: Math.max(0, Number(maxStorageGb) || 0) } : {}),
      ...(hasCustomSeasonRule ? { seasonRules: cleanedRules } : {}),
    }
    void onSave(Object.keys(next).length > 0 ? next : null)
  }

  return (
    <Dialog open onClose={onClose} title={`Regeln: ${item.title}`} size="lg">
      <div className="flex flex-col gap-[18px]">
        <Toggle
          label="Serie automatisch überwachen und herunterladen"
          checked={enabled}
          onChange={setEnabled}
        />

        <div className="flex flex-col gap-[10px] border-t border-line pt-[14px]">
          <div className="flex flex-wrap items-center justify-between gap-[8px]">
            <div>
              <SectionHead rule={false}>Staffel-spezifische Downloads</SectionHead>
              <p className="text-micro text-muted">
                Legen Sie für jede Staffel fest, ob sie geladen werden darf, ab/bis welcher Folge und wie viele Folgen maximal.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-[6px]">
              <Button type="button" variant="ghost" size="sm" onClick={() => setAllSeasonsEnabled(true)}>
                Alle an
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setAllSeasonsEnabled(false)}>
                Alle aus
              </Button>
              <Button type="button" variant="quiet" size="sm" onClick={addNextSeason}>
                + Staffel
              </Button>
            </div>
          </div>

          <div className="divide-y divide-line rounded-card bg-panel-soft/60 px-[12px] ring-1 ring-inset ring-line">
            {seasonNumbers.map((num) => {
              const r = seasonRules[String(num)] || { enabled: num > 0 }
              const epCount = seasonEpisodeCounts.get(num)
              return (
                <div
                  key={num}
                  className="grid grid-cols-1 items-center gap-[10px] py-[10px] sm:grid-cols-[150px_1fr_1fr_1fr]"
                >
                  <div className="flex items-center gap-[8px]">
                    <Toggle
                      label={num === 0 ? 'Filme' : `Staffel ${num}`}
                      hint={
                        typeof epCount === 'number'
                          ? `${epCount} ${num === 0 ? (epCount === 1 ? 'Film' : 'Filme') : 'Folgen'}`
                          : undefined
                      }
                      checked={r.enabled !== false}
                      onChange={(val) => updateSeasonRule(num, { enabled: val })}
                    />
                  </div>

                  <label className="flex flex-col gap-[2px]">
                    <span className="text-micro text-muted">Ab Folge</span>
                    <TextInput
                      type="number"
                      min={1}
                      disabled={!r.enabled}
                      placeholder="1"
                      value={r.fromEpisode ?? ''}
                      onChange={(e) =>
                        updateSeasonRule(num, {
                          fromEpisode: e.target.value.trim() ? Math.max(1, Number(e.target.value) || 1) : null,
                        })
                      }
                    />
                  </label>

                  <label className="flex flex-col gap-[2px]">
                    <span className="text-micro text-muted">Bis Folge</span>
                    <TextInput
                      type="number"
                      min={1}
                      disabled={!r.enabled}
                      placeholder={typeof epCount === 'number' ? String(epCount) : 'alle'}
                      value={r.toEpisode ?? ''}
                      onChange={(e) =>
                        updateSeasonRule(num, {
                          toEpisode: e.target.value.trim() ? Math.max(1, Number(e.target.value) || 1) : null,
                        })
                      }
                    />
                  </label>

                  <label className="flex flex-col gap-[2px]">
                    <span className="text-micro text-muted">Max. Folgen</span>
                    <TextInput
                      type="number"
                      min={0}
                      disabled={!r.enabled}
                      placeholder="unbegrenzt"
                      value={r.maxEpisodes ?? ''}
                      onChange={(e) =>
                        updateSeasonRule(num, {
                          maxEpisodes: e.target.value.trim() ? Math.max(0, Number(e.target.value) || 0) : null,
                        })
                      }
                    />
                  </label>
                </div>
              )
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-[14px] border-t border-line pt-[14px] sm:grid-cols-2">
          <Field label="Wunschsprache">
            <Select value={language} onChange={(e) => setLanguage(e.target.value as AniworldLanguagePref | '')}>
              <option value="">Globale Einstellung nutzen</option>
              {optionTags(RULE_LANGUAGES)}
            </Select>
          </Field>

          <Field label="Modus">
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'video' | 'audio' | '')}>
              <option value="">Globale Einstellung nutzen</option>
              {optionTags(RULE_MODES)}
            </Select>
          </Field>

          <Field label="Videoqualität">
            <Select value={videoPref} onChange={(e) => setVideoPref(e.target.value as VideoFilePref | '')}>
              <option value="">Globale Einstellung nutzen</option>
              {optionTags(RULE_QUALITIES)}
            </Select>
          </Field>

          <Field label="Umfang beim Nachladen">
            <Select value={backlogMode} onChange={(e) => setBacklogMode(e.target.value as BacklogMode | '')}>
              <option value="">Globale Einstellung nutzen</option>
              {optionTags(RULE_BACKLOG)}
            </Select>
          </Field>

          <Field
            label="Vorrats-Limit insgesamt (0 = unbegrenzt)"
            hint="Begrenzt vorgeladene ungesehene Folgen."
          >
            <TextInput
              type="number"
              min={0}
              placeholder="Globale Vorgabe"
              value={lookaheadLimit}
              onChange={(e) => setLookaheadLimit(e.target.value)}
            />
          </Field>

          <Field
            label="Speicherbudget (GB, 0 = unbegrenzt)"
            hint="Pausiert neue Folgen dieser Serie ab diesem Limit."
          >
            <TextInput
              type="number"
              min={0}
              step={0.5}
              placeholder="Unbegrenzt"
              value={maxStorageGb}
              onChange={(e) => setMaxStorageGb(e.target.value)}
            />
          </Field>

          <Field
            label="Sendetag (Kalender)"
            hint="Die Serie erscheint jede Woche an diesem Tag im Kalender, solange sie aktiv ist. Uhrzeit, Erinnerung und Pausen stellen Sie im Kalender ein."
            className="sm:col-span-2"
          >
            <Select value={airWeekday} onChange={(e) => setAirWeekday(e.target.value)}>
              <option value="">Keiner</option>
              {WEEKDAYS_LONG.map((name, index) => (
                <option key={name} value={index}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-[12px] border-t border-line pt-[16px]">
          {current ? (
            <Button variant="ghost" size="sm" onClick={() => void onSave(null)}>
              Auf Standard zurücksetzen
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-[10px]">
            <Button variant="quiet" size="sm" onClick={onClose}>
              Abbrechen
            </Button>
            <Button size="sm" onClick={handleApply}>
              Regeln übernehmen
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
