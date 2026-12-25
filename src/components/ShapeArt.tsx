/**
 * Die Formen aus Sondra (Sperrbildschirm, Einstellungen, „Was ist neu“) für die Seiten von Sondra AD: drei Lagen, jede
 * eine eigene Form, in der Mitte das Zeichen der Seite. Sie kommen einmal herein (`shape-in`) und stehen dann still.
 *
 * Der Kern ist hier Bernstein statt Tinte – daran erkennt man auf jeder Seite, dass man in Sondra AD ist.
 */
import type { CSSProperties, ReactNode } from 'react'
import { shapePath, type ShapeName } from '../lib/shapes'

const LAYERS = [
  { scale: 1, turn: 10, tint: 'bg-panel-soft' },
  { scale: 0.72, turn: -14, tint: 'bg-panel-mid' },
  { scale: 0.46, turn: 22, tint: 'bg-accent' },
]

/** The picture at the top of a page. The size comes from the class (`size-[…]`), so it can change with the width. */
export function ShapeArt({ shapes, glyph, className = 'size-[56px] sm:size-[72px]', onTint = false }: { shapes: [ShapeName, ShapeName, ShapeName]; glyph?: ReactNode; className?: string; /** On a tinted block the outer shape takes the page's colour, else it would vanish into the tint. */ onTint?: boolean }) {
  return (
    <span aria-hidden data-shape-art className={`relative grid shrink-0 place-items-center ${className}`}>
      {LAYERS.map((layer, index) => (
        <span
          key={index}
          className="shape-in absolute"
          style={
            {
              width: `${layer.scale * 100}%`,
              height: `${layer.scale * 100}%`,
              clipPath: shapePath(shapes[index]),
              rotate: `${layer.turn}deg`,
              animationDelay: `${index * 60}ms`,
            } as CSSProperties
          }
        >
          <span className={`absolute inset-0 ${onTint && index === 0 ? 'bg-canvas' : layer.tint}`} />
        </span>
      ))}
      {glyph ? (
        <svg viewBox="0 0 24 24" className="relative size-[26%] text-on-accent" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          {glyph}
        </svg>
      ) : null}
    </span>
  )
}

/** One still shape — before a heading, on a status, in a row. */
export function ShapeMark({ shape, tint = 'bg-panel-mid', className = 'size-[14px]', children }: { shape: ShapeName; tint?: string; className?: string; children?: ReactNode }) {
  return (
    <span aria-hidden className={`relative inline-grid shrink-0 place-items-center ${className}`}>
      <span className={`absolute inset-0 ${tint}`} style={{ clipPath: shapePath(shape) }} />
      {children ? <span className="relative grid place-items-center">{children}</span> : null}
    </span>
  )
}

/** Each state of a series has its shape, the same on the Merkliste, in the Kalender and in Sondra. */
export function stateShape(state: string): ShapeName {
  switch (state) {
    case 'watching':
    case 'reading':
      return 'cookie9'
    case 'ongoing':
      return 'burst'
    case 'hiatus':
      return 'cookie5'
    case 'upcoming':
      return 'cookie7'
    case 'later':
      return 'squircle'
    case 'paused':
      return 'clover'
    case 'done':
      return 'flower'
    case 'dropped':
      return 'gem'
    default:
      return 'circle'
  }
}

/**
 * A shape with a sign that a hand touches: a squircle at rest; pointed at — the nearest `group` is the trigger — it slides into its own shape
 * on the spring and takes the ink, pressed it gives way. The same as a part of the settings (`PartMark`). Still
 * until touched, so a page of them costs nothing while it scrolls.
 */
export function TouchMark({
  shape,
  rest = 'squircle',
  size = 40,
  on = false,
  tint = 'bg-panel-mid',
  children,
}: {
  shape: ShapeName
  rest?: ShapeName
  size?: number
  /** Chosen: in ink and its own shape already. */
  on?: boolean
  /** The fill at rest; on a tinted tile the page's own colour keeps it seen. */
  tint?: string
  children: ReactNode
}) {
  return (
    <span aria-hidden className="relative grid shrink-0 place-items-center" style={{ width: size, height: size }}>
      <span
        className={`shape-morph absolute inset-0 [clip-path:var(--mark-rest)] group-hover:[clip-path:var(--mark-hover)] group-hover:scale-[1.06] group-focus-visible:[clip-path:var(--mark-hover)] group-active:scale-90 ${on ? 'bg-ink' : `${tint} group-hover:bg-ink group-focus-visible:bg-ink`}`}
        style={{ '--mark-rest': shapePath(on ? shape : rest), '--mark-hover': shapePath(shape) } as CSSProperties}
      />
      <span className={`relative grid place-items-center transition-[color,transform] duration-200 group-active:scale-90 ${on ? 'text-on-ink' : 'text-ink group-hover:text-on-ink group-focus-visible:text-on-ink'}`}>{children}</span>
    </span>
  )
}
