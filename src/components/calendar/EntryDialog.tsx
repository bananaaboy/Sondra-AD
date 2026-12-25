/** Das Formular für einen Eintrag: ein eigener Termin oder eine Serie mit ihrem Sendetag, wie in Sondra. */
import { useEffect, useState } from 'react'

import { isTime, REMIND_OPTIONS, REPEAT_OPTIONS, todayYmd, WEEKDAYS_LONG, type Airing, type CalEvent, type Repeat } from '../../lib/calendar'
import { isConcealed } from '../../lib/locked'
import { useAppStore } from '../../state/appStore'
import type { SavedLinkItem } from '../../types'
import { Button, Dialog, Field, Problem, Reveal, Select, TextInput } from '../ui/primitives'

type EventDraft = { mode: 'event'; id: string; title: string; date: string; time: string; endTime: string; repeat: Repeat; remind: string; note: string }
type SeriesDraft = {
  mode: 'series'
  id: string
  /** Aus einem Eintrag geöffnet: Die Serie steht fest. */
  editing: boolean
  weekday: number
  time: string
  remind: string
  from: string
  until: string
  returnDate: string
  returnNote: string
}
export type Draft = EventDraft | SeriesDraft

const remindValue = (remind: number | undefined) => (remind === undefined ? '' : String(remind))
const remindOf = (value: string) => (value === '' ? undefined : Number(value))

export const eventDraft = (event: Partial<CalEvent> & { date: string }): EventDraft => ({
  mode: 'event',
  id: event.id ?? '',
  title: event.title ?? '',
  date: event.date,
  time: event.time ?? '',
  endTime: event.endTime ?? '',
  repeat: event.repeat ?? 'none',
  remind: remindValue(event.remind),
  note: event.note ?? '',
})

export const seriesDraft = (id: string, airing: Airing = {}, editing = false): SeriesDraft => ({
  mode: 'series',
  id,
  editing,
  weekday: airing.weekday ?? 0,
  time: airing.time ?? '',
  remind: remindValue(airing.remind),
  from: airing.from ?? '',
  until: airing.until ?? '',
  returnDate: airing.returnDate ?? '',
  returnNote: airing.returnNote ?? '',
})

/** Auswahl in einer Reihe, wie `ChoiceRow` in Sondra. */
function ChoiceRow<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string; title?: string }[]; onChange: (next: T) => void }) {
  return (
    <div role="radiogroup" className="inline-flex flex-wrap gap-[4px] self-start rounded-pill bg-panel-soft p-[3px]">
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={`press rounded-pill px-[12px] py-[5px] text-small font-medium ${active ? 'bg-ink text-on-ink' : 'text-prose hover:text-ink'}`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function RemindSelect({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (value: string) => void }) {
  return (
    <Select disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)}>
      {REMIND_OPTIONS.map((option) => (
        <option key={String(option.value)} value={option.value === null ? '' : String(option.value)}>
          {option.label}
        </option>
      ))}
    </Select>
  )
}

export function EntryDialog({
  draft,
  series,
  onClose,
  onOpenSeries,
}: {
  draft: Draft | null
  /** Die Serien zur Auswahl; die erste ist vorgeschlagen. */
  series: SavedLinkItem[]
  onClose: () => void
  onOpenSeries: (id: string) => void
}) {
  const airing = useAppStore((state) => state.calendar.airing)
  const saveCalendarEvent = useAppStore((state) => state.saveCalendarEvent)
  const deleteCalendarEvent = useAppStore((state) => state.deleteCalendarEvent)
  const setSeriesAiring = useAppStore((state) => state.setSeriesAiring)
  const [form, setForm] = useState<Draft | null>(draft)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useEffect(() => {
    setForm(draft)
    setProblem(null)
    setConfirmDelete(false)
  }, [draft])

  if (!form) {
    return (
      <Dialog open={false} onClose={onClose} title="Eintrag" size="md">
        {null}
      </Dialog>
    )
  }

  const isSeries = form.mode === 'series'
  const editing = isSeries ? form.editing : Boolean(form.id)
  const patch = (next: Partial<EventDraft> | Partial<SeriesDraft>) => setForm({ ...form, ...next } as Draft)

  /** Speichert, was gewählt ist; gibt zurück, was daran noch nicht geht. */
  const save = async (): Promise<string | void> => {
    if (form.mode === 'event') {
      if (!form.title.trim()) return 'Geben Sie dem Eintrag einen Namen.'
      if (!form.date) return 'Wählen Sie ein Datum.'
      if (form.remind !== '' && !isTime(form.time)) return 'Für eine Erinnerung braucht der Eintrag eine Uhrzeit.'
      if (form.endTime && isTime(form.time) && form.endTime <= form.time) return 'Das Ende liegt vor dem Anfang.'
      await saveCalendarEvent({
        id: form.id || undefined,
        title: form.title,
        date: form.date,
        time: isTime(form.time) ? form.time : undefined,
        endTime: isTime(form.endTime) ? form.endTime : undefined,
        repeat: form.repeat,
        note: form.note,
        remind: remindOf(form.remind),
      })
      return
    }
    if (!form.id) return 'Wählen Sie eine Serie.'
    if (form.remind !== '' && !isTime(form.time)) return 'Für eine Erinnerung braucht die Serie eine Sendezeit.'
    if (form.from && form.until && form.until < form.from) return 'Das Enddatum vor der Pause liegt vor dem Startdatum.'
    if (form.until && form.returnDate && form.returnDate <= form.until) return 'Das Rückkehrdatum muss nach dem Enddatum vor der Pause liegen.'
    await setSeriesAiring(form.id, {
      // Was eine neuere Sondra-App dazu gespeichert hat, bleibt stehen.
      ...airing[form.id],
      weekday: form.weekday,
      time: isTime(form.time) ? form.time : undefined,
      remind: remindOf(form.remind),
      from: form.from || undefined,
      until: form.until || undefined,
      returnDate: form.returnDate || undefined,
      returnNote: form.returnNote.trim() || undefined,
    })
  }

  const run = async (work: () => Promise<string | void>, failed: string) => {
    if (busy) return
    setBusy(true)
    const wrong = await work().catch(() => failed)
    setBusy(false)
    if (wrong) setProblem(wrong)
    else onClose()
  }

  const remove = () => (isSeries ? setSeriesAiring(form.id, null) : deleteCalendarEvent(form.id))

  return (
    <Dialog open onClose={onClose} title={editing ? 'Eintrag ändern' : 'Neuer Eintrag'} size="md">
      <form
        className="flex flex-col gap-[16px]"
        onSubmit={(event) => {
          event.preventDefault()
          void run(save, 'Der Eintrag konnte nicht gespeichert werden.')
        }}
      >
        {!editing ? (
          <ChoiceRow
            value={form.mode}
            options={[
              { value: 'event', label: 'Termin' },
              { value: 'series', label: 'Serie, die jede Woche läuft', title: 'Eine Serie der Merkliste mit ihrem Sendetag' },
            ]}
            onChange={(mode) => {
              if (mode === form.mode) return
              setProblem(null)
              setForm(mode === 'event' ? eventDraft({ date: todayYmd() }) : seriesDraft(series[0]?.id ?? '', airing[series[0]?.id ?? '']))
            }}
          />
        ) : null}

        {form.mode === 'event' ? (
          <div className="grid grid-cols-1 gap-x-[24px] gap-y-[14px] sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2">
              <TextInput autoFocus autoComplete="off" maxLength={120} value={form.title} onChange={(e) => patch({ title: e.target.value })} />
            </Field>
            <Field label="Datum">
              <TextInput type="date" value={form.date} onChange={(e) => patch({ date: e.target.value })} />
            </Field>
            <Field label="Wiederholen">
              <Select value={form.repeat} onChange={(e) => patch({ repeat: e.target.value as Repeat })}>
                {REPEAT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Uhrzeit (leer: ganztägig)">
              <TextInput type="time" value={form.time} onChange={(e) => patch({ time: e.target.value, ...(e.target.value ? {} : { remind: '', endTime: '' }) })} />
            </Field>
            <Field label="Ende (leer: offen)">
              <TextInput type="time" disabled={!form.time} value={form.endTime} onChange={(e) => patch({ endTime: e.target.value })} />
            </Field>
            <Field label="Erinnerung" hint={form.time ? undefined : 'Dafür braucht der Eintrag eine Uhrzeit.'}>
              <RemindSelect disabled={!form.time} value={form.remind} onChange={(remind) => patch({ remind })} />
            </Field>
            <Field label="Notiz">
              <TextInput autoComplete="off" maxLength={500} value={form.note} onChange={(e) => patch({ note: e.target.value })} />
            </Field>
          </div>
        ) : (
          <div className="flex flex-col gap-[8px]">
            <div className="grid grid-cols-1 gap-x-[24px] gap-y-[14px] sm:grid-cols-2">
              <Field
                label="Serie"
                className="sm:col-span-2"
                hint={series.length === 0 ? 'Die Merkliste hat noch keine Serie.' : 'Sie erscheint jede Woche an diesem Tag, solange sie aktiv ist.'}
              >
                <Select disabled={editing} value={form.id} onChange={(e) => setForm(seriesDraft(e.target.value, airing[e.target.value]))}>
                  {series.length === 0 ? <option value="">–</option> : null}
                  {series.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Wochentag">
                <Select value={String(form.weekday)} onChange={(e) => patch({ weekday: Number(e.target.value) })}>
                  {WEEKDAYS_LONG.map((name, index) => (
                    <option key={name} value={index}>
                      {name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Sendezeit (leer: unbekannt)" hint={form.time ? 'Zu dieser Zeit sieht Sondra AD nach der neuen Folge.' : undefined}>
                <TextInput type="time" value={form.time} onChange={(e) => patch({ time: e.target.value, ...(e.target.value ? {} : { remind: '' }) })} />
              </Field>
              <Field label="Erinnerung" hint={form.time ? undefined : 'Dafür braucht die Serie eine Sendezeit.'} className="sm:col-span-2">
                <RemindSelect disabled={!form.time} value={form.remind} onChange={(remind) => patch({ remind })} />
              </Field>
            </div>
            <Reveal key={form.id} label="Zeitraum & Pause (Hiatus)" defaultOpen={Boolean(form.from || form.until || form.returnDate || form.returnNote)}>
              <div className="grid grid-cols-1 gap-x-[24px] gap-y-[14px] pt-[6px] sm:grid-cols-2">
                <Field label="Läuft ab">
                  <TextInput type="date" value={form.from} onChange={(e) => patch({ from: e.target.value })} />
                </Field>
                <Field label="Läuft bis (vor Pause)">
                  <TextInput type="date" value={form.until} onChange={(e) => patch({ until: e.target.value })} />
                </Field>
                <Field label="Geht weiter am">
                  <TextInput type="date" value={form.returnDate} onChange={(e) => patch({ returnDate: e.target.value })} />
                </Field>
                <Field label="Hinweis">
                  <TextInput autoComplete="off" maxLength={80} placeholder="z. B. Cour 2 oder Staffel 2" value={form.returnNote} onChange={(e) => patch({ returnNote: e.target.value })} />
                </Field>
              </div>
            </Reveal>
          </div>
        )}

        {problem ? <Problem>{problem}</Problem> : null}

        <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[8px]">
          <Button type="submit" disabled={busy || (isSeries && series.length === 0)}>
            {editing ? 'Speichern' : 'Eintragen'}
          </Button>
          <Button type="button" variant="quiet" onClick={onClose}>
            Abbrechen
          </Button>
          {editing && isSeries && !series.some((item) => item.id === form.id && isConcealed(item)) ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                onClose()
                onOpenSeries(form.id)
              }}
            >
              Zur Serie
            </Button>
          ) : null}
          {editing ? (
            confirmDelete ? (
              <Button type="button" variant="ghost" onClick={() => void run(remove, 'Das hat nicht geklappt. Bitte noch einmal versuchen.')}>
                Wirklich {isSeries ? 'aus dem Kalender nehmen' : 'löschen'}?
              </Button>
            ) : (
              <Button type="button" variant="ghost" onClick={() => setConfirmDelete(true)}>
                {isSeries ? 'Aus dem Kalender nehmen' : 'Löschen'}
              </Button>
            )
          ) : null}
        </div>
      </form>
    </Dialog>
  )
}
