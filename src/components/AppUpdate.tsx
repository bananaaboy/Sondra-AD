/**
 * Updates der Windows-App: Neben dem Namen steht nur die Versionsnummer. Rechts im Kopf erscheint erst etwas, wenn eine
 * neue Fassung lädt, bereitliegt oder nicht zu bekommen ist. Im Browser gibt es nichts zu aktualisieren.
 */
import { useSyncExternalStore } from 'react'

import { WINDOWS_SETUP } from '../lib/downloads'
import type { UpdateState } from '../types'
import { Button } from './ui/primitives'
import { APP_VERSION, openWhatsNew } from './WhatsNew'

const bridge = typeof window !== 'undefined' ? window.sondraAd : undefined

interface Snapshot {
  update: UpdateState | null
  /** Jemand hat eben nach Updates gefragt: Die Antwort steht ein paar Sekunden da. */
  asked: boolean
}

let snapshot: Snapshot = { update: null, asked: false }
let listening = false
let forgetting = 0
const watchers = new Set<() => void>()

function set(patch: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...patch }
  watchers.forEach((tell) => tell())
}

function put(update: UpdateState | null | undefined) {
  if (!update?.status) return
  set({ update })
  if (!snapshot.asked || update.status === 'checking') return
  window.clearTimeout(forgetting)
  forgetting = window.setTimeout(() => set({ asked: false }), 5000)
}

function watch(tell: () => void) {
  watchers.add(tell)
  if (!listening && bridge?.updateState && bridge.onUpdate) {
    listening = true
    const ask = () => void bridge.updateState?.().then(put, () => undefined)
    bridge.onUpdate(put)
    ask()
    // Dass ein Update fertig geladen ist, meldet die App genau einmal. Geht das verloren, blieben hier ewig 100 % stehen.
    window.setInterval(() => snapshot.update?.status === 'downloading' && ask(), 3000)
  }
  return () => void watchers.delete(tell)
}

const useUpdate = () => useSyncExternalStore(watch, () => snapshot)

async function check() {
  const answer = await bridge?.checkForUpdates?.()
  set({ asked: true })
  put(answer)
}

/** Steht rechts im Kopf gerade etwas zu einem Update? Dann rückt dort der Rest zusammen. */
export function useUpdateNews(): boolean {
  const status = useUpdate().update?.status
  return status === 'downloading' || status === 'ready' || status === 'available' || status === 'error'
}

/** Die Versionsnummer neben dem Namen: in der Windows-App sucht ein Klick nach Updates, sonst zeigt er, was neu ist. */
export function VersionChip({ className = '' }: { className?: string }) {
  const { update, asked } = useUpdate()
  const canCheck = update?.status === 'idle' || update?.status === 'checking' || update?.status === 'current'
  const searching = asked && update?.status === 'checking'
  const version = `v${update?.version ?? APP_VERSION}`
  // In einem schmalen Fenster ist neben dem Namen nur Platz für ein Wort.
  const [words, word] = searching
    ? ['Suche Updates …', 'Suche …']
    : asked && update?.status === 'current'
      ? [`${version} ist aktuell`, 'aktuell']
      : [version, version]
  return (
    <button
      type="button"
      data-version-chip
      disabled={searching}
      onClick={() => (canCheck ? void check() : openWhatsNew())}
      title={canCheck ? 'Nach Updates suchen' : 'Was ist neu in dieser Version'}
      aria-live="polite"
      className={`press value whitespace-nowrap rounded-pill border border-line bg-panel-soft px-[7px] py-[1.5px] text-[11px] font-medium tracking-normal text-muted hover:border-rule hover:text-ink disabled:cursor-wait max-[419px]:hidden ${className}`}
    >
      <span className="max-sm:hidden">{words}</span>
      <span className="sm:hidden">{word}</span>
    </button>
  )
}

/** Dasselbe mit Worten, in den Einstellungen unter „Über Sondra AD“. */
export function UpdateCheckButton() {
  const { update, asked } = useUpdate()
  if (update?.status !== 'idle' && update?.status !== 'checking' && update?.status !== 'current' && update?.status !== 'error') return null
  return (
    <Button size="sm" variant="quiet" disabled={update.status === 'checking'} onClick={() => void check()}>
      {update.status === 'checking' ? 'Suche Updates …' : asked && update.status === 'current' ? 'Sondra AD ist aktuell' : 'Nach Updates suchen'}
    </Button>
  )
}

const BASE = 'press flex shrink-0 items-center gap-[8px] whitespace-nowrap rounded-nav px-[10px] py-[8px] text-small sm:px-[12px]'
const STRONG = 'bg-ink font-semibold text-on-ink hover:bg-ink-hover'
const CALM = 'bg-panel-soft text-ink hover:bg-panel-mid'

const Icon = ({ path }: { path: string }) => (
  <svg viewBox="0 0 16 16" className="size-[14px] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={path} />
  </svg>
)
// Kein Kreispfeil: Der steht gleich daneben schon für „Jetzt prüfen“.
const INSTALL = 'M8 10.4V3M4.8 6.2 8 3l3.2 3.2M3 13h10'
const WAITING = 'M8 13.4A5.4 5.4 0 1 0 8 2.6a5.4 5.4 0 0 0 0 10.8M8 5.2V8l1.9 1.3'
const FETCH = 'M8 2.6V10M4.8 6.8 8 10l3.2-3.2M3 13h10'
const TROUBLE = 'M8 13.4A5.4 5.4 0 1 0 8 2.6a5.4 5.4 0 0 0 0 10.8M8 5.3v3.2M8 10.7v.01'

/** Ganz ab mittlerer Breite, darunter ein Wort, auf dem Handy nur noch für den Bildschirmleser. */
const Words = ({ long, short = 'Update' }: { long: string; short?: string }) => (
  <>
    <span className="max-md:sr-only">{long}</span>
    <span aria-hidden className="hidden sm:inline md:hidden">
      {short}
    </span>
  </>
)

export function AppUpdateButton() {
  const { update } = useUpdate()
  if (!update) return null
  const step = `Version ${update.version} → ${update.next}`

  if (update.status === 'ready') {
    // Die Rückfrage stellt die Windows-App selbst: Nur sie weiß, ob gerade etwas lädt.
    return (
      <button type="button" data-update="ready" onClick={() => void bridge?.installUpdate?.()} className={`${BASE} ${update.waiting ? CALM : STRONG}`} title={step}>
        <Icon path={update.waiting ? WAITING : INSTALL} />
        <Words long={update.waiting ? `${update.next} folgt nach dem Download` : `Auf ${update.next} aktualisieren`} />
      </button>
    )
  }

  if (update.status === 'available' && update.download) {
    return (
      <a
        data-update="available"
        href={update.download}
        target="_blank"
        rel="noreferrer"
        className={`${BASE} ${STRONG}`}
        title={`${step}. Die neue Datei ersetzt diese; der Ordner „Sondra-AD-Daten“ daneben bleibt.`}
      >
        <Icon path={FETCH} />
        <Words long={`${update.next} herunterladen`} />
      </a>
    )
  }

  if (update.status === 'downloading') {
    return (
      <span data-update="downloading" role="status" className={`${BASE} bg-panel-soft text-prose`} title={step}>
        <Words long={`Update ${update.next} wird geladen`} />
        <span className="value">{update.percent ?? 0} %</span>
      </span>
    )
  }

  if (update.status === 'error') {
    return (
      <span data-update="error" className="flex shrink-0 items-center gap-[4px]" role="status" title={update.message}>
        <button
          type="button"
          onClick={() => void check()}
          className={`${BASE} ${CALM}`}
          aria-label={`Update nicht möglich${update.message ? `: ${update.message}` : ''}. Erneut versuchen`}
        >
          <Icon path={TROUBLE} />
          <Words long="Update nicht möglich · erneut" short="Erneut" />
        </button>
        <a
          href={update.download ?? WINDOWS_SETUP}
          target="_blank"
          rel="noreferrer"
          className="press whitespace-nowrap rounded-nav px-[8px] py-[8px] text-small text-ink underline underline-offset-4 hover:bg-panel-soft max-lg:hidden"
        >
          {update.channel === 'portable' ? 'Neueste laden' : 'Setup laden'}
        </a>
      </span>
    )
  }

  return null
}
