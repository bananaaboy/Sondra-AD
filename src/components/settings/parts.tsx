/**
 * Die Teile der Einstellungen und ihre Formen, wie in Sondra: jeder Teil hat seine eigene Form, die sein Zeichen in der
 * Spalte annimmt und die oben im Teil gross steht.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import { ART_STEPS, shapePath, type ShapeName } from '../../lib/shapes'
import type { SettingsPart } from '../../types'

export interface PartInfo {
  id: SettingsPart
  title: string
  /** Eine Zeile unter dem Titel, in der Liste und oben im Teil. */
  line: string
  shapes: [ShapeName, ShapeName, ShapeName]
  glyph: ReactNode
  /** Woran die Schnellsuche den Teil ausserdem erkennt. */
  words: string
}

export const PARTS: PartInfo[] = [
  {
    id: 'verbindung',
    title: 'Verbindung',
    line: 'Google Drive, Sondra-App, andere Geräte',
    shapes: ['cookie7', 'squircle', 'cookie4'],
    glyph: <path d="M7 18h10.5a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.7-1.3A4 4 0 0 0 7 18z" />,
    words: 'google drive anmelden trennen koppeln pairing server übernehmen import client-id oauth gerätename wrapped jahresrückblick geräte pin',
  },
  {
    id: 'downloads',
    title: 'Downloads',
    line: 'Sprache, Qualität, Speicherziel, welche Serien',
    shapes: ['flower', 'cookie9', 'clover'],
    glyph: <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" />,
    words: 'sprache ger-sub ger-dub untertitel synchronisation upgrade qualität 1080p ton audio format speicherziel nas smb webdav nextcloud ordner jellyfin plex vorrat nachladen status überwachung',
  },
  {
    id: 'betrieb',
    title: 'Dauerbetrieb',
    line: 'Autostart, Prüfintervall, gleichzeitige Downloads',
    shapes: ['cookie9', 'gem', 'flower'],
    glyph: <path d="M12 4v7.5M7.6 6.8a7 7 0 1 0 8.8 0" />,
    words: 'autostart windows tray standby ruhezustand prüfintervall takt sync bandbreite geschwindigkeit parallel gleichzeitig',
  },
  {
    id: 'zeitplan',
    title: 'Zeitplan',
    line: 'Nachtmodus und geplantes Herunterfahren',
    shapes: ['squircle', 'cookie5', 'gem'],
    glyph: <path d="M12 7.5V12l3 2M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4z" />,
    words: 'zeitfenster nacht nachts drosseln herunterfahren ausschalten energiesparen uhrzeit',
  },
  {
    id: 'meldungen',
    title: 'Meldungen',
    line: 'Windows, Discord, Telegram, ntfy, Pushover',
    shapes: ['clover', 'squircle', 'cookie9'],
    glyph: <path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5zM10 20.5h4" />,
    words: 'benachrichtigung push handy discord telegram ntfy pushover erinnerung',
  },
  {
    id: 'darstellung',
    title: 'Darstellung',
    line: 'Hell oder dunkel, Festtage',
    shapes: ['burst', 'cookie7', 'flower'],
    glyph: (
      <path d="M12 4v1.5M12 18.5V20M4 12h1.5M18.5 12H20M6.3 6.3l1 1M16.7 16.7l1 1M6.3 17.7l1-1M16.7 7.3l1-1M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" />
    ),
    words: 'theme hell dunkel dark festtage schnee weihnachten halloween ostern dekoration aussehen',
  },
  {
    id: 'erweitert',
    title: 'Erweitert',
    line: 'Hoster, Wiederholungen, Cookies, Netzwerk',
    shapes: ['gem', 'cookie4', 'burst'],
    glyph: <path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 4.8v4.4M9 14.8v4.4" />,
    words: 'hoster voe filemoon vidoza reihenfolge versuche wartezeit cookies gpu ffmpeg netzwerkadapter vpn zugangsschlüssel yt-dlp werkzeuge',
  },
  {
    id: 'ueber',
    title: 'Über Sondra AD',
    line: 'Fassung, was neu ist, Lizenzen',
    shapes: ['cookie5', 'clover', 'cookie7'],
    glyph: <path d="M12 11v5.5M12 7.6v.2M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4z" />,
    words: 'version fassung update neu changelog lizenz datenschutz',
  },
]

export const partOf = (id: SettingsPart | null): PartInfo | null => PARTS.find((part) => part.id === id) ?? null

const GLYPH = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/** Das kleine Zeichen in der Spalte: gewählt in Tinte und eigener Form, sonst nimmt es sie an, wenn man darauf zeigt. */
export function PartMark({ part, on, size = 34 }: { part: PartInfo; on: boolean; size?: number }) {
  return (
    <span aria-hidden className="relative grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <span
        className={`shape-morph absolute inset-0 [clip-path:var(--mark-rest)] group-hover:scale-[1.06] group-hover:[clip-path:var(--mark-hover)] group-active:scale-90 ${
          on ? 'bg-ink' : 'bg-panel-mid'
        }`}
        style={
          {
            '--mark-rest': shapePath(on ? part.shapes[0] : 'squircle'),
            '--mark-hover': shapePath(part.shapes[0]),
          } as CSSProperties
        }
      />
      <svg viewBox="0 0 24 24" width={size * 0.56} height={size * 0.56} className={`relative ${on ? 'text-on-ink' : 'text-ink'}`} {...GLYPH}>
        {part.glyph}
      </svg>
    </span>
  )
}

/** Das Bild oben im Teil: drei Formen, die bei jeder Wahl darunter kurz mitgehen und eine Form weiterrücken. */
export function PartArt({ part, size, beat }: { part: PartInfo; size: number; beat: number }) {
  const [step, setStep] = useState(0)
  const [pressed, setPressed] = useState(false)
  const [bump, setBump] = useState(false)
  const seen = useRef(beat)
  useEffect(() => {
    if (seen.current === beat) return undefined
    seen.current = beat
    setStep((value) => value + 1)
    setBump(true)
    const timer = window.setTimeout(() => setBump(false), 170)
    return () => window.clearTimeout(timer)
  }, [beat])
  const shapes: ShapeName[] = [
    part.shapes[0],
    step % 2 ? ART_STEPS[(step + 3) % ART_STEPS.length] : part.shapes[1],
    step ? ART_STEPS[step % ART_STEPS.length] : part.shapes[2],
  ]
  const layers = [
    { scale: 1, tint: 'bg-panel-soft' },
    { scale: 0.72, tint: 'bg-panel-mid' },
    { scale: 0.46, tint: 'bg-accent' },
  ]
  const squeeze = pressed ? 0.88 : bump ? 1.08 : 1
  return (
    <span
      aria-hidden
      data-part-art={step}
      className="relative grid shrink-0 cursor-pointer touch-manipulation select-none place-items-center"
      style={{ width: size, height: size }}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => {
        if (pressed) setStep((value) => value + 1)
        setPressed(false)
      }}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
    >
      {layers.map((layer, index) => (
        <span
          key={index}
          className={`shape-morph absolute ${layer.tint}`}
          style={{
            width: size * layer.scale,
            height: size * layer.scale,
            clipPath: shapePath(shapes[index]),
            transform: `scale(${index === 0 ? squeeze : 1 + (squeeze - 1) * (1 + index * 0.4)})`,
            transitionDelay: `${index * 30}ms`,
          }}
        />
      ))}
      <svg viewBox="0 0 24 24" width={size * 0.26} height={size * 0.26} className="relative text-on-accent" {...GLYPH} strokeWidth={2}>
        {part.glyph}
      </svg>
    </span>
  )
}

/** Ein paar Möglichkeiten, von denen eine gilt, als Pillen. */
export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <div className="flex flex-col gap-[8px]">
      <span className="text-small text-prose">{label}</span>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-[6px]">
        {options.map((option) => {
          const on = option.value === value
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(option.value)}
              className={`press rounded-pill px-[14px] py-[6px] text-small transition-colors ${
                on ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-ink hover:bg-panel-mid'
              }`}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Eine Gruppe im Teil: eigene Überschrift und Luft darüber, eine Linie nur zwischen den Gruppen. */
export function Group({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-[14px] border-t border-rule/60 pt-[20px] first:border-t-0 first:pt-0">
      {title || action ? (
        <div className="flex flex-wrap items-center justify-between gap-[8px]">
          {title ? <h4 className="m-0 text-body font-semibold text-ink">{title}</h4> : <span />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  )
}
