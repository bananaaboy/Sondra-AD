/** Regeln für mehrere Serien auf einmal: Nur was hier gewählt wird, ändert sich an ihnen. */
import { useState } from 'react'

import { useAppStore } from '../../state/appStore'
import type { SavedLinkItem, SeriesOverride } from '../../types'
import { Button, Dialog, Field, Select } from '../ui/primitives'
import { optionTags, RULE_BACKLOG, RULE_LANGUAGES, RULE_MODES, RULE_QUALITIES } from './ruleOptions'

type RuleKey = 'enabled' | 'language' | 'videoPref' | 'mode' | 'backlogMode' | 'lookaheadLimit' | 'maxStorageGb'
type RuleField = { key: RuleKey; label: string; standard: string; options: { value: string | number | boolean; label: string }[] }

const FIELDS: RuleField[] = [
  {
    key: 'enabled',
    label: 'Auto-Download',
    standard: 'Nach dem Status der Serie',
    options: [
      { value: true, label: 'An' },
      { value: false, label: 'Aus' },
    ],
  },
  { key: 'language', label: 'Wunschsprache', standard: 'Globale Einstellung nutzen', options: RULE_LANGUAGES },
  { key: 'videoPref', label: 'Videoqualität', standard: 'Globale Einstellung nutzen', options: RULE_QUALITIES },
  { key: 'mode', label: 'Modus', standard: 'Globale Einstellung nutzen', options: RULE_MODES },
  { key: 'backlogMode', label: 'Umfang beim Nachladen', standard: 'Globale Einstellung nutzen', options: RULE_BACKLOG },
  {
    key: 'lookaheadLimit',
    label: 'Vorrat je Serie',
    standard: 'Globale Einstellung nutzen',
    options: [{ value: 0, label: 'Unbegrenzt' }, ...[1, 2, 3, 5, 10, 20].map((value) => ({ value, label: value === 1 ? '1 Folge' : `${value} Folgen` }))],
  },
  {
    key: 'maxStorageGb',
    label: 'Speicherbudget je Serie',
    standard: 'Unbegrenzt',
    options: [5, 10, 20, 50, 100].map((value) => ({ value, label: `${value} GB` })),
  },
]

const KEEP = 'keep'
const STANDARD = 'standard'

const seriesCount = (count: number) => (count === 1 ? '1 Serie' : `${count} Serien`)

/** Die Leiste am unteren Rand, solange ausgewählt wird. */
export function PickBar({
  count,
  allPicked,
  onAll,
  onRules,
  onDone,
}: {
  count: number
  allPicked: boolean
  onAll: () => void
  onRules: () => void
  onDone: () => void
}) {
  return (
    <div
      role="toolbar"
      aria-label="Auswahl"
      className="sticky bottom-[16px] z-20 flex flex-wrap items-center justify-between gap-[10px] rounded-card bg-raised px-[16px] py-[10px] shadow-xl ring-1 ring-rule"
    >
      <p role="status" className="m-0 text-small font-semibold text-ink">
        {count === 0 ? 'Serien ankreuzen' : `${seriesCount(count)} gewählt`}
      </p>
      <div className="flex flex-wrap items-center gap-[8px]">
        <Button variant="ghost" size="sm" title="Gilt für alles, was der Filter gerade zeigt." onClick={onAll}>
          {allPicked ? 'Keine' : 'Alle'}
        </Button>
        <Button variant="quiet" size="sm" onClick={onDone}>
          Abbrechen
        </Button>
        <Button size="sm" disabled={count === 0} onClick={onRules}>
          Regeln anpassen
        </Button>
      </div>
    </div>
  )
}

export function BulkRulesDialog({ items, onClose, onDone }: { items: SavedLinkItem[]; onClose: () => void; onDone: () => void }) {
  const patchSeriesOverrides = useAppStore((s) => s.patchSeriesOverrides)
  /** Je Feld die Nummer der Möglichkeit; was fehlt, bleibt unverändert. */
  const [chosen, setChosen] = useState<Partial<Record<RuleKey, string>>>({})
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const changed = FIELDS.filter(({ key }) => (chosen[key] ?? KEEP) !== KEEP)

  const save = async (patch: { [K in keyof SeriesOverride]?: SeriesOverride[K] | null } | null) => {
    setSaving(true)
    setProblem(null)
    try {
      await patchSeriesOverrides(
        items.map(({ id }) => id),
        patch,
      )
      onDone()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  const apply = () =>
    save(Object.fromEntries(changed.map(({ key, options }) => [key, chosen[key] === STANDARD ? null : options[Number(chosen[key])].value])))

  return (
    <Dialog open onClose={onClose} title={`Regeln für ${seriesCount(items.length)}`} size="md">
      <div className="flex flex-col gap-[18px]">
        <p className="m-0 line-clamp-2 max-w-none text-small text-prose" title={items.map(({ title }) => title).join(', ')}>
          {items.map(({ title }) => title).join(', ')}
        </p>

        <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2">
          {FIELDS.map(({ key, label, standard, options }) => (
            <Field key={key} label={label}>
              <Select value={chosen[key] ?? KEEP} onChange={(e) => setChosen((now) => ({ ...now, [key]: e.target.value }))}>
                <option value={KEEP}>Unverändert</option>
                <option value={STANDARD}>{standard}</option>
                {optionTags(options.map((option, index) => ({ value: index, label: option.label })))}
              </Select>
            </Field>
          ))}
        </div>

        <p className="m-0 max-w-none text-small text-muted">Regeln für einzelne Staffeln bleiben. Die stellen Sie bei der Serie selbst ein.</p>

        {problem ? (
          <p role="alert" className="m-0 max-w-none text-small text-ink">
            {problem}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-[12px] border-t border-line pt-[16px]">
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            title="Nimmt diesen Serien alle eigenen Regeln, auch die für einzelne Staffeln."
            onClick={() => void save(null)}
          >
            Alle eigenen Regeln entfernen
          </Button>
          <div className="flex items-center gap-[10px]">
            <Button variant="quiet" size="sm" onClick={onClose}>
              Abbrechen
            </Button>
            <Button size="sm" disabled={saving || changed.length === 0} onClick={() => void apply()}>
              {saving ? 'Speichert …' : `Für ${seriesCount(items.length)} übernehmen`}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
