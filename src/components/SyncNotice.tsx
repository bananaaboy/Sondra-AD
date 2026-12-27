/**
 * Warum die Serien gerade nicht mit Sondra gleich sind. Gilt in Sondra eine Sperre für alle Geräte, liegen die Listen in
 * Google Drive verschlüsselt: Einmal eingegeben, geht es weiter. Gespeichert wird die Eingabe nicht.
 */
import { useState, type FormEvent } from 'react'
import { apiCall, useAppStore } from '../state/appStore'
import { Button, Field, Notice, TextInput } from './ui/primitives'

const FIELD = {
  pin: { label: 'PIN aus Sondra', hint: undefined },
  password: { label: 'Passwort aus Sondra', hint: undefined },
  pattern: { label: 'Muster aus Sondra, als Zahlen', hint: 'Die neun Punkte zählen zeilenweise von oben links: 1 bis 9.' },
}

export function SyncNotice() {
  const lock = useAppStore((state) => state.drive?.accountLock)
  const connected = useAppStore((state) => state.drive?.connected)
  const problem = useAppStore((state) => state.merkMeta.syncProblem)
  const bootstrap = useAppStore((state) => state.bootstrap)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!connected) return null
  if (!lock?.shut) {
    return problem ? (
      <Notice tone="warn" title="Serien gerade nicht mit Sondra abgeglichen">
        {problem.text} Sondra AD versucht es von selbst weiter und lädt bis dahin mit dem Stand von hier.
      </Notice>
    ) : null
  }

  const unlock = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await apiCall('drive/unlock', { body: { secret } })
      setSecret('')
      await bootstrap()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const { label, hint } = FIELD[lock.method ?? 'password']
  return (
    <Notice tone="warn" title="In Sondra gilt eine Sperre für alle Geräte">
      <p className="m-0 max-w-[60em]">
        Ihre Listen liegen deshalb verschlüsselt in Google Drive. Geben Sie die Sperre hier einmal ein, dann gleicht auch Sondra AD wieder ab. Gespeichert wird nur der Schlüssel für diese Listen, verschlüsselt auf diesem Rechner.
      </p>
      <form data-account-lock onSubmit={(event) => void unlock(event)} className="mt-[12px] flex max-w-[420px] flex-col gap-[10px]">
        <Field label={label} hint={hint}>
          <TextInput type="password" autoComplete="off" maxLength={200} value={secret} onChange={(event) => setSecret(event.target.value)} />
        </Field>
        {error ? (
          <p role="alert" className="m-0 font-medium text-ink">
            {error}
          </p>
        ) : null}
        <div>
          <Button type="submit" size="sm" disabled={busy || !secret}>
            {busy ? 'Öffnet …' : 'Öffnen und abgleichen'}
          </Button>
        </div>
      </form>
    </Notice>
  )
}
