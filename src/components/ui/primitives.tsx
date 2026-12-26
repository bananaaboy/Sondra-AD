import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from 'react'

type Tone = 'cream' | 'keylime' | 'mint' | 'sage' | 'slate'

const TONE_CLASS: Record<Tone, string> = {
  cream: 'border-t-2 border-rule pt-[20px]',
  keylime: 'border-t-2 border-rule pt-[20px]',
  mint: 'rounded-card bg-panel-soft ring-1 ring-inset ring-line/70',
  sage: 'rounded-card bg-panel-mid ring-1 ring-inset ring-line/70',
  slate: 'rounded-card bg-panel-cool ring-1 ring-inset ring-line/70',
}

export function Card({
  tone = 'keylime',
  padded = true,
  size = 'default',
  className = '',
  children,
}: {
  tone?: Tone
  padded?: boolean
  size?: 'default' | 'compact'
  className?: string
  children: ReactNode
}) {
  const inset = tone === 'mint' || tone === 'sage' || tone === 'slate'
  const padding = !padded
    ? ''
    : inset
      ? size === 'compact'
        ? 'p-[12px]'
        : 'p-[16px]'
      : size === 'compact'
        ? 'pb-[16px]'
        : 'pb-[24px]'
  return <div className={`${TONE_CLASS[tone]} ${padding} ${className}`}>{children}</div>
}

export function SectionHead({
  children,
  className = '',
  rule = true,
}: {
  children: ReactNode
  className?: string
  rule?: boolean
}) {
  return (
    <p
      className={`max-w-none text-small font-semibold tracking-[-0.005em] text-ink ${
        rule ? 'border-t border-line pt-[8px]' : ''
      } ${className}`}
    >
      {children}
    </p>
  )
}

export function Mark({ state }: { state: 'blank' | 'measured' | 'warn' }) {
  const glyph = state === 'blank' ? '—' : state === 'measured' ? '●' : '!'
  const tone = state === 'warn' ? 'text-ink' : state === 'measured' ? 'text-ink/70' : 'text-muted'
  const label =
    state === 'blank' ? 'noch nicht gemessen' : state === 'measured' ? 'aktiv' : 'Hinweis'
  return (
    <span className={`mark ${tone}`} title={label} aria-label={label} role="img">
      {glyph}
    </span>
  )
}

export function RowMark({ state }: { state: 'pending' | 'running' | 'done' | 'error' }) {
  return (
    <span aria-hidden className="inline-flex w-[14px] shrink-0 items-center justify-center self-center">
      {state === 'done' ? (
        <svg viewBox="0 0 12 12" className="size-[12px] text-ink" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 6.4 5 8.8l4.5-5.6" />
        </svg>
      ) : state === 'error' ? (
        <span className="value text-small font-bold leading-none text-ink">!</span>
      ) : state === 'running' ? (
        <span className="pulse-dot size-[7px] rounded-pill bg-ink" />
      ) : (
        <span className="size-[5px] rounded-pill bg-faint" />
      )}
    </span>
  )
}

export function Badge({
  children,
  tone = 'cream',
  className = '',
}: {
  children: ReactNode
  tone?: 'cream' | 'forest' | 'accent'
  className?: string
}) {
  const styles =
    tone === 'accent'
      ? 'bg-accent font-semibold text-on-accent'
      : tone === 'forest'
        ? 'bg-ink text-on-ink'
        : 'text-ink ring-1 ring-inset ring-rule'
  return (
    <span
      className={`inline-flex items-center gap-[6px] rounded-nav px-[8px] py-[3px] text-micro uppercase tracking-[0.08em] leading-none ${styles} ${className}`}
    >
      {children}
    </span>
  )
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'quiet' | 'ghost'
  size?: 'sm' | 'md'
}

export function Button({ variant = 'primary', size = 'md', className = '', ...props }: ButtonProps) {
  const base =
    'press inline-flex items-center justify-center gap-[8px] rounded-nav font-sans font-medium disabled:cursor-not-allowed disabled:opacity-40'
  const sizes = size === 'sm' ? 'px-[12px] py-[8px] text-small' : 'px-[16px] py-[12px] text-body'
  const variants = {
    primary: 'bg-ink text-on-ink hover:bg-ink-hover',
    quiet: 'bg-raised text-ink ring-1 ring-inset ring-rule hover:bg-panel-soft',
    ghost: 'bg-transparent text-ink underline decoration-rule hover:decoration-ink',
  }[variant]

  return <button className={`${base} ${sizes} ${variants} ${className}`} {...props} />
}

/** Der Name einer Serie oder Folge. Kennt Sondra AD ihre Seite, öffnet ein Klick sie im Browser. */
export function SourceTitle({ url, className = '', children }: { url?: string | null; className?: string; children: ReactNode }) {
  if (!url) return <span className={className}>{children}</span>
  return (
    <a href={url} target="_blank" rel="noreferrer" title={url} className={`${className} no-underline hover:underline`}>
      {children}
    </a>
  )
}

export function Field({
  label,
  hint,
  children,
  className = '',
}: {
  label: string
  hint?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <label data-field className={`flex flex-col gap-[4px] border-t border-line pt-[8px] ${className}`}>
      <span className="text-small text-prose">{label}</span>
      {children}
      {hint ? <span className="text-small leading-[1.45] text-muted">{hint}</span> : null}
    </label>
  )
}

const CONTROL =
  'w-full rounded-nav border-0 bg-raised px-[12px] py-[8px] text-small text-prose outline-none ring-1 ring-inset ring-line focus:ring-ink'

export function Select({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`${CONTROL} sondra-select cursor-pointer appearance-none pr-[32px] ${className}`} {...props} />
}

const FIELD = `${CONTROL.replace('ring-line', 'ring-rule hover:ring-muted')} cursor-text`

export function TextInput({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`${FIELD} value ${className}`} {...props} />
}

/**
 * Ein gespeichertes Geheimnis zeigt Sondra AD nicht mehr an, auch hier nicht: Das Feld ist leer und nimmt nur einen neuen
 * Wert. Gespeichert wird beim Verlassen des Feldes oder mit der Eingabetaste.
 */
export function SecretInput({
  stored,
  onSave,
  placeholder,
  label,
}: {
  stored: boolean
  onSave: (value: string) => Promise<void>
  placeholder?: string
  label: string
}) {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const save = async (value: string) => {
    setError(null)
    try {
      await onSave(value)
      setDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  const commit = () => {
    if (draft.trim()) void save(draft.trim())
  }
  return (
    <div className="flex flex-col gap-[6px]">
      <div className="flex items-center gap-[8px]">
        <TextInput
          type="password"
          autoComplete="off"
          aria-label={label}
          placeholder={stored ? 'Gespeichert' : placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
          }}
        />
        {stored && !draft ? (
          <Button type="button" variant="quiet" size="sm" aria-label={`${label} entfernen`} onClick={() => void save('')}>
            Entfernen
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-small text-ink">
          ! {error}
        </p>
      ) : null}
    </div>
  )
}

export function Slider({
  label,
  value,
  display,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { label: string; display: string }) {
  return (
    <div className="flex flex-col gap-[4px]">
      <div className="flex items-baseline justify-between gap-[12px]">
        <span className="text-small text-prose">{label}</span>
        <span className="value text-small text-ink">{display}</span>
      </div>
      <input type="range" value={value} aria-label={label} {...props} />
    </div>
  )
}

export function Toggle({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string
  hint?: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="press group flex w-full items-start gap-[12px] text-left disabled:opacity-40"
    >
      <span
        className={`mt-[2px] flex h-[16px] w-[28px] shrink-0 items-center rounded-pill p-[2px] transition-colors duration-[var(--dur-fast)] ${
          checked ? 'bg-ink' : 'bg-transparent ring-1 ring-inset ring-rule group-hover:ring-ink/60'
        }`}
      >
        <span
          className={`h-[12px] w-[12px] rounded-pill transition-transform duration-[var(--dur-base)] ease-[var(--ease-settle)] ${
            checked ? 'translate-x-[12px] bg-on-ink' : 'translate-x-0 bg-ink/55'
          }`}
        />
      </span>
      <span className="flex flex-col gap-[2px]">
        <span className="text-small text-prose">{label}</span>
        {hint ? <span className="text-small leading-[1.45] text-muted">{hint}</span> : null}
      </span>
    </button>
  )
}

const pill = (on: boolean) =>
  `press rounded-pill px-[14px] py-[6px] text-small transition-colors ${on ? 'bg-ink font-semibold text-on-ink' : 'bg-panel-soft text-ink hover:bg-panel-mid'}`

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
              className={pill(on)}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Mehrere Möglichkeiten, von denen jede für sich an oder aus ist. */
export function ManyChoice<T extends string>({
  label,
  hint,
  options,
  on,
  onToggle,
}: {
  label: string
  hint?: string
  options: { id: T; label: string; hint?: string }[]
  on: (id: T) => boolean
  onToggle: (id: T) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-[8px]">
      <span className="text-small text-prose">
        {label}
        {hint ? <span className="text-muted"> {hint}</span> : null}
      </span>
      <div className="flex flex-wrap gap-[6px]">
        {options.map((option) => (
          <button key={option.id} type="button" aria-pressed={on(option.id)} title={option.hint} onClick={() => onToggle(option.id)} className={pill(on(option.id))}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** Warum ein Formular so nicht geht. */
export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 text-small font-medium leading-[1.5] text-ink">
      <span aria-hidden className="mr-[8px] inline-block size-[8px] rounded-pill align-middle ring-2 ring-inset ring-ink" />
      {children}
    </p>
  )
}

export function Progress({ value, label }: { value: number | null; label?: string }) {
  const percent = value === null ? null : Math.round(Math.max(0, Math.min(1, value)) * 100)
  return (
    <div className="flex flex-col gap-[4px]">
      {label ? (
        <div className="flex items-baseline justify-between gap-[12px]">
          <span className="text-small text-muted">{label}</span>
          {percent !== null ? <span className="value text-small text-ink">{percent} %</span> : null}
        </div>
      ) : null}
      <div
        className="h-[4px] w-full overflow-hidden bg-rule/80"
        role="progressbar"
        aria-valuenow={percent ?? undefined}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full bg-ink transition-[width] duration-[var(--dur-base)] ease-[var(--ease-out)] ${
            percent === null ? 'sondra-drift w-1/3' : ''
          }`}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

export interface BarPart {
  key: string | number
  /** Unter dem Stück: „2“, „Filme“. */
  label: string
  /** Für den Zeiger: „Staffel 2: 6 von 9 ungesehenen geladen“. */
  name: string
  /** Wie lang es ist, gemessen an den anderen. */
  weight: number
  /** So weit ist es gefüllt … */
  fraction: number
  /** … und so viel kommt gerade dazu. */
  running?: number
  /** Wie viel es wird, weiß noch niemand. */
  unknown?: boolean
  /** Hier ist man gerade. */
  current?: boolean
}

/**
 * Eine Serie als eine Linie, ein Stück je Staffel, wie in Sondra. Was es sagt, steht als Satz daneben – deshalb ist es für
 * Vorlesehilfen stumm.
 */
export function PartBar({ parts }: { parts: BarPart[] }) {
  const total = parts.reduce((sum, part) => sum + part.weight, 0) || 1
  const named = parts.length > 1 && parts.length <= 14
  // Auch ein kurzes Stück bleibt zu sehen, und eines mit einem Wort darunter ist so breit wie das Wort.
  const grows = parts.map((part) => Math.max(part.weight, total / (named && part.label.length > 2 ? 9 : 40)))
  const whole = grows.reduce((sum, grow) => sum + grow, 0)
  // Auf dem schmalsten Fenster ist die Linie 330 Pixel lang. Ist ein Stück dort schmaler als seine Zahl, steht sie nicht da.
  const fits = (part: BarPart, at: number) => (grows[at] / whole) * 330 >= part.label.length * 6 + 2
  return (
    <div aria-hidden className="flex w-full flex-col gap-[4px]">
      <div className="flex h-[7px] w-full gap-[3px]">
        {parts.map((part, at) => (
          <span
            key={part.key}
            title={part.name}
            className={`flex h-full min-w-[8px] overflow-hidden rounded-[3px] ${part.unknown ? 'outline-1 -outline-offset-1 outline-rule outline-dashed' : 'bg-rule/80'}`}
            style={{ flexGrow: grows[at], flexBasis: 0 }}
          >
            <span className="h-full bg-ink" style={{ width: `${part.fraction * 100}%` }} />
            <span className="h-full bg-accent" style={{ width: `${(part.running ?? 0) * 100}%` }} />
          </span>
        ))}
      </div>
      {named ? (
        <div className="flex w-full gap-[3px] text-micro leading-none">
          {parts.map((part, at) => (
            <span
              key={part.key}
              className={`min-w-[8px] ${part.current ? 'font-semibold text-ink' : 'text-prose'}`}
              style={{ flexGrow: grows[at], flexBasis: 0 }}
            >
              {fits(part, at) ? part.label : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function Stat({
  label,
  value,
  note,
  unit,
  emphasis = false,
}: {
  label: string
  value: string
  note?: string
  unit?: string
  emphasis?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-[12px] border-t border-line py-[8px]">
      <div className="flex min-w-0 flex-col">
        <span className="text-small text-prose">{label}</span>
        {note ? <span className="text-small leading-[1.4] text-muted">{note}</span> : null}
      </div>
      <span className="flex shrink-0 items-baseline gap-[4px]">
        <span className={`value pop text-ink ${emphasis ? 'text-subheading' : 'text-small'}`}>{value}</span>
        {unit ? <span className="w-[5ch] text-left text-small text-muted">{unit}</span> : null}
      </span>
    </div>
  )
}

export function Notice({
  tone = 'info',
  title,
  children,
}: {
  tone?: 'info' | 'warn' | 'error'
  title?: string
  children: ReactNode
}) {
  return (
    <div className="rise flex gap-[12px] border-t-2 border-rule pt-[12px] text-small leading-[1.55]">
      <Mark state={tone === 'info' ? 'measured' : 'warn'} />
      <div className="min-w-0 flex-1">
        {title ? <p className="mb-[4px] font-semibold text-ink">{title}</p> : null}
        <div className="text-prose">{children}</div>
      </div>
    </div>
  )
}

export function Reveal({
  label,
  children,
  className = '',
  defaultOpen = false,
  rule = true,
  onOpen,
}: {
  label: ReactNode
  children: ReactNode
  className?: string
  defaultOpen?: boolean
  rule?: boolean
  onOpen?: () => void
}) {
  const [initiallyOpen] = useState(defaultOpen)
  return (
    <details
      open={initiallyOpen || undefined}
      onToggle={(event) => event.currentTarget.open && onOpen?.()}
      className={`group ${rule ? 'border-t border-line' : ''} ${className}`}
    >
      <summary className="press inline-flex cursor-pointer list-none items-center gap-[8px] py-[8px] text-small text-muted hover:text-ink">
        <svg viewBox="0 0 12 12" className="h-[10px] w-[10px] shrink-0 text-ink" fill="none" aria-hidden>
          <path d="M1.5 6h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M6 1.5v9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="origin-center transition-transform duration-[var(--dur-base)] ease-[var(--ease-settle)] [transform-box:fill-box] group-open:rotate-90"
          />
        </svg>
        {label}
      </summary>
      <div className="rise pb-[8px]">{children}</div>
    </details>
  )
}

/** Das Kreuz oben rechts. */
export function CloseButton({ onClick, className = '' }: { onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Schließen"
      className={`press rounded-nav p-[4px] text-muted transition-colors hover:text-ink ${className}`}
    >
      <svg viewBox="0 0 16 16" className="h-[16px] w-[16px]" fill="none" aria-hidden>
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  )
}

export function Dialog({
  open,
  onClose,
  title,
  children,
  size = 'lg',
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  size?: 'md' | 'lg' | 'xl'
}) {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const node = ref.current
    if (!node) return
    if (open && !node.open) node.showModal()
    if (!open && node.open) node.close()
  }, [open])

  return createPortal(
    <dialog
      ref={ref}
      aria-label={title}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === ref.current) onClose()
      }}
      className={`m-auto ${
        size === 'md'
          ? 'w-[min(740px,calc(100vw-28px))]'
          : size === 'xl'
            ? 'w-[min(1080px,calc(100vw-36px))]'
            : 'w-[min(960px,calc(100vw-28px))]'
      } overflow-hidden rounded-[20px] bg-canvas p-0 text-prose shadow-2xl ring-1 ring-rule/70 backdrop:bg-veil`}
    >
      <div className="flex max-h-[min(88vh,900px)] flex-col">
        <div className="flex items-center justify-between gap-[12px] border-b border-rule/60 px-[16px] py-[14px] sm:px-[26px] sm:py-[18px]">
          <p className="display-sm">{title}</p>
          <CloseButton onClick={onClose} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-[16px] py-[16px] sm:px-[24px] sm:py-[20px]">{children}</div>
      </div>
    </dialog>,
    document.body,
  )
}
