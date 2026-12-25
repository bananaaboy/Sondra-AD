import { progressText, type EpisodeProgress, type EpisodeState } from '../../lib/upcoming'
import type { ShapeName } from '../../lib/shapes'
import { ShapeMark } from '../ShapeArt'

/** Bernstein heisst: Sondra AD ist gerade dran. */
const LOOK: Partial<Record<EpisodeState, { shape: ShapeName; tint: string }>> = {
  loaded: { shape: 'flower', tint: 'bg-ink' },
  loading: { shape: 'burst', tint: 'bg-accent' },
  failed: { shape: 'gem', tint: 'bg-ink' },
}

/** Wie weit Sondra AD mit einer Folge ist, eine Form und ein, zwei Worte. Nichts, solange sie nur geplant ist. */
export function EpisodeMark({ progress, now, className = '' }: { progress: EpisodeProgress; now: number; className?: string }) {
  const text = progressText(progress, now)
  if (!text) return null
  const { shape, tint } = LOOK[progress.state] ?? { shape: 'circle' as const, tint: 'bg-ink/45' }
  return (
    <span data-episode-state={progress.state} className={`flex min-w-0 items-center gap-[6px] font-medium text-ink ${className}`}>
      <ShapeMark shape={shape} tint={tint} className="size-[8px]" />
      <span className="truncate">{text}</span>
    </span>
  )
}
