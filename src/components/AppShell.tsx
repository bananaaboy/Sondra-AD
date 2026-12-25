import { useMemo } from 'react'
import type { ThemeChoice } from '../lib/theme'
import type { PanelId } from '../types'
import { useAppStore } from '../state/appStore'
import { AppUpdateButton, useUpdateNews, VersionChip } from './AppUpdate'
import { OPEN_PALETTE_EVENT } from './CommandPalette'
import { PANELS } from './panelMeta'
import { ResponsiveTabBar } from './ResponsiveTabBar'
import { APP_VERSION, openWhatsNew } from './WhatsNew'
import { ThemeToggle } from './ThemeToggle'
import { Badge, Button } from './ui/primitives'

/** Das Zeichen von Sondra, die beiden unteren Balken in Bernstein: Sondra AD. */
export function SondraMark({ className = 'h-[26px] w-[26px]' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={`shrink-0 fill-current ${className}`} aria-hidden>
      <rect x="9" y="5.35" width="13.99" height="3.3" rx="1.65" />
      <rect x="7.73" y="9.85" width="20.95" height="3.3" rx="1.65" />
      <rect x="4.6" y="14.35" width="22.8" height="3.3" rx="1.65" />
      <g className="fill-accent">
        <rect x="3.33" y="18.85" width="20.95" height="3.3" rx="1.65" />
        <rect x="9" y="23.35" width="13.99" height="3.3" rx="1.65" />
      </g>
    </svg>
  )
}

export function DriveIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={`shrink-0 ${className}`} fill="none" aria-hidden>
      <path
        d="M4.6 12.6H4a3 3 0 01-.4-6 4.2 4.2 0 018.1-.9 3.2 3.2 0 01.3 6.4h-.6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8 13.6V8.4M5.9 10.3L8 8.2l2.1 2.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function Logo({ onClick, chipClass }: { onClick?: () => void; chipClass?: string }) {
  const setPanel = useAppStore((s) => s.setPanel)
  return (
    <h1 className="m-0 flex items-center gap-[8px] text-ink">
      <button
        type="button"
        onClick={() => (onClick ? onClick() : setPanel('uebersicht'))}
        className="press flex items-center gap-[8px] rounded-nav text-ink"
      >
        <SondraMark />
        <span className="font-wordmark text-[25px] font-light tracking-[-0.01em]">Sondra</span>
        <Badge tone="accent">AD</Badge>
      </button>
      <VersionChip className={chipClass} />
    </h1>
  )
}

export function PanelTabs() {
  const panel = useAppStore((s) => s.panel)
  const setPanel = useAppStore((s) => s.setPanel)
  const queue = useAppStore((s) => s.queue)

  const queueCount = queue.filter(
    (q) =>
      q.status === 'downloading' ||
      q.status === 'uploading' ||
      q.status === 'queued' ||
      q.status === 'retrying' ||
      q.status === 'failed',
  ).length

  const items = useMemo(
    () =>
      PANELS.map((entry) => ({
        id: entry.id,
        label: entry.label,
        summary: entry.summary,
        glyph: entry.glyph,
        badge: entry.id === 'warteschlange' ? queueCount : 0,
      })),
    [queueCount],
  )

  return (
    <ResponsiveTabBar
      items={items}
      activeId={panel}
      onSelect={(id) => setPanel(id as PanelId)}
      tabAttr="data-tab"
      menuLabel="Weitere Bereiche"
    />
  )
}

const ON_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** Öffnet die Schnellsuche; daneben steht das Kürzel, mit dem es ohne Maus geht. */
function SearchButton() {
  const ready = useAppStore((s) => s.ready && !s.authRequired)
  if (!ready) return null
  return (
    <button
      type="button"
      data-open-search
      onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
      title={`Schnellsuche (${ON_MAC ? '⌘K' : 'Strg+K'})`}
      aria-label="Schnellsuche öffnen"
      className="press flex h-[36px] min-w-[36px] shrink-0 items-center justify-center gap-[8px] rounded-nav text-small text-ink hover:bg-panel-soft sm:h-[34px] sm:px-[10px] lg:bg-panel-soft lg:hover:bg-panel-mid"
    >
      <svg viewBox="0 0 16 16" className="size-[15px]" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
        <circle cx="7" cy="7" r="4.4" />
        <path d="M10.4 10.4L14 14" />
      </svg>
      <span className="hidden lg:inline">Suchen</span>
      <kbd className="value hidden rounded-[6px] bg-canvas px-[6px] py-[1px] text-micro text-prose lg:inline">{ON_MAC ? '⌘K' : 'Strg K'}</kbd>
    </button>
  )
}

export function Header({
  themeChoice,
  onThemeChange,
}: {
  themeChoice: ThemeChoice
  onThemeChange: (choice: ThemeChoice) => void
}) {
  const drive = useAppStore((s) => s.drive)
  const checking = useAppStore((s) => s.checking)
  const checkNow = useAppStore((s) => s.checkNow)
  const openSettings = useAppStore((s) => s.openSettings)

  const driveConnected = Boolean(drive?.connected)
  // Kommt ein Update dazu, bleibt von den ständigen Knöpfen früher nur das Zeichen.
  const news = useUpdateNews()
  const words = news ? 'max-lg:sr-only' : 'max-sm:sr-only'

  return (
    <header className="sticky top-0 z-30 border-b-2 border-rule bg-canvas/95 backdrop-blur-md">
      <div aria-hidden className="h-[3px] bg-accent" />
      <div className="shell flex items-center justify-between gap-[8px] pt-[10px] sm:gap-[16px] sm:pt-[12px]">
        <Logo chipClass={news ? 'max-sm:hidden' : ''} />
        <div className="flex min-w-0 items-center gap-[4px] sm:gap-[8px]">
          <SearchButton />
          <button
            type="button"
            onClick={() => openSettings('verbindung')}
            title={
              driveConnected
                ? `Google Drive verbunden${drive?.account?.email ? ` (${drive.account.email})` : ''}`
                : 'Bei Google anmelden, um mit Sondra zu synchronisieren'
            }
            className={`press flex shrink-0 items-center gap-[8px] whitespace-nowrap rounded-nav px-[8px] py-[8px] text-small text-ink ring-1 ring-inset ring-rule hover:bg-panel-soft sm:px-[12px] ${news ? 'max-[419px]:hidden' : ''}`}
          >
            <DriveIcon />
            <span className={words}>{driveConnected ? 'Drive' : 'Drive anmelden'}</span>
          </button>

          <Button
            variant="quiet"
            size="sm"
            disabled={checking}
            onClick={() => void checkNow().catch(() => {})}
            title="Jetzt nach neuen Folgen sehen"
            className="shrink-0 whitespace-nowrap"
          >
            <svg viewBox="0 0 16 16" className={`size-[14px] ${checking ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7" />
              <path d="M13.4 2.2v2.6h-2.6" />
            </svg>
            <span className={words}>{checking ? 'Prüft …' : 'Jetzt prüfen'}</span>
          </Button>

          {typeof window !== 'undefined' && window.sondraAd?.isDesktopApp ? (
            <button
              type="button"
              onClick={() => void window.sondraAd?.hideToTray()}
              title="In den System-Tray minimieren"
              aria-label="In den System-Tray minimieren"
              className="press flex size-[32px] shrink-0 items-center justify-center rounded-nav text-ink hover:bg-panel-soft max-md:hidden"
            >
              <svg viewBox="0 0 16 16" className="size-[14px]" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 12.5h10M8 3v7M5.2 7.2 8 10l2.8-2.8" />
              </svg>
            </button>
          ) : null}

          <AppUpdateButton />
          <ThemeToggle choice={themeChoice} onChange={onThemeChange} />
        </div>
      </div>

      <nav aria-label="Bereiche" className="shell mt-[8px] sm:mt-[12px]">
        <PanelTabs />
      </nav>
    </header>
  )
}

const FOOT_LINK = 'text-ink underline underline-offset-[3px] hover:no-underline'

export function Footer() {
  const drive = useAppStore((s) => s.drive)
  const tools = useAppStore((s) => s.tools)
  const facts = [
    `yt-dlp ${tools?.ytdlpAvailable ? tools.ytdlpVersion || 'bereit' : 'wird bei Bedarf geladen'}`,
    tools?.ffmpegAvailable ? (tools.gpuEncoder ? `FFmpeg mit GPU (${tools.gpuEncoder})` : 'FFmpeg bereit') : 'ohne FFmpeg',
    drive?.connected ? 'Google Drive verbunden' : 'nur auf diesem Gerät',
  ]

  return (
    <footer className="shell mt-[40px] flex flex-wrap items-baseline justify-between gap-x-[24px] gap-y-[10px] border-t border-line py-[24px] text-small text-muted">
      <p className="m-0 flex flex-wrap items-center gap-x-[16px] gap-y-[4px]">
        <button type="button" onClick={openWhatsNew} className={FOOT_LINK}>
          Was ist neu in {APP_VERSION}
        </button>
        <a className={FOOT_LINK} href="./datenschutz.html">
          Datenschutz
        </a>
        <a className={FOOT_LINK} href="./lizenz.html">
          Lizenzen
        </a>
      </p>
      <p className="value m-0 max-w-none text-micro">{facts.join(' · ')}</p>
    </footer>
  )
}
