/**
 * Der Kopf einer Seite, wie seit Sondra 1.3.7 auf jeder Seite: ein getönter Block mit den Formen der Seite und ihrem
 * Zeichen, dem Namen, einem Satz, höchstens einer Zeile Zahlen und rechts den wenigen Aktionen.
 */
import type { ReactNode } from 'react'

import type { ShapeName } from '../lib/shapes'
import type { PanelId } from '../types'
import { panelMeta } from './panelMeta'
import { ShapeArt, ShapeMark } from './ShapeArt'

export interface PageFact {
  value: string
  label: string
}

export function PageHead({
  art,
  title,
  line,
  facts,
  actions,
  live = false,
}: {
  art: ReactNode
  title: string
  line?: ReactNode
  facts?: PageFact[]
  actions?: ReactNode
  /** Der Satz wechselt mit dem, was die Seite zeigt: ein Bildschirmleser hört es. */
  live?: boolean
}) {
  return (
    <div
      data-page-head
      className="flex flex-wrap items-start gap-x-[18px] gap-y-[14px] rounded-card bg-panel-soft px-[16px] py-[16px] sm:items-center sm:px-[22px] sm:py-[20px]"
    >
      {art}
      <div className="min-w-0 flex-1 basis-[220px]">
        <h2 className="display-md">{title}</h2>
        {line ? (
          <p className="mt-[2px] max-w-[68ch] text-body text-prose" aria-live={live ? 'polite' : undefined}>
            {line}
          </p>
        ) : null}
        {facts && facts.length > 0 ? (
          <p className="mt-[8px] flex max-w-none flex-wrap gap-x-[16px] gap-y-[2px] text-small text-prose" data-page-facts>
            {facts.map((fact) => (
              <span key={fact.label}>
                <span className="value font-semibold text-ink">{fact.value}</span> {fact.label}
              </span>
            ))}
          </p>
        ) : null}
      </div>
      {actions ? <div className="flex w-full flex-wrap items-center gap-[8px] sm:w-auto">{actions}</div> : null}
    </div>
  )
}

/** Der Kopf eines Bereichs mit seinen eigenen Formen. */
export function PanelHead({
  panel,
  title,
  ...rest
}: { panel: PanelId; title?: string } & Omit<Parameters<typeof PageHead>[0], 'art' | 'title'>) {
  const meta = panelMeta(panel)
  return <PageHead art={<ShapeArt shapes={meta.shapes} glyph={meta.glyph} onTint />} title={title ?? meta.label} {...rest} />
}

/** Eine Überschrift innerhalb einer Seite, mit ihrer stillen Form davor. */
export function MarkedHeading({
  shape = 'squircle',
  children,
  className = '',
}: {
  shape?: ShapeName
  children: ReactNode
  className?: string
}) {
  return (
    <h3 className={`m-0 flex items-center gap-[10px] text-subheading font-semibold text-ink ${className}`}>
      <ShapeMark shape={shape} />
      {children}
    </h3>
  )
}
