import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAppStore } from '../../state/appStore'
import { episodeLabel, formatAmount, formatBytes, formatNames, formatRelativeTime, groupByText } from '../../lib/format'
import { dayNear, todayYmd } from '../../lib/calendar'
import { jobLine, jobMark, orderJobs } from '../../lib/jobs'
import { isMonitored, unreadSeries } from '../../lib/series'
import { upcomingEpisodes } from '../../lib/upcoming'
import { EpisodeMark } from '../calendar/EpisodeMark'
import { Button, Notice, Progress, RowMark, SectionHead, Stat } from '../ui/primitives'
import { PanelHead } from '../PageHead'

/** Ein Abschnitt der Übersicht: Überschrift und rechts die Wege weiter. */
function Block({ title, links = [], children }: { title: string; links?: { label: string; onClick: () => void }[]; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-[6px]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-[14px] gap-y-[2px] border-t-2 border-rule pt-[12px]">
        <SectionHead rule={false}>{title}</SectionHead>
        <div className="flex flex-wrap items-center gap-x-[14px]">
          {links.map((link) => (
            <button
              key={link.label}
              type="button"
              onClick={link.onClick}
              className="press text-small text-ink underline decoration-rule underline-offset-[3px] hover:decoration-ink"
            >
              {link.label}
            </button>
          ))}
        </div>
      </div>
      {children}
    </section>
  )
}

export function OverviewPanel() {
  const config = useAppStore((s) => s.config)
  const drive = useAppStore((s) => s.drive)
  const checking = useAppStore((s) => s.checking)
  const merkItems = useAppStore((s) => s.merkItems)
  const merkMeta = useAppStore((s) => s.merkMeta)
  const queue = useAppStore((s) => s.queue)
  const episodeIndex = useAppStore((s) => s.episodeIndex)
  const storage = useAppStore((s) => s.storage)
  const logs = useAppStore((s) => s.logs)
  const calendar = useAppStore((s) => s.calendar)
  const releases = useAppStore((s) => s.releases)

  const checkNow = useAppStore((s) => s.checkNow)
  const toggleEngine = useAppStore((s) => s.toggleEngine)
  const setPanel = useAppStore((s) => s.setPanel)
  const openSettings = useAppStore((s) => s.openSettings)
  const retryAllFailed = useAppStore((s) => s.retryAllFailed)
  const removeHistoryEntry = useAppStore((s) => s.removeHistoryEntry)
  const clearDownloadHistory = useAppStore((s) => s.clearDownloadHistory)

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(t)
  }, [])

  const recentDownloads = useMemo(() => {
    const titleById = new Map<string, string>()
    for (const m of merkItems) titleById.set(m.id, m.title)

    const seenKeys = new Set<string>()
    const rows: Array<{
      id: string
      key?: string
      jobId?: string
      title: string
      sizeBytes: number
      hoster: string | null
      at: number
      target: string | null
    }> = []

    for (const job of queue) {
      if (job.status !== 'completed') continue
      const epKey = job.seriesId ? `${job.seriesId}::S${job.season}E${job.episode}` : undefined
      if (epKey) seenKeys.add(epKey)
      rows.push({
        id: `job-${job.id}`,
        key: epKey,
        jobId: job.id,
        title: job.title,
        sizeBytes: job.totalBytes || 0,
        hoster: job.activeHoster || null,
        at: job.completedAt || job.updatedAt || 0,
        target: job.drivePath ? `Sondra/${job.drivePath}` : job.localPath || null,
      })
    }

    for (const [key, rec] of Object.entries(episodeIndex.downloaded || {})) {
      if (seenKeys.has(key)) continue
      const sTitle = titleById.get(rec.seriesId) || rec.fileName?.replace(/\s*-\s*S\d+E\d+.*$/i, '') || 'Serie'
      rows.push({
        id: `idx-${key}`,
        key,
        title: rec.fileName || `${sTitle} · ${episodeLabel(rec.season, rec.episode)}`,
        sizeBytes: rec.sizeBytes || 0,
        hoster: rec.hoster || null,
        at: rec.at || 0,
        target: rec.drivePath ? `Sondra/${rec.drivePath}` : rec.localPath || null,
      })
    }

    rows.sort((a, b) => b.at - a.at)
    return rows
  }, [episodeIndex.downloaded, merkItems, queue])

  if (!config) return null

  const activeDownloads = queue.filter((q) => q.status === 'downloading' || q.status === 'uploading' || q.status === 'queued')
  const retryDownloads = queue.filter((q) => q.status === 'retrying' || q.status === 'failed' || q.status === 'waiting_language')
  const failedCount = retryDownloads.filter((q) => q.status === 'failed').length
  const unread = unreadSeries(merkItems, merkMeta)
  const downloadedCount = Object.keys(episodeIndex.downloaded || {}).length
  const archivedCount = Object.keys(episodeIndex.archived || {}).length

  const monitored = merkItems.filter((item) => isMonitored(item, config))
  const upcoming = upcomingEpisodes({ items: monitored, airing: calendar.airing, releases: releases.entries, queue, index: episodeIndex, now, limit: 5 })

  const driveInfo = storage?.drive
  const driveLimit = driveInfo?.limitBytes || 0
  const seriesPct = driveLimit > 0 ? Math.min(100, ((driveInfo?.seriesBytes || 0) / driveLimit) * 100) : 0
  const archivePct = driveLimit > 0 ? Math.min(100, ((driveInfo?.archiveBytes || 0) / driveLimit) * 100) : 0
  const otherDriveBytes = Math.max(0, (driveInfo?.usageBytes || 0) - (driveInfo?.sondraTotalBytes || 0))
  const otherPct = driveLimit > 0 ? Math.min(100, (otherDriveBytes / driveLimit) * 100) : 0

  return (
    <div className="flex flex-col gap-[28px]">
      <PanelHead
        panel="uebersicht"
        live
        title={
          checking
            ? 'Merkliste wird auf neue Folgen geprüft'
            : config.enabled
              ? 'Bereit im Dauerbetrieb'
              : 'Hintergrund-Überwachung ist pausiert'
        }
        line={
          drive?.connected ? (
            `Verbunden mit Google Drive${drive.account?.email ? ` (${drive.account.email})` : ''}. Neue Folgen landen direkt unter Sondra/Serien.`
          ) : config.storageTarget === 'webdav_only' ? (
            'Neue Folgen landen auf Ihrem WebDAV-Speicher. Mit Google Drive bleibt auch die Merkliste gleich wie in Sondra.'
          ) : (
            <>
              Verbinden Sie Google Drive oder übernehmen Sie Ihre Sondra-Anmeldung, damit Merkliste und Serien gleich bleiben.{' '}
              {config.storageTarget === 'local_only' ? 'Neue Folgen landen unter ' : 'Bis dahin landen neue Folgen unter '}
              <span className="value wrap-anywhere">{config.localDir}</span>.
            </>
          )
        }
        facts={[
          { value: formatRelativeTime(merkMeta.lastCheckAt, now), label: 'zuletzt geprüft' },
          { value: config.enabled ? formatRelativeTime(merkMeta.nextCheckAt, now) : 'pausiert', label: 'nächste Prüfung' },
          { value: `${config.checkIntervalMinutes} Min.`, label: 'Abstand' },
        ]}
        actions={
          <>
            {!drive?.connected ? (
              <Button onClick={() => openSettings('verbindung')}>Mit Sondra / Drive verbinden</Button>
            ) : (
              <Button disabled={checking} onClick={() => void checkNow().catch(() => {})}>
                {checking ? 'Prüfung läuft …' : 'Jetzt prüfen'}
              </Button>
            )}
            <Button variant="quiet" onClick={() => void toggleEngine()}>
              {config.enabled ? 'Pausieren' : 'Fortsetzen'}
            </Button>
          </>
        }
      />

      {failedCount > 0 ? (
        <Notice tone="warn" title={formatAmount(failedCount, 'Download kommt so nicht weiter', 'Downloads kommen so nicht weiter')}>
          Woran es liegt, steht in der Warteschlange. Dort können Sie es noch einmal versuchen oder den Eintrag entfernen.
        </Notice>
      ) : null}

      {unread.length > 0 ? (
        <Notice tone="warn" title={formatAmount(unread.length, 'Serie ließ sich nicht prüfen', 'Serien ließen sich nicht prüfen')}>
          {groupByText(unread)
            .slice(0, 3)
            .map(({ names, text }) => (
              <p key={text} className="m-0 max-w-none">
                <span className="font-medium text-ink">{formatNames(names)}:</span> {text}
              </p>
            ))}
        </Notice>
      ) : null}

      <div className="grid grid-cols-1 gap-x-[clamp(28px,3vw,56px)] gap-y-[28px] lg:grid-cols-2">
        <Block title="Als Nächstes" links={[{ label: 'Zum Kalender', onClick: () => setPanel('kalender') }]}>
          {upcoming.length === 0 ? (
            <p className="max-w-[34em] py-[8px] text-small text-muted">
              Für die nächsten sieben Tage ist nichts eingetragen. Mit einem Release-Kalender oder Sendetag sieht Sondra AD genau zur Erscheinungszeit nach.
            </p>
          ) : (
            <ul data-upcoming className="flex flex-col">
              {upcoming.map(({ entry, progress }) => (
                <li key={`${entry.date}-${entry.key}`} className="flex items-baseline gap-[14px] border-t border-line py-[9px] first:border-t-0">
                  <span className="value w-[92px] shrink-0 text-small text-prose">
                    {dayNear(entry.date, todayYmd(new Date(now)))} {entry.time}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-small font-semibold text-ink">{entry.title}</span>
                    <span className="truncate text-small text-prose">
                      {[entry.release ? entry.release.sub : 'Neue Folge', entry.subLabel].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <EpisodeMark progress={progress} now={now} className="shrink-0 text-small" />
                </li>
              ))}
            </ul>
          )}
        </Block>

        <Block
          title="Laufende & anstehende Aufgaben"
          links={[
            ...(retryDownloads.length > 0 ? [{ label: 'Wiederholungen sofort starten', onClick: () => void retryAllFailed() }] : []),
            { label: 'Zur Warteschlange', onClick: () => setPanel('warteschlange') },
          ]}
        >
          {activeDownloads.length === 0 && retryDownloads.length === 0 ? (
            <p className="max-w-[34em] py-[8px] text-small text-muted">
              Aktuell laufen keine Downloads. Neue Staffeln und Episoden Ihrer Merkliste werden beim nächsten Prüflauf automatisch eingereiht.
            </p>
          ) : (
            <ul className="rise-list flex flex-col">
              {orderJobs([...activeDownloads, ...retryDownloads]).slice(0, 5).map((job) => (
                <li key={job.id} className="flex flex-col gap-[4px] border-t border-line py-[9px] first:border-t-0">
                  <div className="flex min-w-0 items-center gap-[8px]">
                    <RowMark state={jobMark(job)} />
                    <span className="truncate text-small font-semibold text-ink">{job.title}</span>
                  </div>
                  {job.status === 'downloading' || job.status === 'uploading' ? <Progress value={job.progress > 0 ? job.progress / 100 : null} /> : null}
                  <span className="value text-micro text-muted">{jobLine(job, now)}</span>
                  {job.error ? <p className="max-w-none text-small text-prose wrap-anywhere">{job.error}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </Block>

        <Block title="Kennzahlen">
          <div className="flex flex-col pt-[2px]">
            <Stat label="Überwachte Serien" value={String(monitored.length)} note={`von ${merkItems.length} auf der Merkliste`} emphasis />
            <Stat label="Geladene Folgen" value={String(downloadedCount)} note="einsortiert für Sondra" />
            <Stat
              label="Archivierte Folgen"
              value={String(archivedCount)}
              note={config.inactivityEnabled ? `nach ${config.inactivityDays} Tagen ohne Öffnen` : 'Archiv-Automatik aus'}
            />
          </div>
        </Block>

        <Block title="Speicher & Löschgrenzen" links={[{ label: 'Regeln anpassen', onClick: () => setPanel('speicher') }]}>
          {driveInfo ? (
            <div className="flex flex-col gap-[12px] pt-[8px]">
              <div className="flex flex-col gap-[6px]">
                <div className="flex items-baseline justify-between text-small">
                  <span className="text-prose">Google Drive Gesamtbelegung</span>
                  <span className="value text-ink">
                    {formatBytes(driveInfo.usageBytes)}
                    {driveLimit > 0 ? ` / ${formatBytes(driveLimit)}` : ''}
                  </span>
                </div>
                {driveLimit > 0 ? (
                  <div className="flex h-[8px] w-full overflow-hidden rounded-pill bg-ink/10">
                    <div
                      style={{ width: `${seriesPct}%` }}
                      className="bg-ink transition-[width] duration-[var(--dur-base)]"
                      title={`Sondra Serien: ${formatBytes(driveInfo.seriesBytes)}`}
                    />
                    <div
                      style={{ width: `${archivePct}%` }}
                      className="bg-ink/55 transition-[width] duration-[var(--dur-base)]"
                      title={`Sondra Archiv: ${formatBytes(driveInfo.archiveBytes)}`}
                    />
                    <div
                      style={{ width: `${otherPct}%` }}
                      className="bg-rule transition-[width] duration-[var(--dur-base)]"
                      title={`Übriges Drive: ${formatBytes(otherDriveBytes)}`}
                    />
                  </div>
                ) : null}
              </div>

              <Stat
                label="Sondra Serien in Google Drive"
                value={formatBytes(driveInfo.seriesBytes)}
                note={`${driveInfo.seriesFiles} Mediendateien`}
              />
              <Stat
                label="Sondra Archiv in Google Drive"
                value={formatBytes(driveInfo.archiveBytes)}
                note={`${driveInfo.archiveFiles} archivierte Dateien`}
              />
              <Stat
                label="Freier Speicher in Google Drive"
                value={driveInfo.freeBytes !== null ? formatBytes(driveInfo.freeBytes) : 'Unbegrenzt'}
                note={
                  config.cleanupEnabled
                    ? `Bereinigung unter ${config.minFreeDriveGb} GB frei${config.maxSondraDriveGb > 0 ? ` oder ab ${config.maxSondraDriveGb} GB Sondra` : ''}`
                    : 'Automatische Bereinigung deaktiviert'
                }
              />
            </div>
          ) : (
            <div className="flex flex-col pt-[4px]">
              <Stat
                label="Lokaler Freispeicher"
                value={storage?.local?.totalBytes ? formatBytes(storage.local.freeBytes) : '—'}
                note={storage?.local?.path || config.localDir}
              />
              <Stat
                label="Temporärer Arbeitsordner"
                value={formatBytes(storage?.local?.tempBytes || 0)}
                note="wird nach jedem Upload sofort geleert"
              />
              <Stat
                label="Lokales Archiv"
                value={formatBytes(storage?.local?.archiveBytes || 0)}
                note={`${storage?.local?.archiveFiles || 0} ausgelagerte Dateien`}
              />
            </div>
          )}
        </Block>

        {recentDownloads.length > 0 ? (
          <Block title="Download-Verlauf" links={[{ label: 'Verlauf leeren', onClick: () => void clearDownloadHistory(true) }]}>
            <ul className="flex flex-col">
              {recentDownloads.slice(0, 5).map((item) => (
                <li key={item.id} className="flex items-baseline gap-[10px] border-t border-line py-[8px] first:border-t-0">
                  <RowMark state="done" />
                  <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{item.title}</span>
                  {item.sizeBytes > 0 ? <span className="value hidden shrink-0 text-micro text-muted sm:inline">{formatBytes(item.sizeBytes)}</span> : null}
                  {item.at > 0 ? <span className="value shrink-0 text-micro text-muted">{formatRelativeTime(item.at, now)}</span> : null}
                  <button
                    type="button"
                    onClick={() => void removeHistoryEntry({ key: item.key, jobId: item.jobId })}
                    className="press shrink-0 text-micro text-muted hover:text-ink"
                  >
                    Löschen
                  </button>
                </li>
              ))}
            </ul>
          </Block>
        ) : null}

        <Block title="Letzte Ereignisse im Protokoll" links={[{ label: 'Vollständiges Protokoll', onClick: () => setPanel('protokoll') }]}>
          {logs.length === 0 ? (
            <p className="py-[8px] text-small text-muted">Noch keine Einträge im Protokoll.</p>
          ) : (
            <ul className="flex flex-col">
              {logs.slice(0, 5).map((entry) => (
                <li key={entry.id} title={entry.message} className="flex items-baseline gap-[10px] border-t border-line py-[8px] first:border-t-0">
                  <RowMark state={entry.level === 'error' ? 'error' : 'pending'} />
                  <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{entry.title}</span>
                  <span className="value shrink-0 text-micro text-muted">{formatRelativeTime(entry.at, now)}</span>
                </li>
              ))}
            </ul>
          )}
        </Block>
      </div>
    </div>
  )
}
