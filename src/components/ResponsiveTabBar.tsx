import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'

export interface TabBarItem {
  id: string
  label: string
  summary?: string
  glyph?: ReactNode
  badge?: number
}

interface TabMeasure {
  tabs: number[]
  more: number
  room: number
}

const TAB_CLASS =
  'press relative shrink-0 whitespace-nowrap px-[12px] pb-[10px] pt-[8px] text-small transition-colors duration-[var(--dur-fast)]'

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={`h-3 w-3 shrink-0 transition-transform duration-[var(--dur-fast)] ${open ? 'rotate-180' : ''}`}
      fill="none"
      aria-hidden
    >
      <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function splitTabs(measure: TabMeasure | null, activeIndex: number, count: number): { shown: number[]; rest: number[] } {
  const all = Array.from({ length: count }, (_, idx) => idx)
  if (!measure || measure.room <= 0) return { shown: all, rest: [] }
  const total = measure.tabs.reduce((sum, width) => sum + width, 0)
  if (total <= measure.room + 0.5) return { shown: all, rest: [] }

  const safeActive = activeIndex >= 0 && activeIndex < count ? activeIndex : 0
  let budget = measure.room - measure.more - (measure.tabs[safeActive] ?? 0)
  const keep = new Set<number>([safeActive])
  for (const idx of all) {
    if (idx === safeActive) continue
    const width = measure.tabs[idx] ?? 0
    if (width > budget + 0.5) break
    budget -= width
    keep.add(idx)
  }
  return {
    shown: all.filter((idx) => keep.has(idx)),
    rest: all.filter((idx) => !keep.has(idx)),
  }
}

/**
 * Responsive Reiterleiste mit Bernstein-Anzeige auf der unteren Kopflinie.
 *
 * Passt jeder Reiter in die Breite, stehen alle nebeneinander. Auf schmalen Fenstern und
 * Handys bleiben so viele Reiter wie möglich in ihrer festen Reihenfolge sichtbar – der aktive
 * Reiter samt Anzeige ist immer dabei –, der Rest wandert sauber hinter „Mehr“.
 * Beim Wechsel gleitet die Anzeige weich mit; beim Ändern der Fenstergröße folgt sie ohne Verzug.
 */
export function ResponsiveTabBar({
  items,
  activeId,
  onSelect,
  tabAttr = 'data-tab',
  menuLabel = 'Weitere Bereiche',
}: {
  items: TabBarItem[]
  activeId: string
  onSelect: (id: string) => void
  tabAttr?: 'data-tab' | 'data-site-tab'
  menuLabel?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const lastActiveRef = useRef<string | null>(null)

  const [measure, setMeasure] = useState<TabMeasure | null>(null)
  const [open, setOpen] = useState(false)
  const [rule, setRule] = useState<{ left: number; width: number; glide: boolean } | null>(null)

  const activeIndex = Math.max(
    0,
    items.findIndex((item) => item.id === activeId),
  )
  const itemsSig = items.map((item) => `${item.id}:${item.label}:${item.badge ?? 0}`).join('|')
  const { shown, rest } = useMemo(() => splitTabs(measure, activeIndex, items.length), [measure, activeIndex, items.length])
  const shownKey = shown.join(',')
  const hiddenBadge = rest.reduce((sum, idx) => sum + (items[idx]?.badge || 0), 0)

  useLayoutEffect(() => {
    const row = rowRef.current
    const ruler = measureRef.current
    if (!row || !ruler) return
    const update = () => {
      const widths = [...ruler.children].map((child) => (child as HTMLElement).getBoundingClientRect().width)
      const more = widths.pop() ?? 0
      const room = row.getBoundingClientRect().width
      setMeasure((before) =>
        before &&
        Math.abs(before.more - more) < 0.25 &&
        Math.abs(before.room - room) < 0.25 &&
        before.tabs.length === widths.length &&
        before.tabs.every((w, i) => Math.abs(w - widths[i]) < 0.25)
          ? before
          : { tabs: widths, more, room },
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(row)
    window.addEventListener('resize', update)
    void document.fonts?.ready.then(update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [itemsSig, hiddenBadge])

  useLayoutEffect(() => {
    const list = listRef.current
    const row = rowRef.current
    if (!list) return

    const syncRule = (allowGlide: boolean) => {
      const tab = list.querySelector<HTMLElement>(`[${tabAttr}][aria-current="page"]`)
      if (!tab) return
      const listRect = list.getBoundingClientRect()
      const tabRect = tab.getBoundingClientRect()
      const style = window.getComputedStyle(tab)
      const padL = parseFloat(style.paddingLeft) || 0
      const padR = parseFloat(style.paddingRight) || 0
      const left = Math.round((tabRect.left - listRect.left + padL) * 2) / 2
      const width = Math.max(0, Math.round((tabRect.width - padL - padR) * 2) / 2)
      setRule((before) => {
        if (before && before.left === left && before.width === width) {
          return before.glide && !allowGlide ? { ...before, glide: false } : before
        }
        return { left, width, glide: allowGlide && before !== null }
      })
    }

    const activeChanged = lastActiveRef.current !== null && lastActiveRef.current !== activeId
    lastActiveRef.current = activeId
    syncRule(activeChanged)

    const snap = () => syncRule(false)
    const observer = new ResizeObserver(snap)
    observer.observe(list)
    if (row) observer.observe(row)
    const activeTab = list.querySelector<HTMLElement>(`[${tabAttr}][aria-current="page"]`)
    if (activeTab) observer.observe(activeTab)
    window.addEventListener('resize', snap)
    void document.fonts?.ready.then(snap)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', snap)
    }
  }, [activeId, shownKey, itemsSig, tabAttr])

  useEffect(() => {
    setOpen(false)
  }, [activeId])

  useEffect(() => {
    if (rest.length === 0) setOpen(false)
  }, [rest.length])

  useEffect(() => {
    if (!open) return
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      moreBtnRef.current?.focus()
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const menu = rootRef.current?.querySelector<HTMLElement>('[role="menu"]')
    const first = menu?.querySelector<HTMLElement>('[role="menuitem"]')
    first?.focus()
  }, [open])

  const onRowKeyDown = (event: ReactKeyboardEvent) => {
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    const edge = event.key === 'Home' ? 0 : event.key === 'End' ? -1 : null
    if (!delta && edge === null) return
    if ((event.target as HTMLElement).closest('[role="menu"]')) return
    const stops = [...(rowRef.current?.querySelectorAll<HTMLElement>('[data-stop]') ?? [])]
    if (!stops.length) return
    event.preventDefault()
    const at = stops.indexOf(document.activeElement as HTMLElement)
    const next = edge !== null ? (edge === 0 ? 0 : stops.length - 1) : (at + delta + stops.length) % stops.length
    stops[next]?.focus()
  }

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    const edge = event.key === 'Home' ? 0 : event.key === 'End' ? -1 : null
    if (!delta && edge === null) return
    event.preventDefault()
    const entries = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    if (!entries.length) return
    const at = entries.indexOf(document.activeElement as HTMLElement)
    const next = edge !== null ? (edge === 0 ? 0 : entries.length - 1) : (at + delta + entries.length) % entries.length
    entries[next]?.focus()
  }

  return (
    <div ref={rootRef} className="relative" onKeyDown={onRowKeyDown}>
      <div ref={rowRef} className="flex items-end overflow-x-clip">
        <div ref={listRef} data-tabrow className="relative flex min-w-0 items-end">
          {shown.map((index, position) => {
            const item = items[index]
            if (!item) return null
            const active = item.id === activeId
            const badge = item.badge ?? 0
            const attrProps = tabAttr === 'data-site-tab' ? { 'data-site-tab': '' } : { 'data-tab': '' }
            return (
              <button
                key={item.id}
                type="button"
                {...attrProps}
                data-stop
                data-panel={item.id}
                aria-current={active ? 'page' : undefined}
                onClick={() => onSelect(item.id)}
                title={item.summary}
                className={`${TAB_CLASS} ${position === 0 ? 'pl-0' : ''} flex items-center gap-[6px] ${
                  active ? 'font-semibold text-ink' : 'text-prose hover:text-ink'
                }`}
              >
                <span>{item.label}</span>
                {badge > 0 ? (
                  <span className="value rounded-pill bg-panel-soft px-[6px] py-[1px] text-micro font-medium text-ink">
                    {badge}
                  </span>
                ) : null}
              </button>
            )
          })}

          {rule ? (
            <span
              aria-hidden
              data-tabrule
              className={`pointer-events-none absolute bottom-[-2px] left-0 h-[3px] w-[1px] origin-left bg-accent ${
                rule.glide ? 'transition-transform duration-[var(--dur-slow)] ease-[var(--ease-settle)]' : ''
              }`}
              style={{ transform: `translateX(${rule.left}px) scaleX(${rule.width})` }}
            />
          ) : null}
        </div>

        {rest.length > 0 ? (
          <button
            ref={moreBtnRef}
            type="button"
            data-stop
            data-tab-more
            onClick={() => setOpen((was) => !was)}
            aria-expanded={open}
            aria-haspopup="menu"
            className={`${TAB_CLASS} ml-auto flex items-center gap-[6px] pr-0 ${
              open ? 'text-ink' : 'text-prose hover:text-ink'
            }`}
          >
            <span>Mehr</span>
            <span className="value text-micro text-muted">{rest.length}</span>
            {hiddenBadge > 0 ? (
              <span className="value rounded-pill bg-accent/15 px-[5px] py-[1px] text-micro font-medium text-accent">
                {hiddenBadge}
              </span>
            ) : null}
            <Chevron open={open} />
          </button>
        ) : null}
      </div>

      {open && rest.length > 0 ? (
        <div
          role="menu"
          aria-label={menuLabel}
          onKeyDown={onMenuKeyDown}
          className="drop elevate-lift absolute right-0 top-[calc(100%+8px)] z-30 flex max-h-[calc(100dvh-140px)] w-[min(360px,calc(100vw-32px))] flex-col gap-[2px] overflow-y-auto overscroll-contain rounded-card bg-raised p-[8px] ring-1 ring-inset ring-line"
        >
          {rest.map((index) => {
            const item = items[index]
            if (!item) return null
            const active = item.id === activeId
            const badge = item.badge ?? 0
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-panel={item.id}
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  onSelect(item.id)
                  setOpen(false)
                }}
                className="press flex min-w-0 items-start gap-[12px] rounded-nav px-[12px] py-[10px] text-left text-ink hover:bg-panel-soft focus-visible:bg-panel-soft"
              >
                {item.glyph ? (
                  <svg
                    viewBox="0 0 24 24"
                    className="mt-[2px] h-[16px] w-[16px] shrink-0 text-ink"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                  >
                    {item.glyph}
                  </svg>
                ) : null}
                <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
                  <span className="flex items-center gap-[6px]">
                    <span className={`text-small ${active ? 'font-semibold' : 'font-medium'}`}>{item.label}</span>
                    {badge > 0 ? (
                      <span className="value rounded-pill bg-panel-soft px-[6px] py-[1px] text-micro font-medium text-ink">
                        {badge}
                      </span>
                    ) : null}
                  </span>
                  {item.summary ? <span className="text-micro leading-[1.4] text-prose">{item.summary}</span> : null}
                </span>
              </button>
            )
          })}
        </div>
      ) : null}

      {/* Messleiste: alle Reiter in Halbfett plus „Mehr“, unsichtbar und abgeschnitten, damit nichts die Seite verbreitert. */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-0 overflow-hidden">
        <div ref={measureRef} className="invisible flex w-max">
          {items.map((item, idx) => (
            <span
              key={item.id}
              className={`${TAB_CLASS} flex items-center gap-[6px] font-semibold ${idx === 0 ? 'pl-0' : ''}`}
            >
              <span>{item.label}</span>
              {(item.badge ?? 0) > 0 ? (
                <span className="value rounded-pill px-[6px] py-[1px] text-micro font-medium">{item.badge}</span>
              ) : null}
            </span>
          ))}
          <span className={`${TAB_CLASS} flex items-center gap-[6px] pr-0`}>
            <span>Mehr</span>
            <span className="value text-micro">{Math.max(rest.length, items.length)}</span>
            {hiddenBadge > 0 ? (
              <span className="value rounded-pill px-[5px] py-[1px] text-micro font-medium">{hiddenBadge}</span>
            ) : null}
            <Chevron open={false} />
          </span>
        </div>
      </div>
    </div>
  )
}
