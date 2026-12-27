import { useEffect, useState } from 'react'
import { apiCall, useAppStore } from '../../state/appStore'
import type {
  AniworldLanguagePref,
  AudioFilePref,
  AudioOutputFormat,
  BacklogMode,
  DownloadWindowMode,
  DriveStatusInfo,
  LocalNamingScheme,
  SavedLinkStatus,
  ShutdownAction,
  StorageTarget,
  ToolsStatusInfo,
  VideoFilePref,
} from '../../types'
import { RELEASES_URL, REPO_URL } from '../../lib/downloads'
import { STATUSES } from '../../lib/series'
import type { ThemeChoice } from '../../lib/theme'
import { UpdateCheckButton } from '../AppUpdate'
import { PanelHead } from '../PageHead'
import { SyncNotice } from '../SyncNotice'
import { LookPart } from '../settings/LookPart'
import { Group, PartArt, PartMark, PARTS, partOf } from '../settings/parts'
import { APP_VERSION, openWhatsNew } from '../WhatsNew'
import { Button, Card, Dialog, Field, ManyChoice, Notice, Reveal, SecretInput, Select, TextInput, Toggle } from '../ui/primitives'

type PushServiceTab = 'discord' | 'telegram' | 'ntfy' | 'pushover'

const LANG_LABELS: Record<string, string> = {
  ger_dub: 'Ger-Dub',
  ger_sub: 'Ger-Sub',
  eng_sub: 'Eng-Sub',
}

const LINK_BUTTON =
  'press inline-flex items-center justify-center rounded-nav bg-raised px-[12px] py-[8px] text-small font-medium text-ink ring-1 ring-inset ring-rule hover:bg-panel-soft'

/** So lang muss ein Kopplungscode sein, siehe `engine/driveAuth.mjs`. */
const PAIRING_MIN = 12

/** Ein Code zum Abtippen: 16 Zeichen, ohne solche, die man verwechselt. */
function suggestCode(): string {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'
  const code: string[] = []
  while (code.length < 16) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1))
    // Der Rest würde die ersten Buchstaben bevorzugen.
    if (byte < 248) code.push(letters[byte % letters.length])
  }
  return code.join('').replace(/(.{4})(?=.)/g, '$1-')
}

/** Über `http://` liest jeder im selben Netz Zugangsdaten mit. */
const plainHint = (address?: string) =>
  /^http:\/\//i.test(address?.trim() ?? '') ? 'Ohne https gehen die Zugangsdaten unverschlüsselt durchs Netz.' : undefined

/** Neben der Spalte ist ab hier Platz für den Teil; darunter ist die Seite eine Liste, und ein Teil öffnet an ihrer Stelle. */
const WIDE = '(min-width: 860px)'

function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches)
  useEffect(() => {
    const query = window.matchMedia(WIDE)
    const change = () => setWide(query.matches)
    query.addEventListener('change', change)
    return () => query.removeEventListener('change', change)
  }, [])
  return wide
}

export function SettingsPanel({ themeChoice, onThemeChange }: { themeChoice: ThemeChoice; onThemeChange: (choice: ThemeChoice) => void }) {
  const config = useAppStore((s) => s.config)
  const drive = useAppStore((s) => s.drive)
  const tools = useAppStore((s) => s.tools)
  const runtimeMode = useAppStore((s) => s.runtimeMode)
  const shutdownState = useAppStore((s) => s.shutdownState)

  const updateConfig = useAppStore((s) => s.updateConfig)
  const bootstrap = useAppStore((s) => s.bootstrap)
  const testPushNotifications = useAppStore((s) => s.testPushNotifications)
  const testWebdav = useAppStore((s) => s.testWebdav)

  const chosen = useAppStore((s) => s.settingsPart)
  const openSettings = useAppStore((s) => s.openSettings)
  const wide = useWide()
  const part = partOf(chosen) ?? (wide ? PARTS[0] : null)
  const section = part?.id ?? null
  /** Jede Wahl gibt dem Bild des Teils einen Takt. */
  const [beat, setBeat] = useState(0)
  const [pushTab, setPushTab] = useState<PushServiceTab>('discord')
  const [pairDialogMode, setPairDialogMode] = useState<'import' | 'export' | null>(null)
  const [pairError, setPairError] = useState<string | null>(null)
  const [copiedBundle, setCopiedBundle] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [infoMsg, setInfoMsg] = useState<string | null>(null)
  const [importHint, setImportHint] = useState<string | null>(null)
  // Eine Rückmeldung gehört zu dem Teil, in dem sie entstand.
  useEffect(() => setInfoMsg(null), [section])

  const [customSondraDir, setCustomSondraDir] = useState('')
  const [pairPin, setPairPin] = useState('')
  const [exportedBundle, setExportedBundle] = useState('')
  const [importBundleText, setImportBundleText] = useState('')
  const [cookiesText, setCookiesText] = useState('')

  if (!config) return null

  const moveLangPriority = (index: number, delta: -1 | 1) => {
    const list = [...(config.languagePriority?.length ? config.languagePriority : (['ger_dub', 'ger_sub', 'eng_sub'] as AniworldLanguagePref[]))]
    const target = index + delta
    if (target < 0 || target >= list.length) return
    const [item] = list.splice(index, 1)
    list.splice(target, 0, item)
    void updateConfig({ languagePriority: list })
  }

  const handleTestPush = async () => {
    setBusy('test-push')
    setInfoMsg(null)
    try {
      const results = await testPushNotifications()
      if (results.length === 0) {
        setInfoMsg('Kein Push-Dienst eingetragen. Bitte zuerst mindestens einen Dienst konfigurieren.')
      } else {
        const summary = results.map((r) => `${r.channel}: ${r.ok ? 'OK' : r.error || `HTTP ${r.status}`}`).join(' · ')
        setInfoMsg(`Test-Meldung gesendet (${summary}).`)
      }
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleTestWebdav = async () => {
    setBusy('test-webdav')
    setInfoMsg(null)
    try {
      const res = await testWebdav()
      setInfoMsg(res.ok ? `WebDAV erreichbar (${res.url || config.webdavUrl}).` : 'WebDAV-Verbindung fehlgeschlagen.')
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const startGoogleSignIn = async () => {
    setBusy('drive-start')
    setInfoMsg(null)
    try {
      const isDesktop = Boolean(window.sondraAd?.isDesktopApp)
      const res = await apiCall<{
        authUrl: string
        redirectUri: string
        mode: string
        drive: DriveStatusInfo
      }>('drive/start', {
        body: {
          origin: window.location.origin,
          openBrowser: isDesktop,
        },
      })
      if (!isDesktop) {
        window.open(res.authUrl, 'sondra-ad-google', 'popup,width=540,height=700')
      }
      setInfoMsg('Anmeldung wurde im Browser geöffnet. Bitte dort bei Google bestätigen — Sondra AD verbindet sich danach automatisch.')
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleDisconnectDrive = async () => {
    setBusy('drive-disconnect')
    try {
      await apiCall('drive/disconnect', { body: {} })
      await bootstrap()
    } finally {
      setBusy(null)
    }
  }

  const handleImportLocalSondra = async () => {
    setBusy('sondra-import')
    setInfoMsg(null)
    setImportHint(null)
    try {
      const res = await apiCall<{
        imported: {
          dataDir: string
          driveTokenImported: boolean
          settingsImported: boolean
          merklisteImported?: boolean
          merklisteCount?: number
          merklisteLocked?: boolean
          merklisteHint?: string
        }
      }>('sondra/import', { body: { customDir: customSondraDir.trim() } })
      await bootstrap()
      const parts = [`Verbunden mit ${res.imported.dataDir}`]
      if (res.imported.driveTokenImported) parts.push('Google-Drive-Anmeldung übernommen')
      if (res.imported.settingsImported) parts.push('Einstellungen & Cookies übernommen')
      if (res.imported.merklisteImported) {
        const count = res.imported.merklisteCount ?? 0
        parts.push(count ? `${count} ${count === 1 ? 'Serie' : 'Serien'} zusammengeführt` : 'Serien zusammengeführt')
      }
      setImportHint(res.imported.merklisteHint ?? null)
      setInfoMsg(parts.join(' · '))
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleExportPairing = async () => {
    setBusy('pair-export')
    setPairError(null)
    setCopiedBundle(false)
    try {
      const res = await apiCall<{ bundle: string }>('pairing/export', { body: { passphrase: pairPin } })
      setExportedBundle(res.bundle)
    } catch (err) {
      setPairError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleCopyBundle = async () => {
    if (!exportedBundle) return
    try {
      await navigator.clipboard.writeText(exportedBundle)
      setCopiedBundle(true)
      setTimeout(() => setCopiedBundle(false), 2000)
    } catch {}
  }

  const handleImportPairing = async () => {
    setBusy('pair-import')
    setPairError(null)
    try {
      await apiCall('pairing/import', { body: { bundle: importBundleText, passphrase: pairPin } })
      setImportBundleText('')
      setPairPin('')
      setPairDialogMode(null)
      await bootstrap()
      setInfoMsg('Kopplungspaket erfolgreich übernommen — Google Drive ist verbunden.')
    } catch (err) {
      setPairError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleUploadCookies = async () => {
    setBusy('cookies')
    try {
      await apiCall('cookies/upload', { body: { content: cookiesText } })
      setCookiesText('')
      await bootstrap()
      setInfoMsg(cookiesText.trim() ? 'cookies.txt ist verschlüsselt gespeichert.' : 'Die Cookies sind weg.')
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const handleInstallYtdlp = async () => {
    setBusy('ytdlp')
    setInfoMsg(null)
    try {
      const res = await apiCall<{ tools: ToolsStatusInfo }>('tools/install-ytdlp', { body: {} })
      useAppStore.setState({ tools: res.tools })
      setInfoMsg(`yt-dlp ${res.tools.ytdlpVersion || ''} ist einsatzbereit.`)
    } catch (err) {
      setInfoMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const pickDirectory = async (field: 'localDir' | 'localArchiveDir', title: string) => {
    if (!window.sondraAd?.pickFolder) return
    const picked = await window.sondraAd.pickFolder(title)
    if (picked) {
      await updateConfig({ [field]: picked })
    }
  }

  const toggleWatchStatus = (st: SavedLinkStatus) => {
    const set = new Set(config.watchStatuses || ['watching'])
    if (set.has(st)) {
      if (set.size > 1) set.delete(st)
    } else {
      set.add(st)
    }
    void updateConfig({ watchStatuses: [...set] })
  }

  const moveHoster = (index: number, delta: number) => {
    const list = [...(config.hosterPriority || [])]
    const target = index + delta
    if (target < 0 || target >= list.length) return
    const [item] = list.splice(index, 1)
    list.splice(target, 0, item)
    void updateConfig({ hosterPriority: list })
  }

  const nav = (
    <nav
      aria-label="Teile der Einstellungen"
      className={wide ? 'sticky top-[124px] flex flex-col gap-[2px]' : 'rise-list flex flex-col gap-[2px]'}
    >
      {PARTS.map((entry) => {
        const on = entry.id === section
        return (
          <button
            key={entry.id}
            type="button"
            data-settings-tab={entry.id}
            aria-current={on ? 'page' : undefined}
            onClick={() => openSettings(entry.id)}
            className={`press group flex items-center gap-[12px] rounded-card px-[10px] py-[8px] text-left transition-colors duration-200 ${
              on ? 'bg-panel-soft' : 'hover:bg-panel-soft/70'
            }`}
          >
            <PartMark part={entry} on={on} />
            <span className="flex min-w-0 flex-col">
              <span className={`text-small text-ink ${on ? 'font-semibold' : ''}`}>{entry.title}</span>
              {wide ? null : <span className="truncate text-small text-prose">{entry.line}</span>}
            </span>
            {wide ? null : (
              <svg viewBox="0 0 16 16" className="ml-auto size-[14px] shrink-0 text-prose" fill="none" aria-hidden>
                <path d="M6 3.5L10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
          </button>
        )
      })}
    </nav>
  )

  const shown = part ? (
    <section
      key={part.id}
      aria-labelledby={`einstellungen-${part.id}`}
      data-settings-part={part.id}
      className="part-in flex min-w-0 flex-col gap-[22px]"
    >
      {wide ? null : (
        <button
          type="button"
          data-settings-back
          onClick={() => openSettings(null)}
          className="press flex items-center gap-[6px] self-start rounded-nav py-[4px] text-small text-ink"
        >
          <svg viewBox="0 0 16 16" className="size-[14px]" fill="none" aria-hidden>
            <path d="M10 3.5L5.5 8l4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Alle Einstellungen
        </button>
      )}
      <header className="flex items-center gap-[16px]">
        <PartArt part={part} size={wide ? 76 : 60} beat={beat} />
        <div className="flex min-w-0 flex-col gap-[2px]">
          <h3 id={`einstellungen-${part.id}`} className="display-sm m-0">
            {part.title}
          </h3>
          <p className="text-small text-prose">{part.line}</p>
        </div>
      </header>

      {infoMsg ? <Notice tone="info">{infoMsg}</Notice> : null}

      <div
        className="flex min-w-0 max-w-[1240px] flex-col gap-[24px]"
        onClickCapture={(event) => {
          if ((event.target as HTMLElement).closest('[role="radio"], [role="switch"], [aria-pressed]')) setBeat((value) => value + 1)
        }}
      >
      {section === 'verbindung' ? (
        <>
          <SyncNotice />

          <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-2">
            <Card tone="mint" className="flex flex-col justify-between gap-[14px] p-[20px]">
              <div className="flex flex-col gap-[6px]">
                <p className="text-body font-semibold text-ink">
                  {drive?.connected ? 'Google Drive verbunden' : 'Google Drive'}
                </p>
                <p className="text-small text-prose">
                  {drive?.connected
                    ? `${drive.account?.email || 'Konto aktiv'} · teilt sich Ordner Sondra (${drive.lasting ? 'dauerhaft' : 'Sitzung'}).`
                    : drive?.configured
                      ? 'Zugriff ausschließlich auf den Ordner Sondra (drive.file) für Serien, Kalender und Geräte.'
                      : 'Bitte unten Client-ID und Client-Secret (Desktop-App) eintragen, um Google Drive zu verbinden.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-[8px]">
                <Button size="sm" disabled={busy !== null || !drive?.configured} onClick={() => void startGoogleSignIn()}>
                  {drive?.connected ? 'Neu verbinden' : 'Im Browser anmelden'}
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => {
                    setPairError(null)
                    setExportedBundle('')
                    setPairDialogMode(drive?.connected ? 'export' : 'import')
                  }}
                >
                  Mit anderem Gerät koppeln
                </Button>
                {drive?.connected ? (
                  <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void handleDisconnectDrive()}>
                    Trennen
                  </Button>
                ) : null}
              </div>
            </Card>

            <Card tone="mint" className="flex flex-col justify-between gap-[14px] p-[20px]">
              <div className="flex flex-col gap-[6px]">
                <p className="text-body font-semibold text-ink">Lokale Sondra-App übernehmen</p>
                <p className="text-small text-prose">
                  {drive?.localSondra?.found
                    ? `Gefunden unter ${drive.localSondra.dataDir}. Übernimmt Anmeldung und Cookies mit einem Klick. Die Serien verschlüsselt Sondra auf dem Rechner; sie kommen über Google Drive.`
                    : 'Übernimmt Anmeldung und Einstellungen aus einer installierten Sondra-App auf diesem Rechner.'}
                </p>
                {!drive?.localSondra?.found ? (
                  <TextInput
                    placeholder="Optionaler Pfad zum Sondra-Ordner …"
                    value={customSondraDir}
                    onChange={(e) => setCustomSondraDir(e.target.value)}
                  />
                ) : null}
              </div>
              <div>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={busy !== null || (!drive?.localSondra?.found && !customSondraDir.trim())}
                  onClick={() => void handleImportLocalSondra()}
                >
                  {busy === 'sondra-import' ? 'Übernimmt …' : 'Aus Sondra übernehmen'}
                </Button>
              </div>
            </Card>
          </div>

          {importHint ? (
            <Notice tone="warn" title="Serien nicht übernommen">
              {importHint}
            </Notice>
          ) : null}

          <Group title="Gemeinsam mit Sondra">
            <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-2">
              <div className="flex flex-col gap-[14px]">
                <Toggle
                  label="In Sondra unter „Geräte“ anzeigen"
                  hint="Sondra zeigt dann, ob dieser Rechner gerade läuft."
                  checked={config.registerInSondraDevices}
                  onChange={(val) => void updateConfig({ registerInSondraDevices: val })}
                />
                <Toggle
                  label="Downloads in „Sondra Wrapped“ mitzählen"
                  hint="Folgen, die Sondra AD lädt, erscheinen im Jahresrückblick von Sondra. Dafür muss Google Drive verbunden sein."
                  checked={config.countInWrapped !== false}
                  onChange={(val) => void updateConfig({ countInWrapped: val })}
                />
              </div>
              <Field label="Gerätename in Sondra">
                <TextInput value={config.deviceName} onChange={(e) => void updateConfig({ deviceName: e.target.value })} />
              </Field>
            </div>
          </Group>

          <Reveal
            defaultOpen={!drive?.configured}
            label="Eigene Google-OAuth-Client-Daten (Desktop-App)"
          >
            <div className="grid grid-cols-1 gap-[14px] pt-[10px] sm:grid-cols-2">
              <Field label="Client-ID (Desktop-App)">
                <TextInput
                  placeholder="…apps.googleusercontent.com"
                  value={config.googleClientId}
                  onChange={(e) => void updateConfig({ googleClientId: e.target.value })}
                />
              </Field>
              <Field label="Client-Secret">
                <SecretInput
                  label="Client-Secret"
                  stored={Boolean(config.googleClientSecret)}
                  placeholder="GOCSPX-…"
                  onSave={(value) => updateConfig({ googleClientSecret: value })}
                />
              </Field>
            </div>
          </Reveal>
        </>
      ) : null}

      {section === 'downloads' ? (
        <>
          <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Bevorzugte Sprache">
              <Select
                value={config.language}
                onChange={(e) => void updateConfig({ language: e.target.value as AniworldLanguagePref })}
              >
                <option value="auto">Automatisch (Deutsch bevorzugt)</option>
                <option value="ger_sub">Deutsch Untertitel (Ger-Sub)</option>
                <option value="ger_dub">Deutsch Synchronisation (Ger-Dub)</option>
                <option value="eng_sub">Englisch Untertitel (Eng-Sub)</option>
              </Select>
            </Field>

            <Field label="Download-Modus">
              <Select
                value={config.mode}
                onChange={(e) => void updateConfig({ mode: e.target.value as 'video' | 'audio' })}
              >
                <option value="video">Video mit Ton</option>
                <option value="audio">Nur Tonspur</option>
              </Select>
            </Field>

            <Field label="Videoqualität">
              <Select
                value={config.videoPref}
                onChange={(e) => void updateConfig({ videoPref: e.target.value as VideoFilePref })}
              >
                <option value="best">Beste verfügbare</option>
                <option value="untouched">Original unverändert</option>
                <option value="1080p">1080p (Full HD)</option>
                <option value="720p">720p (HD)</option>
                <option value="480p">480p (Standard)</option>
                <option value="360p">360p (Kompakt)</option>
              </Select>
            </Field>

            <Field label="Tonqualität">
              <Select
                value={config.audioPref}
                onChange={(e) => void updateConfig({ audioPref: e.target.value as AudioFilePref })}
              >
                <option value="untouched">Original</option>
                <option value="high">Hoch (Standard)</option>
                <option value="lossless">Verlustfrei</option>
                <option value="medium">Mittel</option>
                <option value="low">Kompakt</option>
              </Select>
            </Field>

            <Field label="Tonformat (bei Nur Ton)">
              <Select
                value={config.audioFormat}
                onChange={(e) => void updateConfig({ audioFormat: e.target.value as AudioOutputFormat })}
              >
                <option value="original">Original</option>
                <option value="mp3">MP3</option>
                <option value="m4a">M4A (AAC)</option>
                <option value="flac">FLAC</option>
                <option value="opus">OPUS</option>
                <option value="wav">WAV</option>
              </Select>
            </Field>

            <Field label="Speicherziel">
              <Select
                value={config.storageTarget}
                onChange={(e) => void updateConfig({ storageTarget: e.target.value as StorageTarget })}
              >
                <option value="drive_only">Nur Google Drive (Temp sofort löschen)</option>
                <option value="drive_and_local">Google Drive + Lokal / NAS</option>
                <option value="local_only">Nur Lokal / NAS (SMB-Pfad möglich)</option>
                <option value="webdav_only">Nur WebDAV</option>
                <option value="drive_and_webdav">Google Drive + WebDAV</option>
              </Select>
            </Field>
          </div>

          <div className="flex flex-col gap-[12px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
            <h4 className="m-0 text-body font-semibold text-ink">Reihenfolge der Sprachen</h4>
            <p className="m-0 max-w-[32em] text-small leading-[1.5] text-muted">
              Gilt bei „Automatisch“ und wenn die bevorzugte Sprache fehlt.
            </p>
            <div className="flex flex-wrap items-center gap-[8px]">
              {(config.languagePriority?.length
                ? config.languagePriority
                : (['ger_dub', 'ger_sub', 'eng_sub'] as AniworldLanguagePref[])
              ).map((lang, idx, arr) => (
                <div
                  key={lang}
                  className="flex items-center gap-[6px] rounded-nav bg-panel-soft px-[10px] py-[6px] text-small text-ink"
                >
                  <span className="value text-micro text-muted">{idx + 1}.</span>
                  <span className="font-medium">{LANG_LABELS[lang] || lang}</span>
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveLangPriority(idx, -1)}
                    className="press px-[4px] text-muted hover:text-ink disabled:opacity-30"
                    title="Höhere Priorität"
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    disabled={idx === arr.length - 1}
                    onClick={() => moveLangPriority(idx, 1)}
                    className="press px-[4px] text-muted hover:text-ink disabled:opacity-30"
                    title="Niedrigere Priorität"
                  >
                    →
                  </button>
                </div>
              ))}
            </div>
            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
              <Toggle
                label="Auf Wunschsprache warten"
                hint={
                  config.waitForPreferredLanguage
                    ? 'Eine Folge lädt erst, wenn es sie in der gewählten Sprache gibt.'
                    : 'Fehlt die gewählte Sprache, lädt gleich die nächste aus der Reihenfolge oben.'
                }
                checked={config.waitForPreferredLanguage}
                onChange={(val) => void updateConfig({ waitForPreferredLanguage: val })}
              />
              <Toggle
                label="Später gegen die Wunschsprache tauschen"
                hint="Gibt es eine geladene Folge später in Ihrer Sprache, lädt Sondra AD sie neu und löscht die alte."
                checked={Boolean(config.autoUpgradeLanguage)}
                onChange={(val) => void updateConfig({ autoUpgradeLanguage: val })}
              />
              {config.waitForPreferredLanguage ? (
                <Field
                  label="Wie lange warten?"
                  hint={config.languageWaitFallbackHours > 0 ? 'Danach lädt die nächste Sprache aus der Reihenfolge.' : undefined}
                >
                  <Select
                    value={config.languageWaitFallbackHours}
                    onChange={(e) => void updateConfig({ languageWaitFallbackHours: Number(e.target.value) })}
                  >
                    <option value={24}>1 Tag</option>
                    <option value={72}>3 Tage</option>
                    <option value={168}>1 Woche</option>
                    <option value={0}>Bis es sie gibt</option>
                  </Select>
                </Field>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[20px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0 sm:grid-cols-2">
            <div className="flex flex-col gap-[8px]">
              <ManyChoice
                label="Überwachte Status"
                options={STATUSES.filter(({ id }) => id !== 'dropped')}
                on={(id) => config.watchStatuses.includes(id)}
                onToggle={toggleWatchStatus}
              />
              <p className="m-0 max-w-[32em] text-small leading-[1.5] text-muted">
                Von Serien mit diesen Status lädt Sondra AD neue Folgen. Eine Serie, die „Fertig“ ist, wacht bei einer neuen Staffel von selbst wieder auf.
              </p>
            </div>

            <div className="flex flex-col gap-[14px]">
              <Field label="Standard-Nachlademodus">
                <Select
                  value={config.backlogMode}
                  onChange={(e) => void updateConfig({ backlogMode: e.target.value as BacklogMode })}
                >
                  <option value="from_current">Ungesehene ab aktuellem Stand + neue Releases</option>
                  <option value="new_only">Nur ab jetzt neu erscheinende Folgen</option>
                  <option value="all_unwatched">Alle ungesehenen Folgen</option>
                </Select>
              </Field>

              <Field
                label="Vorrats-Limit pro Serie (0 = unbegrenzt)"
                hint="Einzelne Staffeln & Speicherbudgets lassen sich unter Serien → Regeln einstellen."
              >
                <TextInput
                  type="number"
                  min={0}
                  value={config.lookaheadLimit}
                  onChange={(e) => void updateConfig({ lookaheadLimit: Math.max(0, Number(e.target.value) || 0) })}
                />
              </Field>

              <Toggle
                label="Bei zu wenig freiem Speicher automatisch pausieren"
                hint={`Stoppt Downloads, wenn lokal weniger als ${config.minFreeLocalGb} GB frei sind.`}
                checked={Boolean(config.pauseOnLowSpace)}
                onChange={(val) => void updateConfig({ pauseOnLowSpace: val })}
              />
            </div>
          </div>

          {config.storageTarget === 'local_only' || config.storageTarget === 'drive_and_local' ? (
            <div className="grid grid-cols-1 gap-[16px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0 sm:grid-cols-2">
              <Field label="Lokaler Ordner / NAS-Pfad (SMB)" hint={'Auch Netzwerkpfade wie \\\\NAS\\Medien\\Anime sind möglich.'}>
                <div className="flex gap-[8px]">
                  <TextInput
                    value={config.localDir}
                    onChange={(e) => void updateConfig({ localDir: e.target.value })}
                  />
                  {window.sondraAd?.pickFolder ? (
                    <Button variant="quiet" size="sm" onClick={() => void pickDirectory('localDir', 'Zielordner wählen')}>
                      Wählen
                    </Button>
                  ) : null}
                </div>
              </Field>

              <Field label="Ordnerstruktur">
                <Select
                  value={config.localNamingScheme || 'sondra'}
                  onChange={(e) => void updateConfig({ localNamingScheme: e.target.value as LocalNamingScheme })}
                >
                  <option value="sondra">Sondra (Serie / Staffel 1 / …)</option>
                  <option value="jellyfin">Jellyfin & Plex (Serie / Season 01 / …)</option>
                </Select>
              </Field>

              <Field label="Lokaler Archiv-Ordner" className="sm:col-span-2">
                <div className="flex gap-[8px]">
                  <TextInput
                    value={config.localArchiveDir}
                    onChange={(e) => void updateConfig({ localArchiveDir: e.target.value })}
                  />
                  {window.sondraAd?.pickFolder ? (
                    <Button variant="quiet" size="sm" onClick={() => void pickDirectory('localArchiveDir', 'Archiv-Ordner wählen')}>
                      Wählen
                    </Button>
                  ) : null}
                </div>
              </Field>
            </div>
          ) : null}

          {config.storageTarget === 'webdav_only' || config.storageTarget === 'drive_and_webdav' ? (
            <div className="flex flex-col gap-[14px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h4 className="m-0 text-body font-semibold text-ink">WebDAV-Ziel (NAS / Nextcloud)</h4>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={busy !== null || !config.webdavUrl?.trim()}
                  onClick={() => void handleTestWebdav()}
                >
                  {busy === 'test-webdav' ? 'Prüft …' : 'Verbindung testen'}
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
                <Field label="WebDAV-URL" hint={plainHint(config.webdavUrl)}>
                  <TextInput
                    placeholder="https://nas.local/remote.php/dav/files/name"
                    value={config.webdavUrl || ''}
                    onChange={(e) => void updateConfig({ webdavUrl: e.target.value })}
                  />
                </Field>
                <Field label="Zielpfad">
                  <TextInput
                    placeholder="/Sondra"
                    value={config.webdavBasePath || '/Sondra'}
                    onChange={(e) => void updateConfig({ webdavBasePath: e.target.value })}
                  />
                </Field>
                <Field label="Benutzername">
                  <TextInput
                    value={config.webdavUsername || ''}
                    onChange={(e) => void updateConfig({ webdavUsername: e.target.value })}
                  />
                </Field>
                <Field label="Passwort / App-Passwort">
                  <SecretInput
                    label="WebDAV-Passwort"
                    stored={Boolean(config.webdavPassword)}
                    onSave={(value) => updateConfig({ webdavPassword: value })}
                  />
                </Field>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {section === 'betrieb' ? (
        <>
          <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
            <Toggle
              label="Mit Windows automatisch starten"
              hint="Startet lautlos im System-Tray."
              checked={config.autostartWindows}
              onChange={(val) => void updateConfig({ autostartWindows: val })}
            />
            {runtimeMode === 'desktop' ? (
              <Toggle
                label="Beim Schließen im System-Tray weiterlaufen"
                checked={config.closeToTray}
                onChange={(val) => void updateConfig({ closeToTray: val })}
              />
            ) : null}
            <Toggle
              label="Standby / Ruhezustand verhindern (24/7)"
              checked={config.preventSuspend}
              onChange={(val) => void updateConfig({ preventSuspend: val })}
            />
          </div>

          <div className="grid grid-cols-1 gap-[16px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Prüfintervall">
              <Select
                value={String(config.checkIntervalMinutes)}
                onChange={(e) => void updateConfig({ checkIntervalMinutes: Number(e.target.value) })}
              >
                <option value="10">Alle 10 Min.</option>
                <option value="15">Alle 15 Min.</option>
                <option value="30">Alle 30 Min.</option>
                <option value="60">Stündlich</option>
                <option value="180">Alle 3 Std.</option>
                <option value="360">Alle 6 Std.</option>
              </Select>
            </Field>

            <Field label="Voller Abgleich mit Drive" hint="Mit Folgen und Kalender. Neue Serien aus Sondra kommen ohnehin in Sekunden an.">
              <Select
                value={String(config.merkSyncIntervalMinutes)}
                onChange={(e) => void updateConfig({ merkSyncIntervalMinutes: Number(e.target.value) })}
              >
                <option value="2">Alle 2 Min.</option>
                <option value="5">Alle 5 Min.</option>
                <option value="15">Alle 15 Min.</option>
                <option value="30">Alle 30 Min.</option>
              </Select>
            </Field>

            <Field label="Gleichzeitige Downloads">
              <Select
                value={String(config.concurrency)}
                onChange={(e) => void updateConfig({ concurrency: Number(e.target.value) })}
              >
                <option value="1">1 (schonend)</option>
                <option value="2">2 gleichzeitig</option>
                <option value="3">3 gleichzeitig</option>
                <option value="4">4 gleichzeitig</option>
              </Select>
            </Field>

            <Field label="Bandbreite (KB/s, 0 = frei)">
              <TextInput
                type="number"
                min={0}
                step={500}
                value={config.maxBandwidthKbps}
                onChange={(e) => void updateConfig({ maxBandwidthKbps: Math.max(0, Number(e.target.value) || 0) })}
              />
            </Field>
          </div>

        </>
      ) : null}

      {section === 'zeitplan' ? (
        <>
          <div className="flex flex-col gap-[14px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
            <h4 className="m-0 text-body font-semibold text-ink">Download-Zeitfenster / Nachtmodus</h4>
            <Toggle
              label="Downloads zeitlich steuern (z. B. nachts volle Leitung, tagsüber gedrosselt)"
              hint="Schont die Leitung beim Gaming oder Streaming."
              checked={Boolean(config.downloadWindowEnabled)}
              onChange={(val) => void updateConfig({ downloadWindowEnabled: val })}
            />
            {config.downloadWindowEnabled ? (
              <div className="grid grid-cols-1 gap-[14px] pt-[2px] sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Volle Leitung ab">
                  <TextInput
                    type="time"
                    value={config.downloadWindowStart || '23:00'}
                    onChange={(e) => void updateConfig({ downloadWindowStart: e.target.value || '23:00' })}
                  />
                </Field>
                <Field label="Bis">
                  <TextInput
                    type="time"
                    value={config.downloadWindowEnd || '07:00'}
                    onChange={(e) => void updateConfig({ downloadWindowEnd: e.target.value || '07:00' })}
                  />
                </Field>
                <Field label="Außerhalb des Fensters">
                  <Select
                    value={config.downloadWindowMode || 'throttle_outside'}
                    onChange={(e) => void updateConfig({ downloadWindowMode: e.target.value as DownloadWindowMode })}
                  >
                    <option value="throttle_outside">Bandbreite drosseln</option>
                    <option value="pause_outside">Downloads pausieren</option>
                  </Select>
                </Field>
                {config.downloadWindowMode !== 'pause_outside' ? (
                  <Field label="Limit tagsüber (KB/s)">
                    <TextInput
                      type="number"
                      min={50}
                      step={250}
                      value={config.daytimeMaxBandwidthKbps ?? 1500}
                      onChange={(e) =>
                        void updateConfig({ daytimeMaxBandwidthKbps: Math.max(50, Number(e.target.value) || 1500) })
                      }
                    />
                  </Field>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-[14px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
            <h4 className="m-0 text-body font-semibold text-ink">Geplantes Herunterfahren</h4>
            <Toggle
              label="Gerät zu einer bestimmten Uhrzeit automatisch herunterfahren"
              hint="Startet zur gewählten Uhrzeit einen 60-Sekunden-Countdown, der jederzeit abgebrochen werden kann."
              checked={Boolean(config.scheduledShutdownEnabled)}
              onChange={(val) => void updateConfig({ scheduledShutdownEnabled: val })}
            />
            {config.scheduledShutdownEnabled ? (
              <div className="flex flex-col gap-[14px] pt-[2px]">
                <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
                  <Field label="Uhrzeit">
                    <TextInput
                      type="time"
                      value={config.scheduledShutdownTime || '03:00'}
                      onChange={(e) => void updateConfig({ scheduledShutdownTime: e.target.value || '03:00' })}
                    />
                  </Field>
                  <Field label="Aktion">
                    <Select
                      value={config.scheduledShutdownAction || 'shutdown'}
                      onChange={(e) => void updateConfig({ scheduledShutdownAction: e.target.value as ShutdownAction })}
                    >
                      <option value="shutdown">Herunterfahren</option>
                      <option value="sleep">Energiesparmodus</option>
                      <option value="hibernate">Ruhezustand</option>
                    </Select>
                  </Field>
                </div>
                <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
                  <Toggle
                    label="Laufende Downloads & Uploads erst fertigstellen"
                    checked={Boolean(config.scheduledShutdownWaitForDownloads)}
                    onChange={(val) => void updateConfig({ scheduledShutdownWaitForDownloads: val })}
                  />
                  <Toggle
                    label="Jeden Tag wiederholen"
                    checked={Boolean(config.scheduledShutdownRepeatDaily)}
                    onChange={(val) => void updateConfig({ scheduledShutdownRepeatDaily: val })}
                  />
                </div>
                {shutdownState?.scheduledAt ? (
                  <p className="text-micro text-muted">
                    Nächster geplanter Zeitpunkt:{' '}
                    <span className="value text-ink">
                      {new Date(shutdownState.scheduledAt).toLocaleString('de-DE', {
                        weekday: 'short',
                        day: '2-digit',
                        month: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

        </>
      ) : null}

      {section === 'meldungen' ? (
        <>
          <div className="flex flex-col gap-[14px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
            <div className="flex flex-wrap items-center justify-between gap-[8px]">
              <h4 className="m-0 text-body font-semibold text-ink">Benachrichtigungen & Handy-Push</h4>
              <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void handleTestPush()}>
                {busy === 'test-push' ? 'Sendet …' : 'Test-Meldung senden'}
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-4">
              <Toggle
                label="Windows-Meldungen"
                checked={config.desktopNotifications}
                onChange={(val) => void updateConfig({ desktopNotifications: val })}
              />
              <Toggle
                label="Wenn alles geladen ist"
                checked={config.notifyOnComplete}
                onChange={(val) => void updateConfig({ notifyOnComplete: val })}
              />
              <Toggle
                label="Wenn etwas nicht ging"
                checked={config.notifyOnFailure}
                onChange={(val) => void updateConfig({ notifyOnFailure: val })}
              />
              <Toggle
                label="Erinnerungen aus dem Kalender"
                checked={config.notifyOnReminder !== false}
                onChange={(val) => void updateConfig({ notifyOnReminder: val })}
              />
            </div>
            <p className="m-0 max-w-[60em] text-small leading-[1.5] text-muted">
              Je Serie kommt eine einzige Meldung, sobald alle ihre Folgen durch sind: wie viele geladen sind, wie viele nicht gingen und was noch wartet.
            </p>

            <div className="flex flex-wrap gap-[6px] pt-[2px]">
              {(
                [
                  ['discord', 'Discord', Boolean(config.discordWebhookUrl)],
                  ['telegram', 'Telegram', Boolean(config.telegramBotToken && config.telegramChatId)],
                  ['ntfy', 'ntfy', Boolean(config.ntfyUrl)],
                  ['pushover', 'Pushover', Boolean(config.pushoverAppToken && config.pushoverUserKey)],
                ] as const
              ).map(([id, label, configured]) => {
                const active = pushTab === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setPushTab(id)}
                    className={`press rounded-pill px-[12px] py-[5px] text-micro font-medium ${
                      active ? 'bg-ink text-on-ink' : 'bg-panel-soft text-prose hover:text-ink'
                    }`}
                  >
                    {label}
                    {configured ? ' · aktiv' : ''}
                  </button>
                )
              })}
            </div>

            {pushTab === 'discord' ? (
              <Field label="Discord-Webhook (optional)">
                <SecretInput
                  label="Discord-Webhook"
                  stored={Boolean(config.discordWebhookUrl)}
                  placeholder="https://discord.com/api/webhooks/…"
                  onSave={(value) => updateConfig({ discordWebhookUrl: value })}
                />
              </Field>
            ) : null}

            {pushTab === 'telegram' ? (
              <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
                <Field label="Telegram Bot-Token">
                  <SecretInput
                    label="Telegram Bot-Token"
                    stored={Boolean(config.telegramBotToken)}
                    placeholder="123456:ABC-DEF…"
                    onSave={(value) => updateConfig({ telegramBotToken: value })}
                  />
                </Field>
                <Field label="Telegram Chat-ID">
                  <TextInput
                    placeholder="z. B. 987654321"
                    value={config.telegramChatId || ''}
                    onChange={(e) => void updateConfig({ telegramChatId: e.target.value })}
                  />
                </Field>
              </div>
            ) : null}

            {pushTab === 'ntfy' ? (
              <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
                <Field label="ntfy-Themen-URL" hint={plainHint(config.ntfyUrl)}>
                  <TextInput
                    placeholder="https://ntfy.sh/mein-sondra-thema"
                    value={config.ntfyUrl || ''}
                    onChange={(e) => void updateConfig({ ntfyUrl: e.target.value })}
                  />
                </Field>
                <Field label="Zugriffs-Token (optional)">
                  <SecretInput
                    label="ntfy-Token"
                    stored={Boolean(config.ntfyToken)}
                    placeholder="tk_…"
                    onSave={(value) => updateConfig({ ntfyToken: value })}
                  />
                </Field>
              </div>
            ) : null}

            {pushTab === 'pushover' ? (
              <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
                <Field label="Pushover App-Token">
                  <SecretInput
                    label="Pushover App-Token"
                    stored={Boolean(config.pushoverAppToken)}
                    onSave={(value) => updateConfig({ pushoverAppToken: value })}
                  />
                </Field>
                <Field label="Pushover User-Key">
                  <SecretInput
                    label="Pushover User-Key"
                    stored={Boolean(config.pushoverUserKey)}
                    onSave={(value) => updateConfig({ pushoverUserKey: value })}
                  />
                </Field>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {section === 'erweitert' ? (
        <>
          <div className="flex flex-col gap-[8px]">
            <h4 className="m-0 text-body font-semibold text-ink">Hoster-Reihenfolge (automatischer Fallback)</h4>
            <div className="flex flex-wrap gap-[8px]">
              {(config.hosterPriority || []).map((hoster, idx) => (
                <div
                  key={hoster}
                  className="flex items-center gap-[6px] rounded-nav bg-panel-soft px-[10px] py-[6px] text-small text-ink"
                >
                  <span className="value text-micro text-muted">{idx + 1}.</span>
                  <span className="font-medium uppercase">{hoster}</span>
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveHoster(idx, -1)}
                    className="press px-[4px] text-muted hover:text-ink disabled:opacity-30"
                    title="Nach vorn"
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    disabled={idx === config.hosterPriority.length - 1}
                    onClick={() => moveHoster(idx, 1)}
                    className="press px-[4px] text-muted hover:text-ink disabled:opacity-30"
                    title="Nach hinten"
                  >
                    →
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[16px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0 sm:grid-cols-3">
            <Field label="Max. Wiederholungsversuche">
              <Select
                value={String(config.maxRetries)}
                onChange={(e) => void updateConfig({ maxRetries: Number(e.target.value) })}
              >
                <option value="3">3 Versuche</option>
                <option value="6">6 Versuche (Standard)</option>
                <option value="10">10 Versuche</option>
                <option value="-1">Unbegrenzt</option>
                <option value="0">Aus</option>
              </Select>
            </Field>

            <Field label="Erste Wartezeit (Minuten)">
              <TextInput
                type="number"
                min={1}
                max={120}
                value={config.retryBaseMinutes}
                onChange={(e) => void updateConfig({ retryBaseMinutes: Math.max(1, Number(e.target.value) || 5) })}
              />
            </Field>

            <Field label="Browser-Cookies (yt-dlp)">
              <Select
                value={config.browserCookies}
                onChange={(e) => void updateConfig({ browserCookies: e.target.value })}
              >
                <option value="">Keine</option>
                <option value="firefox">Firefox</option>
                <option value="edge">Microsoft Edge</option>
                <option value="chrome">Google Chrome</option>
                <option value="brave">Brave</option>
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
            <Toggle
              label="Bei Internet-Rückkehr sofort wiederholen"
              checked={config.autoRetryOnNetworkRestore}
              onChange={(val) => void updateConfig({ autoRetryOnNetworkRestore: val })}
            />
            <Toggle
              label="Hardware-Beschleunigung für FFmpeg (NVENC / AMF / QuickSync)"
              hint={tools?.gpuEncoder ? `Erkannt: ${tools.gpuEncoder}` : undefined}
              checked={config.useGpuEncoding}
              onChange={(val) => void updateConfig({ useGpuEncoding: val })}
            />
          </div>

          <div className="grid grid-cols-1 gap-[16px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0 sm:grid-cols-2">
            <Field label="Netzwerkadapter">
              <Select
                value={config.bindAddress}
                onChange={(e) => void updateConfig({ bindAddress: e.target.value })}
              >
                {(tools?.adapters || [{ id: 'default', name: 'Automatisch' }]).map((ad) => (
                  <option key={ad.id} value={ad.id}>
                    {ad.name}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Server-Zugangsschlüssel">
              <SecretInput
                label="Server-Zugangsschlüssel"
                stored={Boolean(config.remoteAccessToken)}
                onSave={(value) => updateConfig({ remoteAccessToken: value })}
              />
            </Field>
          </div>

          <Reveal label="cookies.txt für kopflose Server hinterlegen">
            <div className="flex flex-col gap-[10px] pt-[8px]">
              <p className="text-small text-muted">
                {config.cookiesFile ? 'Cookies sind verschlüsselt gespeichert. Leer speichern nimmt sie weg.' : 'Noch keine cookies.txt gespeichert.'}
              </p>
              <textarea
                rows={4}
                placeholder="# Netscape HTTP Cookie File …"
                value={cookiesText}
                onChange={(e) => setCookiesText(e.target.value)}
                className="value w-full rounded-nav bg-raised p-[12px] text-small text-prose outline-none ring-1 ring-inset ring-rule focus:ring-ink"
              />
              <div>
                <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void handleUploadCookies()}>
                  Cookies speichern
                </Button>
              </div>
            </div>
          </Reveal>

          <div className="flex flex-wrap items-center justify-between gap-[12px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
            <div className="flex flex-col">
              <span className="text-small font-semibold text-ink">Werkzeuge</span>
              <span className="value text-micro text-muted">
                yt-dlp: {tools?.ytdlpAvailable ? tools.ytdlpVersion || 'bereit' : 'nicht geladen'} · FFmpeg:{' '}
                {tools?.ffmpegAvailable ? tools.ffmpegPath : 'Nativ HLS'}
              </span>
            </div>
            <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void handleInstallYtdlp()}>
              {busy === 'ytdlp' ? 'Lädt …' : tools?.ytdlpAvailable ? 'yt-dlp prüfen' : 'yt-dlp laden'}
            </Button>
          </div>
        </>
      ) : null}

      {section === 'darstellung' ? <LookPart themeChoice={themeChoice} onThemeChange={onThemeChange} /> : null}

      {section === 'ueber' ? (
        <>
          <Group>
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-[20px] gap-y-[6px] text-small">
              <dt className="text-prose">Fassung</dt>
              <dd className="value m-0 text-ink">{APP_VERSION}</dd>
              <dt className="text-prose">Betriebsart</dt>
              <dd className="value m-0 text-ink">{runtimeMode === 'desktop' ? 'Windows-App' : 'Server'}</dd>
              <dt className="text-prose">yt-dlp</dt>
              <dd className="value m-0 text-ink">{tools?.ytdlpAvailable ? tools.ytdlpVersion || 'bereit' : 'nicht geladen'}</dd>
              <dt className="text-prose">FFmpeg</dt>
              <dd className="value m-0 min-w-0 break-words text-ink">{tools?.ffmpegAvailable ? tools.ffmpegPath : 'nicht gefunden, HLS läuft ohne'}</dd>
            </dl>
            <div className="flex flex-wrap gap-[8px]">
              <UpdateCheckButton />
              <Button size="sm" variant="quiet" onClick={openWhatsNew}>
                Was ist neu
              </Button>
              <a className={LINK_BUTTON} href={RELEASES_URL} target="_blank" rel="noreferrer">
                Alle Fassungen
              </a>
              <a className={LINK_BUTTON} href={REPO_URL} target="_blank" rel="noreferrer">
                Quellcode
              </a>
            </div>
          </Group>
          <Group title="Wozu es Sondra AD gibt">
            <p className="text-small leading-[1.55] text-prose">
              In Sondra führen Sie Ihre Serien und schauen. Sondra AD läuft daneben im Hintergrund, erkennt neue Folgen dieser Serien und legt sie fertig sortiert in Google Drive ab. Beide Apps teilen sich dafür denselben Ordner, dieselben Serien und denselben Kalender.
            </p>
          </Group>
          <Group>
            <p className="flex max-w-none flex-wrap gap-x-[16px] gap-y-[4px] text-small">
              <a className="text-ink underline hover:no-underline" href="./datenschutz.html">
                Datenschutz
              </a>
              <a className="text-ink underline hover:no-underline" href="./lizenz.html">
                Lizenzen
              </a>
            </p>
          </Group>
        </>
      ) : null}
      </div>
    </section>
  ) : null

  return (
    <div className="flex flex-col gap-[24px]">
      {/* Auf dem Handy steht der offene Teil allein: sein eigener Kopf genügt. */}
      {wide || !part ? <PanelHead panel="einstellungen" line="Jede Änderung wird sofort gespeichert." /> : null}

      {wide ? (
        <div className="grid grid-cols-[230px_minmax(0,1fr)] items-start gap-[clamp(28px,3vw,56px)]">
          {nav}
          {shown}
        </div>
      ) : (
        (shown ?? nav)
      )}

      <Dialog
        open={pairDialogMode !== null}
        onClose={() => setPairDialogMode(null)}
        title="Mit anderem Gerät koppeln"
        size="md"
      >
        {pairDialogMode ? (
          <div className="flex flex-col gap-[18px]">
            <div className="flex flex-wrap gap-[6px]">
              <button
                type="button"
                onClick={() => {
                  setPairError(null)
                  setPairDialogMode('import')
                }}
                className={`press rounded-pill px-[12px] py-[6px] text-small font-medium ${
                  pairDialogMode === 'import' ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-prose hover:text-ink'
                }`}
              >
                Auf diesem Gerät einspielen
              </button>
              <button
                type="button"
                onClick={() => {
                  setPairError(null)
                  setPairDialogMode('export')
                }}
                className={`press rounded-pill px-[12px] py-[6px] text-small font-medium ${
                  pairDialogMode === 'export' ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-prose hover:text-ink'
                }`}
              >
                Für Server / anderen PC erstellen
              </button>
            </div>

            {pairDialogMode === 'import' ? (
              <div className="flex flex-col gap-[14px]">
                <p className="text-small text-prose">
                  Überträgt eine bestehende Google-Drive-Anmeldung samt Einstellungen verschlüsselt von Ihrem Hauptrechner, ganz ohne Browser-Anmeldung auf diesem Gerät.
                </p>
                <Field label="Kopplungspaket">
                  <TextInput
                    placeholder="SONDRA-AD-PAIR-2.…"
                    value={importBundleText}
                    onChange={(e) => setImportBundleText(e.target.value)}
                    autoFocus
                  />
                </Field>
                <Field label="Kopplungscode">
                  <TextInput
                    type="password"
                    placeholder="Derselbe wie beim Erstellen"
                    value={pairPin}
                    onChange={(e) => setPairPin(e.target.value)}
                  />
                </Field>
                {pairError ? <p className="text-small text-ink">! {pairError}</p> : null}
                <div className="flex justify-end gap-[10px] border-t border-line pt-[14px]">
                  <Button variant="quiet" size="sm" onClick={() => setPairDialogMode(null)}>
                    Abbrechen
                  </Button>
                  <Button
                    size="sm"
                    disabled={!importBundleText.trim() || pairPin.length < 4 || busy !== null}
                    onClick={() => void handleImportPairing()}
                  >
                    {busy === 'pair-import' ? 'Verbindet …' : 'Verbinden'}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-[14px]">
                <p className="text-small text-prose">
                  Verpackt Ihre aktuelle Google-Drive-Anmeldung, Cookies und Grundeinstellungen AES-256-verschlüsselt für einen Server oder zweiten Laptop.
                </p>
                <Field label={`Kopplungscode (mindestens ${PAIRING_MIN} Zeichen)`} hint="Schicken Sie ihn getrennt vom Paket.">
                  <TextInput
                    value={pairPin}
                    onChange={(e) => setPairPin(e.target.value)}
                    autoFocus
                  />
                </Field>
                <div className="flex flex-wrap gap-[8px]">
                  <Button variant="quiet" size="sm" onClick={() => setPairPin(suggestCode())}>
                    Code vorschlagen
                  </Button>
                  <Button
                    size="sm"
                    disabled={pairPin.trim().length < PAIRING_MIN || busy !== null}
                    onClick={() => void handleExportPairing()}
                  >
                    {busy === 'pair-export' ? 'Erzeugt …' : 'Kopplungspaket erzeugen'}
                  </Button>
                </div>
                {exportedBundle ? (
                  <div className="flex flex-col gap-[8px] border-t border-line pt-[12px]">
                    <Field label="Fertiges Kopplungspaket">
                      <div className="flex gap-[8px]">
                        <TextInput readOnly value={exportedBundle} onFocus={(e) => e.currentTarget.select()} />
                        <Button variant="quiet" size="sm" onClick={() => void handleCopyBundle()}>
                          {copiedBundle ? 'Kopiert' : 'Kopieren'}
                        </Button>
                      </div>
                    </Field>
                  </div>
                ) : null}
                {pairError ? <p className="text-small text-ink">! {pairError}</p> : null}
              </div>
            )}
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}
