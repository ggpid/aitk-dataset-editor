import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

// ---- toasts --------------------------------------------------------------
type ToastKind = 'info' | 'success' | 'error'
interface Toast {
  id: number
  kind: ToastKind
  text: string
  left?: boolean
}

interface ConfirmOptions {
  title: string
  message?: ReactNode
  confirmText?: string
  danger?: boolean
}

interface UiContextValue {
  /** ``where: 'left'`` shows it bottom-left instead of bottom-right. */
  toast: (text: string, kind?: ToastKind, where?: 'left' | 'right') => void
  confirm: (opts: ConfirmOptions) => Promise<boolean>
}

const UiContext = createContext<UiContextValue | null>(null)

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dialog, setDialog] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null)
  const nextId = useRef(1)

  const toast = useCallback((text: string, kind: ToastKind = 'info', where: 'left' | 'right' = 'right') => {
    const id = nextId.current++
    setToasts((t) => [...t, { id, kind, text, left: where === 'left' }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 6000 : 3000)
  }, [])

  const confirm = useCallback(
    (opts: ConfirmOptions) => new Promise<boolean>((resolve) => setDialog({ ...opts, resolve })),
    [],
  )

  const close = (v: boolean) => {
    dialog?.resolve(v)
    setDialog(null)
  }

  return (
    <UiContext.Provider value={{ toast, confirm }}>
      {children}
      {[false, true].map((left) => (
        <div key={String(left)} className={left ? 'toasts toasts-left' : 'toasts'}>
          {toasts
            .filter((t) => !!t.left === left)
            .map((t) => (
              <div key={t.id} className={`toast toast-${t.kind}`}>
                {t.text}
              </div>
            ))}
        </div>
      ))}
      {dialog && (
        <Modal onClose={() => close(false)}>
          <div className="dialog">
            <h3>{dialog.title}</h3>
            {dialog.message && <div className="dialog-msg">{dialog.message}</div>}
            <div className="row end">
              <button onClick={() => close(false)}>취소</button>
              <button autoFocus className={dialog.danger ? 'danger' : 'primary'} onClick={() => close(true)}>
                {dialog.confirmText ?? '확인'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </UiContext.Provider>
  )
}

export function useUi() {
  const ctx = useContext(UiContext)
  if (!ctx) throw new Error('UiProvider missing')
  return ctx
}

// ---- modal ---------------------------------------------------------------
/** True when ``el`` is inside the last (topmost) open modal. */
export function isTopModal(el: Element | null) {
  const all = document.querySelectorAll('.modal-backdrop')
  const top = all[all.length - 1]
  return !!el && !!top && (top === el || top.contains(el))
}

/** Thumbnail grid columns for a size slider: at the slider's maximum, one tile per row. */
export function gridLayout(size: number, max: number): { className: string; style: CSSProperties } {
  return size >= max
    ? { className: 'grid single', style: { gridTemplateColumns: 'minmax(0, 1fr)' } }
    : { className: 'grid', style: { gridTemplateColumns: `repeat(auto-fill, minmax(${size}px, 1fr))` } }
}
/** Thumbnail resolution to request for a tile of ``size`` px (one per row → big). */
export const thumbRes = (size: number, max: number) => (size >= max ? 2048 : size > 300 ? 768 : size > 200 ? 512 : 384)

export function Modal({
  children,
  onClose,
  wide,
}: {
  children: ReactNode
  onClose: () => void
  wide?: boolean
}) {
  const backdrop = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Only the topmost modal (e.g. a confirm over an editor) reacts to Escape.
      if (e.key === 'Escape' && isTopModal(backdrop.current)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="modal-backdrop" ref={backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={wide ? 'modal modal-wide' : 'modal'}>{children}</div>
    </div>
  )
}

// ---- misc ----------------------------------------------------------------
/** Copy text to the clipboard; falls back to execCommand where the Clipboard API is
 * unavailable (e.g. the app opened over plain http from another machine). */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      return await navigator.clipboard.writeText(text)
    } catch {
      /* fall back */
    }
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error('copy failed')
}

/** Click handler factory: copy a name and say so. */
export function useCopyName() {
  const { toast } = useUi()
  return (text: string) =>
    copyText(text).then(
      () => toast(`'${text}' 복사됨`, 'success'),
      () => toast('클립보드에 복사하지 못했습니다.', 'error'),
    )
}
export function Spinner() {
  return <span className="spinner" aria-label="loading" />
}

export function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

/** Render a growing slice of a long list as the user scrolls. */
export function useIncremental<T>(items: T[], step = 120) {
  const [limit, setLimit] = useState(step)
  const sentinel = useRef<HTMLDivElement | null>(null)
  useEffect(() => setLimit(step), [items.length, step])
  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setLimit((l) => l + step)
      },
      { rootMargin: '800px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [step, limit, items.length])
  return {
    visible: items.slice(0, limit),
    sentinel: limit < items.length ? <div ref={sentinel} className="sentinel" /> : null,
  }
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}
