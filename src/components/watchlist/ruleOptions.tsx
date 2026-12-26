/** Was sich je Serie regeln lässt – im Fenster für eine Serie und in dem für mehrere dieselben Worte. */
import type { AniworldLanguagePref, BacklogMode, VideoFilePref } from '../../types'

type Option<T> = { value: T; label: string }

export const RULE_LANGUAGES: Option<AniworldLanguagePref>[] = [
  { value: 'auto', label: 'Automatisch' },
  { value: 'ger_sub', label: 'Deutsch Untertitel (Ger-Sub)' },
  { value: 'ger_dub', label: 'Deutsch Synchronisation (Ger-Dub)' },
  { value: 'eng_sub', label: 'Englisch Untertitel (Eng-Sub)' },
]

export const RULE_MODES: Option<'video' | 'audio'>[] = [
  { value: 'video', label: 'Video' },
  { value: 'audio', label: 'Nur Ton' },
]

export const RULE_QUALITIES: Option<VideoFilePref>[] = [
  { value: 'best', label: 'Beste verfügbare' },
  { value: '1080p', label: '1080p (Full HD)' },
  { value: '720p', label: '720p (HD)' },
  { value: '480p', label: '480p (Kompakt)' },
]

export const RULE_BACKLOG: Option<BacklogMode>[] = [
  { value: 'from_current', label: 'Ungesehene ab aktuellem Stand + neue Releases' },
  { value: 'new_only', label: 'Nur neu erscheinende Folgen' },
  { value: 'all_unwatched', label: 'Alle ungesehenen Folgen aller Staffeln' },
]

export const optionTags = (options: { value: string | number; label: string }[]) =>
  options.map(({ value, label }) => (
    <option key={value} value={value}>
      {label}
    </option>
  ))
