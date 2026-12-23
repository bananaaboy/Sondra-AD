/** Die sieben Bereiche: Name, ein Satz, Zeichen (24er-Feld) und die drei Formen ihres Kopfes. */
import type { ReactNode } from 'react'

import type { ShapeName } from '../lib/shapes'
import type { PanelId } from '../types'

export interface PanelMeta {
  id: PanelId
  label: string
  summary: string
  glyph: ReactNode
  /** Aussen, Mitte, Kern – zwei Nachbarn in der Reiterleiste tragen nie dasselbe Bild. */
  shapes: [ShapeName, ShapeName, ShapeName]
}

export const PANELS: PanelMeta[] = [
  {
    id: 'uebersicht',
    label: 'Übersicht',
    summary: 'Status, nächste Prüfung, aktive Downloads und Speicherstand',
    shapes: ['cookie9', 'squircle', 'flower'],
    glyph: <path d="M4 12.5h3.5l2.5-6 4 11 2.5-5H20" />,
  },
  {
    id: 'merkliste',
    label: 'Merkliste',
    summary: 'Serien überwachen, Stand abgleichen und Einzelregeln festlegen',
    shapes: ['clover', 'cookie9', 'squircle'],
    glyph: <path d="M7 4.5h10a1 1 0 0 1 1 1V20l-6-3.6L6 20V5.5a1 1 0 0 1 1-1z" />,
  },
  {
    id: 'kalender',
    label: 'Kalender',
    summary: 'Die Woche auf einen Blick: Sendetage Ihrer Serien und eigene Termine mit Erinnerung',
    shapes: ['squircle', 'cookie7', 'gem'],
    glyph: (
      <>
        <rect x="4" y="5.5" width="16" height="14.5" rx="3" />
        <path d="M4 10.5h16M8.5 3.5v4M15.5 3.5v4" />
      </>
    ),
  },
  {
    id: 'warteschlange',
    label: 'Warteschlange',
    summary: 'Laufende Downloads, Wiederholungen und manuelle Adressen',
    shapes: ['flower', 'squircle', 'cookie4'],
    glyph: <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" />,
  },
  {
    id: 'speicher',
    label: 'Speicher & Archiv',
    summary: 'Löschgrenzen, Google-Drive-Kontingent und Inaktivitäts-Archiv',
    shapes: ['gem', 'cookie5', 'clover'],
    glyph: (
      <>
        <rect x="3.5" y="5" width="17" height="5" rx="1.6" />
        <path d="M5.5 10v7.5a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V10M10 14h4" />
      </>
    ),
  },
  {
    id: 'protokoll',
    label: 'Protokoll',
    summary: 'Lückenloses Verzeichnis aller Prüfungen, Hoster-Wechsel und Fehler',
    shapes: ['cookie7', 'squircle', 'burst'],
    glyph: <path d="M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" />,
  },
  {
    id: 'einstellungen',
    label: 'Einstellungen',
    summary: 'Verbindung zu Sondra, Downloads, Dauerbetrieb und Darstellung',
    shapes: ['cookie5', 'flower', 'cookie9'],
    glyph: <path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 4.8v4.4M9 14.8v4.4" />,
  },
]

export const panelMeta = (id: PanelId): PanelMeta => PANELS.find((entry) => entry.id === id) ?? PANELS[0]
