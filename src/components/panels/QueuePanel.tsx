import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAppStore } from '../../state/appStore'
import { episodeLabel, formatBytes, formatRelativeTime } from '../../lib/format'
import { addedLine, canSwitchHoster, jobLine, jobMark, orderJobs, placeOf } from '../../lib/jobs'
import type { EpisodeRecord, QueueJob } from '../../types'
import { PanelHead } from '../PageHead'
import { SeasonChooser } from '../queue/SeasonChooser'
import { Button, Card, Notice, Progress, RowMark, SectionHead, Select, SourceTitle, TextInput } from '../ui/primitives'

type QueueFilter = 'all' | 'active' | 'retry' | 'completed'

/** So viele Zeilen stehen zuerst da: Eine ganze Serie kann über tausend Folgen haben. */
const FIRST_ROWS = 60

export function QueuePanel() {
  const config = useAppStore((s) => s.config)
  const queue = useAppStore((s) => s.queue)
  const episodeIndex = useAppStore((s) => s.episodeIndex)
  const merkItems = useAppStore((s) => s.merkItems)
  const addQueueUrl = useAppStore((s) => s.addQueueUrl)
  const seriesOffer = useAppStore((s) => s.seriesOffer)
  const toggleEngine = useAppStore((s) => s.toggleEngine)
  const retryJob = useAppStore((s) => s.retryJob)
  const retryAllFailed = useAppStore((s) => s.retryAllFailed)
  const cancelJob = useAppStore((s) => s.cancelJob)
  const cancelAllJobs = useAppStore((s) => s.cancelAllJobs)
  const removeJob = useAppStore((s) => s.removeJob)
  const removeHistoryEntry = useAppStore((s) => s.removeHistoryEntry)
  const clearDownloadHistory = useAppStore((s) => s.clearDownloadHistory)
  const shutdownAfterQueue = useAppStore((s) => Boolean(s.config?.shutdownAfterQueue || s.shutdownState?.shutdownAfterQueue))
  const setShutdownAfterQueue = useAppStore((s) => s.setShutdownAfterQueue)

  const [manualUrl, setManualUrl] = useState('')
  const [adding, setAdding] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [filter, setFilter] = useState<QueueFilter>('all')
  const [rows, setRows] = useState(FIRST_ROWS)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 3000)
    return () => clearInterval(t)
  }, [])

  const handleAddUrl = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!manualUrl.trim()) return
    setAdding(true)
    setFeedback(null)
    try {
      const result = await addQueueUrl(manualUrl.trim())
      setManualUrl('')
      if (!result.choose) setFeedback(addedLine(result))
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setAdding(false)
    }
  }

  const seriesTitleMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const item of merkItems) m.set(item.id, item.title)
    return m
  }, [merkItems])

  const standaloneHistory = useMemo(() => {
    const coveredKeys = new Set<string>()
    for (const job of queue) {
      if (job.seriesId && (job.status === 'completed' || job.status === 'cancelled')) {
        coveredKeys.add(`${job.seriesId}::S${job.season}E${job.episode}`)
      }
    }
    const list: Array<{ key: string; rec: EpisodeRecord; title: string }> = []
    for (const [key, rec] of Object.entries(episodeIndex.downloaded || {})) {
      if (rec.hidden || coveredKeys.has(key)) continue
      const sTitle = seriesTitleMap.get(rec.seriesId) || rec.fileName?.replace(/\s*-\s*S\d+E\d+.*$/i, '') || 'Serie'
      list.push({
        key,
        rec,
        title: rec.fileName || `${sTitle} · ${episodeLabel(rec.season, rec.episode)}`,
      })
    }
    list.sort((a, b) => (b.rec.at || 0) - (a.rec.at || 0))
    return list
  }, [episodeIndex.downloaded, queue, seriesTitleMap])

  const ordered = useMemo(() => orderJobs(queue), [queue])
  const visible = ordered.filter((job) => {
    if (filter === 'active') return job.status === 'downloading' || job.status === 'uploading' || job.status === 'queued'
    if (filter === 'retry') return job.status === 'retrying' || job.status === 'failed' || job.status === 'waiting_language'
    if (filter === 'completed') return job.status === 'completed' || job.status === 'cancelled'
    return true
  })

  const showStandaloneInView = filter === 'completed' || filter === 'all'
  const standaloneVisible = showStandaloneInView ? standaloneHistory : []
  const hidden = Math.max(0, visible.length + standaloneVisible.length - rows)

  const running = queue.filter((q) => q.status === 'downloading' || q.status === 'uploading').length
  const waitingAutoCount = queue.filter((q) => q.status === 'queued').length
  const cancellableCount = queue.filter(
    (q) =>
      q.status === 'downloading' ||
      q.status === 'uploading' ||
      q.status === 'queued' ||
      q.status === 'retrying' ||
      q.status === 'waiting_language',
  ).length
  const troubledCount = queue.filter((q) => q.status === 'retrying' || q.status === 'failed' || q.status === 'waiting_language').length
  const retryCount = troubledCount + queue.filter((q) => q.status === 'cancelled').length
  const completedCount = queue.filter((q) => q.status === 'completed' || q.status === 'cancelled').length
  const historyCount = completedCount + standaloneHistory.length

  const handleRemoveJob = (job: QueueJob) => {
    if (job.status === 'completed' && job.seriesId) {
      void removeHistoryEntry({
        jobId: job.id,
        key: `${job.seriesId}::S${job.season}E${job.episode}`,
      })
    } else {
      void removeJob(job.id)
    }
  }

  return (
    <div className="flex flex-col gap-[24px]">
      <PanelHead
        panel="warteschlange"
        line="Alles, was Sondra AD lädt, von selbst oder von Ihnen eingereiht. Fällt ein Hoster aus, nimmt es den nächsten."
        facts={[
          { value: String(running), label: running === 1 ? 'läuft' : 'laufen' },
          { value: String(waitingAutoCount), label: 'eingereiht' },
          { value: String(historyCount), label: 'im Verlauf' },
        ]}
        actions={
          <Button
            variant={shutdownAfterQueue ? 'primary' : 'quiet'}
            size="sm"
            aria-pressed={shutdownAfterQueue}
            onClick={() => void setShutdownAfterQueue(!shutdownAfterQueue)}
          >
            {shutdownAfterQueue ? 'Danach herunterfahren: An' : 'Danach herunterfahren'}
          </Button>
        }
      />

      {config && !config.enabled && waitingAutoCount > 0 ? (
        <Notice tone="warn" title="Hintergrund-Überwachung ist pausiert">
          <div className="flex flex-wrap items-center justify-between gap-[10px]">
            <span>
              Automatisch eingereihte Folgen warten derzeit in der Schlange. Manuell eingereihte Adressen starten sofort.
            </span>
            <Button size="sm" variant="quiet" onClick={() => void toggleEngine(true)}>
              Jetzt fortsetzen
            </Button>
          </div>
        </Notice>
      ) : null}

      <Card tone="mint" className="p-[16px] sm:p-[20px]">
        <form onSubmit={(e) => void handleAddUrl(e)} className="flex flex-col gap-[10px]">
          <span className="text-small font-semibold text-ink">Serie, Staffel, einzelne Folge oder Wiedergabeliste laden</span>
          <div className="flex flex-col gap-[10px] sm:flex-row">
            <TextInput
              placeholder="https://aniworld.to/anime/… oder direkte Medienadresse"
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              className="flex-1"
            />
            <Button type="submit" size="sm" disabled={adding || !manualUrl.trim()}>
              {adding ? 'Wird aufgelöst …' : 'Einreihen'}
            </Button>
          </div>
          {feedback ? (
            <p role="status" className="text-small text-ink">
              {feedback}
            </p>
          ) : null}
        </form>
        {seriesOffer ? (
          <div className="mt-[16px] border-t border-line pt-[16px]">
            <SeasonChooser key={seriesOffer.url} offer={seriesOffer} onDone={setFeedback} />
          </div>
        ) : null}
      </Card>

      <div className="flex flex-col justify-between gap-[12px] sm:flex-row sm:items-center">
        <div className="flex flex-wrap gap-[6px]">
          {(
            [
              ['all', `Alle (${queue.length + standaloneHistory.length})`],
              ['active', 'Aktiv & Eingereiht'],
              ['retry', `Wiederholung & Fehler (${troubledCount})`],
              ['completed', `Verlauf (${historyCount})`],
            ] as const
          ).map(([key, label]) => {
            const on = filter === key
            return (
              <button
                key={key}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  setFilter(key)
                  setRows(FIRST_ROWS)
                }}
                className={`press rounded-pill px-[12px] py-[6px] text-small font-medium ${
                  on ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-prose hover:text-ink'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>

        <div className="-mx-[12px] flex flex-wrap items-center">
          {cancellableCount > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => void cancelAllJobs()}>
              Alle abbrechen ({cancellableCount})
            </Button>
          ) : null}
          {retryCount > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => void retryAllFailed()}>
              Alle wiederholen ({retryCount})
            </Button>
          ) : null}
          {historyCount > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => void clearDownloadHistory()}>
              Verlauf leeren
            </Button>
          ) : null}
        </div>
      </div>

      {visible.length === 0 && standaloneVisible.length === 0 ? (
        <SectionHead rule={false} className="py-[12px] font-normal text-muted">
          Keine Einträge in dieser Ansicht der Warteschlange.
        </SectionHead>
      ) : (
        <ul className="rise-list flex flex-col">
          {visible.slice(0, rows).map((job) => (
            <QueueRow
              key={job.id}
              job={job}
              now={now}
              onRetry={(options) => void retryJob(job.id, options)}
              onCancel={() => void cancelJob(job.id)}
              onRemove={() => handleRemoveJob(job)}
            />
          ))}
          {standaloneVisible.slice(0, Math.max(0, rows - visible.length)).map((entry) => (
            <li
              key={entry.key}
              className="flex flex-col gap-[6px] border-t border-line py-[14px] first:border-t-0"
            >
              <div className="flex flex-col justify-between gap-[8px] sm:flex-row sm:items-baseline">
                <div className="flex min-w-0 items-center gap-[8px]">
                  <RowMark state="done" />
                  <span className="truncate text-body font-semibold text-ink">{entry.title}</span>
                </div>
                <span className="value shrink-0 text-small text-prose">
                  Fertig
                  {entry.rec.sizeBytes ? ` · ${formatBytes(entry.rec.sizeBytes)}` : ''}
                  {entry.rec.hoster ? ` · ${entry.rec.hoster}` : ''}
                  {entry.rec.at ? ` · ${formatRelativeTime(entry.rec.at, now)}` : ''}
                </span>
              </div>
              <RowFoot note={savedAt(entry.rec)}>
                <Button variant="ghost" size="sm" onClick={() => void removeHistoryEntry({ key: entry.key })}>
                  Löschen
                </Button>
              </RowFoot>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <Button variant="quiet" size="sm" className="self-start" onClick={() => setRows(rows * 3)}>
          Weitere anzeigen ({hidden})
        </Button>
      ) : null}
    </div>
  )
}

const savedAt = (file: Parameters<typeof placeOf>[0]) => {
  const place = placeOf(file)
  return place ? `Gespeichert${file.drivePath ? ' in Google Drive' : ''}: ${place}` : ''
}

/** Unter jeder Zeile: links höchstens eine Angabe, rechts, was man tun kann. */
function RowFoot({ note, children }: { note: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-[16px]">
      <p className="value m-0 min-w-0 max-w-none flex-1 basis-[180px] truncate text-micro text-muted">{note}</p>
      <div className="-mr-[12px] flex flex-wrap items-center justify-end gap-[4px]">{children}</div>
    </div>
  )
}

function QueueRow({
  job,
  now,
  onRetry,
  onCancel,
  onRemove,
}: {
  job: QueueJob
  now: number
  onRetry: (options?: { preferredHoster?: string | null; anyLanguage?: boolean }) => void
  onCancel: () => void
  onRemove: () => void
}) {
  const [hosterChoice, setHosterChoice] = useState(job.preferredHoster || '')
  const isRunning = job.status === 'downloading' || job.status === 'uploading'
  const troubled = job.status === 'retrying' || job.status === 'failed'
  const pickHoster = canSwitchHoster(job)
  const tried = job.triedHosters?.length ? `Geprüfte Hoster: ${job.triedHosters.join(' → ')}` : ''

  return (
    <li className="flex flex-col gap-[8px] border-t border-line py-[14px] first:border-t-0">
      <div className="flex flex-col justify-between gap-[8px] sm:flex-row sm:items-baseline">
        <div className="flex min-w-0 items-center gap-[8px]">
          <RowMark state={jobMark(job)} />
          <SourceTitle url={job.url} className="truncate text-body font-semibold text-ink">
            {job.title}
          </SourceTitle>
        </div>

        <span className="value shrink-0 text-small text-prose">{jobLine(job, now)}</span>
      </div>

      {isRunning ? (
        <Progress
          value={job.progress > 0 ? job.progress / 100 : null}
          label={
            job.totalBytes > 0
              ? `${formatBytes(job.loadedBytes)} von ${formatBytes(job.totalBytes)}`
              : 'Datenstrom aktiv'
          }
        />
      ) : null}

      {job.error ? <p className="m-0 max-w-none text-small text-ink wrap-anywhere">{job.error}</p> : null}

      <RowFoot note={savedAt(job) || tried}>
        {pickHoster ? (
          <div className="w-[190px]">
            <Select value={hosterChoice} onChange={(e) => setHosterChoice(e.target.value)} aria-label="Hoster wählen">
              <option value="">Hoster automatisch</option>
              <option value="voe">VOE bevorzugen</option>
              <option value="filemoon">FileMoon bevorzugen</option>
              <option value="vidmoly">Vidmoly bevorzugen</option>
              <option value="streamtape">Streamtape bevorzugen</option>
              <option value="vidoza">Vidoza bevorzugen</option>
              <option value="dood">Doodstream bevorzugen</option>
            </Select>
          </div>
        ) : null}
        {job.status === 'waiting_language' && !job.isUpgrade ? (
          <Button variant="ghost" size="sm" onClick={() => onRetry({ anyLanguage: true })}>
            Andere Sprache laden
          </Button>
        ) : null}
        {troubled || job.status === 'waiting_language' || job.status === 'cancelled' ? (
          <Button variant="ghost" size="sm" onClick={() => onRetry(pickHoster ? { preferredHoster: hosterChoice } : undefined)}>
            Sofort wiederholen
          </Button>
        ) : null}
        {isRunning || job.status === 'queued' ? (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Abbrechen
          </Button>
        ) : null}
        {!isRunning ? (
          <Button variant="ghost" size="sm" onClick={onRemove}>
            {job.status === 'completed' || job.status === 'cancelled' ? 'Löschen' : 'Entfernen'}
          </Button>
        ) : null}
      </RowFoot>
    </li>
  )
}
