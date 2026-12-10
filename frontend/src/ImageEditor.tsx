import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api, fileUrl, type Item } from './api'
import { errorText, isTopModal, Modal, useUi } from './ui'
import { useZoom, ZoomBadge, ZoomPane } from './zoom'

/**
 * A small in-browser image editor: brush / eraser / bucket fill / colour picker, crop,
 * rotate & flip, resize and brightness-contrast-saturation. Pixels stay in a canvas;
 * saving uploads a lossless PNG and the server writes it in the original format.
 */

type Tool = 'brush' | 'eraser' | 'fill' | 'picker' | 'rect' | 'lasso' | 'crop' | 'pan'
type Pt = [number, number]
type SelOp = 'new' | 'add' | 'sub'
/** How a selection was made, replayable on another image (shape points are in ``base`` coordinates). */
type SelStep = { kind: 'shape'; pts: Pt[]; op: SelOp } | { kind: 'invert' }
/** Selection: an alpha mask (white = selected) for the current image plus the steps that made it. */
type Sel = { mask: HTMLCanvasElement; steps: SelStep[]; base: { w: number; h: number } }

/** Rasterise a polygon into a white mask; hard edges select a pixel when half of it is inside. */
function shapeMask(pts: Pt[], w: number, h: number, aa: boolean) {
  const tmp = makeCanvas(w, h)
  const t = ctx2d(tmp)
  t.fillStyle = '#fff'
  t.beginPath()
  pts.forEach(([x, y], i) => (i ? t.lineTo(x, y) : t.moveTo(x, y)))
  t.closePath()
  t.fill()
  if (!aa) {
    const img = t.getImageData(0, 0, w, h)
    const d = img.data
    for (let i = 3; i < d.length; i += 4) {
      const on = d[i] >= 128
      d[i - 3] = d[i - 2] = d[i - 1] = 255
      d[i] = on ? 255 : 0
    }
    t.putImageData(img, 0, 0)
  }
  return tmp
}

/** Apply one step to ``mask`` (in place). Shapes are scaled from ``base`` to the mask size. */
function applyStep(mask: HTMLCanvasElement, step: SelStep, base: { w: number; h: number }, aa: boolean) {
  const m = ctx2d(mask)
  m.save()
  if (step.kind === 'invert') {
    const inv = makeCanvas(mask.width, mask.height)
    const ictx = ctx2d(inv)
    ictx.fillStyle = '#fff'
    ictx.fillRect(0, 0, inv.width, inv.height)
    ictx.globalCompositeOperation = 'destination-out'
    ictx.drawImage(mask, 0, 0)
    m.globalCompositeOperation = 'copy'
    m.drawImage(inv, 0, 0)
  } else {
    const sx = mask.width / base.w
    const sy = mask.height / base.h
    const pts = step.pts.map(([x, y]) => [x * sx, y * sy] as Pt)
    const shape = shapeMask(pts, mask.width, mask.height, aa)
    m.globalCompositeOperation = step.op === 'sub' ? 'destination-out' : step.op === 'new' ? 'copy' : 'source-over'
    m.drawImage(shape, 0, 0)
  }
  m.restore()
}

function buildMask(steps: SelStep[], base: { w: number; h: number }, w: number, h: number, aa: boolean) {
  const mask = makeCanvas(w, h)
  for (const st of steps) applyStep(mask, st, base, aa)
  return mask
}

const isInverted = (sel: Sel) => sel.steps.filter((s) => s.kind === 'invert').length % 2 === 1
type Rect = { x: number; y: number; w: number; h: number }
type Snapshot = ImageData

const EDITABLE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'])
export const isEditable = (it: Item) => it.kind === 'image' && EDITABLE.has(it.ext)

const PREFS_KEY = 'aitk-editor.image-editor'
type RefMode = 'under' | 'over' | 'off'
type Prefs = {
  color: string
  size: number
  opacity: number
  hard: boolean
  tolerance: number
  global: boolean
  selAA: boolean
  refMode: RefMode // compare: the other image under / over the edited one
  refOpacity: number
  editOpacity: number // display-only opacity of the edited image
  refFit: 'stretch' | 'contain'
}
const DEFAULT_PREFS: Prefs = {
  color: '#ffffff',
  size: 12,
  opacity: 100,
  hard: false,
  tolerance: 16,
  global: false,
  selAA: false,
  refMode: 'under',
  refOpacity: 100,
  editOpacity: 70,
  refFit: 'stretch',
}

/** The image shown together with the edited one (compare view: the other side). */
export type EditorReference = { url: string; label: string }
function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') }
  } catch {
    return DEFAULT_PREFS
  }
}

const HISTORY_BYTES = 512 * 1024 * 1024
const PRESET_COLORS = ['#ffffff', '#000000', '#808080', '#ff0000', '#00ff00', '#0000ff', '#b9b543', '#666666', '#a34f4f', '#5768bc']

const hexToRgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const
}
const rgbToHex = (r: number, g: number, b: number) => '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)

function makeCanvas(w: number, h: number) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}
const ctx2d = (c: HTMLCanvasElement) => c.getContext('2d', { willReadFrequently: true })!

/** Whether a key press belongs to a focused form control. Sliders / checkboxes / buttons
 * keep the editor's letter shortcuts (a slider still gets the arrow keys). */
function isTyping(t: EventTarget | null, key = '') {
  const el = t as HTMLElement | null
  if (!el) return false
  if (el.tagName === 'INPUT') {
    const type = (el as HTMLInputElement).type
    if (type === 'range') return key.startsWith('Arrow') || key === 'Home' || key === 'End'
    return !['checkbox', 'radio', 'color', 'button'].includes(type)
  }
  return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
}

/** Stamp a round brush tip. ``hard`` stamps whole pixels only (no anti-aliasing). */
function stamp(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, hard: boolean) {
  const r = size / 2
  if (!hard) {
    ctx.beginPath()
    ctx.arc(x, y, Math.max(r, 0.5), 0, Math.PI * 2)
    ctx.fill()
    return
  }
  // Pixel centres within the circle; odd sizes centre on a pixel, even on a pixel corner.
  const cx = size % 2 ? Math.floor(x) + 0.5 : Math.round(x)
  const cy = size % 2 ? Math.floor(y) + 0.5 : Math.round(y)
  if (size <= 1) {
    ctx.fillRect(Math.floor(x), Math.floor(y), 1, 1)
    return
  }
  for (let py = Math.floor(cy - r); py <= Math.ceil(cy + r); py++) {
    const dy = py + 0.5 - cy
    if (Math.abs(dy) > r) continue
    const half = Math.sqrt(r * r - dy * dy)
    const x0 = Math.ceil(cx - half - 0.5)
    const x1 = Math.floor(cx + half - 0.5)
    if (x1 >= x0) ctx.fillRect(x0, py, x1 - x0 + 1, 1)
  }
}

function strokeLine(ctx: CanvasRenderingContext2D, a: [number, number], b: [number, number], size: number, hard: boolean) {
  const dist = Math.hypot(b[0] - a[0], b[1] - a[1])
  const step = Math.max(0.5, hard ? Math.min(1, size / 3) : size / 4)
  const n = Math.max(1, Math.ceil(dist / step))
  for (let i = 1; i <= n; i++) stamp(ctx, a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n, size, hard)
}

/** Flood fill (or global colour replace) with an exact RGBA colour. */
function floodFill(img: ImageData, sx: number, sy: number, rgba: [number, number, number, number], tol: number, global: boolean) {
  const { width: w, height: h, data } = img
  const i0 = (sy * w + sx) * 4
  const t = [data[i0], data[i0 + 1], data[i0 + 2], data[i0 + 3]]
  const match = (i: number) =>
    Math.abs(data[i] - t[0]) <= tol &&
    Math.abs(data[i + 1] - t[1]) <= tol &&
    Math.abs(data[i + 2] - t[2]) <= tol &&
    Math.abs(data[i + 3] - t[3]) <= tol
  const done = new Uint8Array(w * h)
  const paint = (p: number) => {
    const i = p * 4
    data[i] = rgba[0]
    data[i + 1] = rgba[1]
    data[i + 2] = rgba[2]
    data[i + 3] = rgba[3]
    done[p] = 1
  }
  if (global) {
    for (let p = 0; p < w * h; p++) if (match(p * 4)) paint(p)
    return
  }
  const stack = [sy * w + sx]
  while (stack.length) {
    const p = stack.pop()!
    const y = (p / w) | 0
    let x = p - y * w
    while (x > 0 && !done[y * w + x - 1] && match((y * w + x - 1) * 4)) x--
    let up = false
    let down = false
    for (; x < w; x++) {
      const q = y * w + x
      if (done[q] || !match(q * 4)) break
      paint(q)
      if (y > 0) {
        const u = q - w
        const ok = !done[u] && match(u * 4)
        if (ok && !up) stack.push(u)
        up = ok
      }
      if (y < h - 1) {
        const d = q + w
        const ok = !done[d] && match(d * 4)
        if (ok && !down) stack.push(d)
        down = ok
      }
    }
  }
}

/** Brightness / contrast / saturation, matching the CSS filter functions used for the preview. */
function adjust(img: ImageData, b: number, c: number, s: number) {
  const kb = 1 + b / 100
  const kc = 1 + c / 100
  const ks = 1 + s / 100
  // CSS saturate() matrix
  const m = [
    0.213 + 0.787 * ks, 0.715 - 0.715 * ks, 0.072 - 0.072 * ks,
    0.213 - 0.213 * ks, 0.715 + 0.285 * ks, 0.072 - 0.072 * ks,
    0.213 - 0.213 * ks, 0.715 - 0.715 * ks, 0.072 + 0.928 * ks,
  ]
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i] * kb
    let g = d[i + 1] * kb
    let bl = d[i + 2] * kb
    r = (r - 127.5) * kc + 127.5
    g = (g - 127.5) * kc + 127.5
    bl = (bl - 127.5) * kc + 127.5
    d[i] = m[0] * r + m[1] * g + m[2] * bl
    d[i + 1] = m[3] * r + m[4] * g + m[5] * bl
    d[i + 2] = m[6] * r + m[7] * g + m[8] * bl
  }
}

export default function ImageEditor({
  dataset,
  items,
  startIndex,
  onClose,
  onSaved,
  reference,
  title = '이미지 편집',
}: {
  dataset: string
  items: Item[]
  startIndex: number
  /** Called with the path that was open last (so a caller can return to it). */
  onClose: (lastPath: string) => void
  onSaved: () => void
  /** Another image to show under / over the edited one while editing (compare). */
  reference?: (item: Item) => EditorReference | null
  title?: string
}) {
  const { toast, confirm } = useUi()
  // Track the open file by path: saving reloads the item list (new mtimes, maybe a new file).
  const [path, setPath] = useState(items[startIndex]?.path)
  const found = items.findIndex((i) => i.path === path)
  const index = Math.max(0, found)
  const item = items[index]
  const itemRef = useRef(item)
  itemRef.current = item
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [fit, setFit] = useState(1)

  // history
  const history = useRef<Snapshot[]>([])
  const hIndex = useRef(0)
  const savedAt = useRef(0)
  const [rev, setRev] = useState(0)
  const bump = () => setRev((r) => r + 1)
  const dirty = hIndex.current !== savedAt.current
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty

  const [tool, setTool] = useState<Tool>('brush')
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs)
  const setPrefs = (p: Partial<Prefs>) =>
    setPrefsState((old) => {
      const next = { ...old, ...p }
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs

  const [crop, setCrop] = useState<Rect | null>(null)
  const [cursor, setCursor] = useState<[number, number] | null>(null)
  const [adj, setAdj] = useState({ b: 0, c: 0, s: 0 })
  const [resizeW, setResizeW] = useState(0)
  const [resizeH, setResizeH] = useState(0)
  const [lockRatio, setLockRatio] = useState(true)
  const [smooth, setSmooth] = useState(true)
  const [saveMode, setSaveMode] = useState<'overwrite' | 'new'>('overwrite')
  const [saveName, setSaveName] = useState('')
  const [updateFlip, setUpdateFlip] = useState(true)
  const [saving, setSaving] = useState(false)

  // selection (polygonal lasso)
  const selRef = useRef<Sel | null>(null)
  const [selRev, setSelRev] = useState(0)
  const setSel = (sel: Sel | null) => {
    selRef.current = sel
    setSelRev((r) => r + 1)
  }
  const sel = selRef.current
  // Editable area: a rectangle (fractions of the image, so it stays put across images)
  // outside which edits have no effect. Set by dragging the canvas edges.
  const [area, setArea] = useState({ l: 0, t: 0, r: 1, b: 1 })
  const [areaEditing, setAreaEditing] = useState(false) // edges can be changed only while this is on
  const areaFull = area.l <= 0 && area.t <= 0 && area.r >= 1 && area.b >= 1
  const areaPx = (w: number, h: number) => ({
    x0: Math.round(area.l * w),
    y0: Math.round(area.t * h),
    x1: Math.round(area.r * w),
    y1: Math.round(area.b * h),
  })
  const edgeDrag = useRef<{ id: number; edge: 'l' | 't' | 'r' | 'b' } | null>(null)
  /** Where edits may land: selection ∩ editable area (null = everywhere). Cached per state. */
  const maskCache = useRef<{ key: string; mask: HTMLCanvasElement | null }>({ key: '', mask: null })
  const editMask = (): HTMLCanvasElement | null => {
    const c = canvasRef.current
    if (!c) return null
    const cur = selRef.current
    const key = `${selRev}|${area.l},${area.t},${area.r},${area.b}|${c.width}x${c.height}`
    if (maskCache.current.key === key) return maskCache.current.mask
    let m: HTMLCanvasElement | null = cur?.mask ?? null
    if (!areaFull) {
      const r = areaPx(c.width, c.height)
      m = makeCanvas(c.width, c.height)
      const mctx = ctx2d(m)
      mctx.fillStyle = '#fff'
      if (cur) {
        mctx.drawImage(cur.mask, 0, 0)
        mctx.globalCompositeOperation = 'destination-in'
      }
      mctx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0)
    }
    maskCache.current = { key, mask: m }
    return m
  }
  const hasMask = !!sel || !areaFull
  const [poly, setPoly] = useState<Pt[] | null>(null)
  const polyOp = useRef<SelOp>('new')
  const [selMode, setSelMode] = useState<SelOp>('new')
  const dimRef = useRef<HTMLCanvasElement>(null)

  const adjPrevRef = useRef<HTMLCanvasElement>(null)

  const zoom = useZoom(item?.path, tool === 'pan', tool === 'pan')
  const scale = fit * zoom.view.s // screen px per image px

  const flipKey = item && !item.is_flip ? `${item.key}_flip` : null
  const hasFlip = !!flipKey && items.some((i) => i.key === flipKey)

  // ---- loading ----------------------------------------------------------
  useEffect(() => {
    const item = itemRef.current
    if (!item) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setCrop(null)
    setAdj({ b: 0, c: 0, s: 0 })
    setPoly(null)
    setSaveName(`${item.name.slice(0, item.name.length - item.ext.length)}_edit`)
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      const c = canvasRef.current!
      c.width = img.naturalWidth
      c.height = img.naturalHeight
      const ctx = ctx2d(c)
      ctx.clearRect(0, 0, c.width, c.height)
      ctx.drawImage(img, 0, 0)
      history.current = [ctx.getImageData(0, 0, c.width, c.height)]
      hIndex.current = 0
      savedAt.current = 0
      setSize({ w: c.width, h: c.height })
      setResizeW(c.width)
      setResizeH(c.height)
      // Keep the selection across images; rebuild it when the size differs (scaled proportionally).
      const cur = selRef.current
      if (cur && (cur.mask.width !== c.width || cur.mask.height !== c.height)) {
        setSel({ ...cur, mask: buildMask(cur.steps, cur.base, c.width, c.height, prefsRef.current.selAA) })
      }
      setLoading(false)
    }
    img.onerror = () => !cancelled && (setLoadError('이미지를 불러오지 못했습니다.'), setLoading(false))
    img.src = fileUrl(dataset, item)
    return () => {
      cancelled = true
    }
  }, [dataset, item?.path])

  // Fit the canvas into the pane (CSS size only; pixels stay 1:1 in the canvas).
  useLayoutEffect(() => {
    const pane = paneRef.current
    if (!pane || !size.w) return
    const update = () => {
      const pw = pane.clientWidth - 24
      const ph = pane.clientHeight - 24
      setFit(Math.max(0.01, Math.min(pw / size.w, ph / size.h)))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(pane)
    return () => ro.disconnect()
  }, [size])

  // ---- history ------------------------------------------------------------
  const commit = useCallback(() => {
    const c = canvasRef.current!
    const snap = ctx2d(c).getImageData(0, 0, c.width, c.height)
    const h = history.current.slice(0, hIndex.current + 1)
    h.push(snap)
    // keep memory bounded: drop the oldest states (at least 5 remain)
    let bytes = h.reduce((n, s) => n + s.data.length, 0)
    while (h.length > 5 && bytes > HISTORY_BYTES) {
      bytes -= h.shift()!.data.length
      savedAt.current -= 1 // saved state may have scrolled out (then never "clean" again)
    }
    history.current = h
    hIndex.current = h.length - 1
    setSize((s) => (s.w === c.width && s.h === c.height ? s : { w: c.width, h: c.height }))
    bump()
  }, [])

  const restore = (i: number) => {
    const snap = history.current[i]
    const c = canvasRef.current!
    if (c.width !== snap.width || c.height !== snap.height) {
      c.width = snap.width
      c.height = snap.height
    }
    if (selRef.current && (selRef.current.mask.width !== snap.width || selRef.current.mask.height !== snap.height)) setSel(null)
    ctx2d(c).putImageData(snap, 0, 0)
    hIndex.current = i
    setSize({ w: snap.width, h: snap.height })
    setResizeW(snap.width)
    setResizeH(snap.height)
    setCrop(null)
    bump()
  }
  const undo = () => hIndex.current > 0 && restore(hIndex.current - 1)
  const redo = () => hIndex.current < history.current.length - 1 && restore(hIndex.current + 1)

  /** Replace the whole canvas with ``out`` (used by crop / rotate / resize). */
  const replaceWith = (out: HTMLCanvasElement) => {
    const c = canvasRef.current!
    c.width = out.width
    c.height = out.height
    const ctx = ctx2d(c)
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.drawImage(out, 0, 0)
    setResizeW(out.width)
    setResizeH(out.height)
    setCrop(null)
    setSel(null) // geometry changed
    setPoly(null)
    commit()
  }

  /** Write ``next`` (a full-size version of the image) into the canvas, but only inside the
   * selection when there is one (partial mask alpha blends old and new). */
  const commitMasked = (next: HTMLCanvasElement) => {
    const c = canvasRef.current!
    const ctx = ctx2d(c)
    const m = editMask()
    ctx.save()
    if (!m) {
      ctx.globalCompositeOperation = 'copy'
      ctx.drawImage(next, 0, 0)
    } else {
      const inside = makeCanvas(c.width, c.height)
      const ictx = ctx2d(inside)
      ictx.drawImage(next, 0, 0)
      ictx.globalCompositeOperation = 'destination-in'
      ictx.drawImage(m, 0, 0)
      ctx.globalCompositeOperation = 'destination-out'
      ctx.drawImage(m, 0, 0)
      ctx.globalCompositeOperation = 'lighter' // old·(1-a) + new·a
      ctx.drawImage(inside, 0, 0)
    }
    ctx.restore()
    commit()
  }
  const copyOfCanvas = () => {
    const c = canvasRef.current!
    const out = makeCanvas(c.width, c.height)
    ctx2d(out).drawImage(c, 0, 0)
    return out
  }

  // ---- selection ------------------------------------------------------------------
  /** Add a closed shape (image pixel coordinates) to the selection with ``op``. */
  const addShape = (pts: Pt[], op: SelOp) => {
    const c = canvasRef.current!
    const cur = selRef.current
    const aa = prefsRef.current.selAA
    if (op === 'new' || !cur) {
      if (op === 'sub') return // nothing to subtract from
      const base = { w: c.width, h: c.height }
      const steps: SelStep[] = [{ kind: 'shape', pts, op: 'new' }]
      setSel({ mask: buildMask(steps, base, c.width, c.height, aa), steps, base })
      return
    }
    // store in the selection's base coordinates (it may come from an image of another size)
    const k: Pt = [cur.base.w / c.width, cur.base.h / c.height]
    const step: SelStep = { kind: 'shape', pts: pts.map(([x, y]) => [x * k[0], y * k[1]] as Pt), op }
    applyStep(cur.mask, step, cur.base, aa)
    setSel({ ...cur, steps: [...cur.steps, step] })
  }
  const finishPoly = (pts: Pt[]) => {
    setPoly(null)
    if (pts.length >= 3) addShape(pts, polyOp.current)
  }
  const selectAll = () => {
    const c = canvasRef.current!
    addShape([[0, 0], [c.width, 0], [c.width, c.height], [0, c.height]], 'new')
  }
  const invertSel = () => {
    const cur = selRef.current
    if (!cur) return selectAll()
    const step: SelStep = { kind: 'invert' }
    applyStep(cur.mask, step, cur.base, prefsRef.current.selAA)
    setSel({ ...cur, steps: [...cur.steps, step] })
  }
  const deleteSelected = () => {
    if (!selRef.current) return
    const c = canvasRef.current!
    commitMasked(makeCanvas(c.width, c.height))
  }
  const fillSelected = () => {
    if (!selRef.current) return
    const next = copyOfCanvas()
    const n = ctx2d(next)
    n.globalAlpha = prefs.opacity / 100
    n.fillStyle = prefs.color
    n.fillRect(0, 0, next.width, next.height)
    commitMasked(next)
  }
  const cropToSel = () => {
    const m = selRef.current?.mask
    if (!m) return
    const d = ctx2d(m).getImageData(0, 0, m.width, m.height).data
    let x0 = m.width, y0 = m.height, x1 = -1, y1 = -1
    for (let y = 0; y < m.height; y++)
      for (let x = 0; x < m.width; x++)
        if (d[(y * m.width + x) * 4 + 3]) {
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
    if (x1 < 0) return toast('선택된 픽셀이 없습니다.', 'info')
    const out = makeCanvas(x1 - x0 + 1, y1 - y0 + 1)
    ctx2d(out).drawImage(canvasRef.current!, x0, y0, out.width, out.height, 0, 0, out.width, out.height)
    replaceWith(out)
  }

  // Dim everything outside the selection.
  useEffect(() => {
    const dim = dimRef.current
    const m = selRef.current?.mask
    if (!dim || !m) return
    dim.width = m.width
    dim.height = m.height
    const d = ctx2d(dim)
    d.fillStyle = 'rgba(0,0,0,0.45)'
    d.fillRect(0, 0, dim.width, dim.height)
    d.globalCompositeOperation = 'destination-out'
    d.drawImage(m, 0, 0)
    d.globalCompositeOperation = 'source-over'
  }, [selRev, size])

  // Colour-correction preview limited to the selection: a masked copy with the CSS filter.
  const adjActive = !!(adj.b || adj.c || adj.s)
  useEffect(() => {
    const pv = adjPrevRef.current
    const m = editMask()
    if (!pv || !m || !adjActive) return
    const c = canvasRef.current!
    pv.width = c.width
    pv.height = c.height
    const p = ctx2d(pv)
    p.drawImage(c, 0, 0)
    p.globalCompositeOperation = 'destination-in'
    p.drawImage(m, 0, 0)
    p.globalCompositeOperation = 'source-over'
  }, [adjActive, selRev, rev, area]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---- painting -----------------------------------------------------------
  const stroke = useRef<{
    id: number
    base: HTMLCanvasElement
    layer: HTMLCanvasElement
    masked: HTMLCanvasElement | null // layer clipped to the selection
    last: [number, number]
    raf: number
  } | null>(null)
  const lastPoint = useRef<[number, number] | null>(null)
  const cropDrag = useRef<{ id: number; start: [number, number] } | null>(null)
  const rectDrag = useRef<{ id: number; start: Pt; op: SelOp } | null>(null)
  const [rectSel, setRectSel] = useState<Rect | null>(null) // rectangle being dragged

  const toPixel = (e: { clientX: number; clientY: number }): [number, number] => {
    const c = canvasRef.current!
    const r = c.getBoundingClientRect()
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height]
  }

  const composite = () => {
    const s = stroke.current
    if (!s) return
    s.raf = 0
    const c = canvasRef.current!
    const ctx = ctx2d(c)
    const p = prefsRef.current
    ctx.save()
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(s.base, 0, 0)
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over'
    ctx.globalAlpha = p.opacity / 100
    let layer = s.layer
    const m = editMask()
    if (m && s.masked) {
      const k = ctx2d(s.masked)
      k.globalCompositeOperation = 'copy'
      k.drawImage(s.layer, 0, 0)
      k.globalCompositeOperation = 'destination-in'
      k.drawImage(m, 0, 0)
      layer = s.masked
    }
    ctx.drawImage(layer, 0, 0)
    ctx.restore()
  }
  const schedule = () => {
    if (stroke.current && !stroke.current.raf) stroke.current.raf = requestAnimationFrame(composite)
  }

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || loading || loadError || tool === 'pan' || zoom.spaceHeld()) return
    const c = canvasRef.current!
    const [x, y] = toPixel(e)
    const p = prefsRef.current
    if (tool === 'picker') {
      const px = Math.min(c.width - 1, Math.max(0, Math.floor(x)))
      const py = Math.min(c.height - 1, Math.max(0, Math.floor(y)))
      const d = ctx2d(c).getImageData(px, py, 1, 1).data
      if (d[3] === 0) toast('투명한 픽셀입니다.', 'info')
      else setPrefs({ color: rgbToHex(d[0], d[1], d[2]) })
      return
    }
    if (tool === 'fill') {
      const px = Math.floor(x)
      const py = Math.floor(y)
      if (px < 0 || py < 0 || px >= c.width || py >= c.height) return
      const ctx = ctx2d(c)
      const img = ctx.getImageData(0, 0, c.width, c.height)
      const [r, g, b] = hexToRgb(p.color)
      floodFill(img, px, py, [r, g, b, Math.round((p.opacity / 100) * 255)], p.tolerance, p.global)
      const next = makeCanvas(c.width, c.height)
      ctx2d(next).putImageData(img, 0, 0)
      commitMasked(next)
      return
    }
    if (tool === 'lasso') {
      const pt: Pt = [Math.min(c.width, Math.max(0, x)), Math.min(c.height, Math.max(0, y))]
      if (!poly) {
        polyOp.current = e.shiftKey ? 'add' : e.altKey ? 'sub' : selMode
        setPoly([pt])
        return
      }
      const [fx, fy] = poly[0]
      const nearFirst = Math.hypot(fx - pt[0], fy - pt[1]) * scale < 8
      if (poly.length >= 3 && (nearFirst || e.detail >= 2)) finishPoly(poly)
      else setPoly([...poly, pt])
      return
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    if (tool === 'rect') {
      const sx = Math.min(c.width, Math.max(0, Math.round(x)))
      const sy = Math.min(c.height, Math.max(0, Math.round(y)))
      rectDrag.current = { id: e.pointerId, start: [sx, sy], op: e.shiftKey ? 'add' : e.altKey ? 'sub' : selMode }
      polyOp.current = rectDrag.current.op
      setRectSel({ x: sx, y: sy, w: 0, h: 0 })
      return
    }
    if (tool === 'crop') {
      const cx = Math.min(c.width, Math.max(0, Math.round(x)))
      const cy = Math.min(c.height, Math.max(0, Math.round(y)))
      cropDrag.current = { id: e.pointerId, start: [cx, cy] }
      setCrop({ x: cx, y: cy, w: 0, h: 0 })
      return
    }
    // brush / eraser: draw the stroke on a layer, composite base + layer at the chosen opacity
    const base = makeCanvas(c.width, c.height)
    ctx2d(base).drawImage(c, 0, 0)
    const layer = makeCanvas(c.width, c.height)
    const lctx = ctx2d(layer)
    lctx.fillStyle = tool === 'eraser' ? '#000' : p.color
    const start: [number, number] = e.shiftKey && lastPoint.current ? lastPoint.current : [x, y]
    if (e.shiftKey && lastPoint.current) strokeLine(lctx, start, [x, y], p.size, p.hard)
    else stamp(lctx, x, y, p.size, p.hard)
    stroke.current = { id: e.pointerId, base, layer, masked: editMask() ? makeCanvas(c.width, c.height) : null, last: [x, y], raf: 0 }
    schedule()
  }

  const onPointerMove = (e: ReactPointerEvent) => {
    const [x, y] = toPixel(e)
    setCursor([x, y])
    const rd = rectDrag.current
    if (rd && rd.id === e.pointerId) {
      const c = canvasRef.current!
      const ex = Math.min(c.width, Math.max(0, Math.round(x)))
      const ey = Math.min(c.height, Math.max(0, Math.round(y)))
      setRectSel({ x: Math.min(rd.start[0], ex), y: Math.min(rd.start[1], ey), w: Math.abs(ex - rd.start[0]), h: Math.abs(ey - rd.start[1]) })
      return
    }
    const cd = cropDrag.current
    if (cd && cd.id === e.pointerId) {
      const c = canvasRef.current!
      const ex = Math.min(c.width, Math.max(0, Math.round(x)))
      const ey = Math.min(c.height, Math.max(0, Math.round(y)))
      let w = ex - cd.start[0]
      let h = ey - cd.start[1]
      if (e.shiftKey) {
        // square selection
        const m = Math.min(Math.abs(w), Math.abs(h))
        w = Math.sign(w) * m
        h = Math.sign(h) * m
      }
      setCrop({ x: Math.min(cd.start[0], cd.start[0] + w), y: Math.min(cd.start[1], cd.start[1] + h), w: Math.abs(w), h: Math.abs(h) })
      return
    }
    const s = stroke.current
    if (!s || s.id !== e.pointerId) return
    const p = prefsRef.current
    const lctx = ctx2d(s.layer)
    // use coalesced events for smooth fast strokes
    const native = e.nativeEvent as PointerEvent
    const pts = native.getCoalescedEvents?.().map((ev) => toPixel(ev)) ?? [[x, y] as [number, number]]
    for (const pt of pts.length ? pts : [[x, y] as [number, number]]) {
      strokeLine(lctx, s.last, pt, p.size, p.hard)
      s.last = pt
    }
    schedule()
  }

  const onPointerUp = (e: ReactPointerEvent) => {
    const rd = rectDrag.current
    if (rd && rd.id === e.pointerId) {
      rectDrag.current = null
      const r = rectSel
      setRectSel(null)
      if (r && r.w >= 1 && r.h >= 1) {
        addShape([[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]], rd.op)
      } else if (rd.op === 'new') setSel(null) // a plain click deselects
      return
    }
    const cd = cropDrag.current
    if (cd && cd.id === e.pointerId) {
      cropDrag.current = null
      setCrop((r) => (r && r.w >= 1 && r.h >= 1 ? r : null))
      return
    }
    const s = stroke.current
    if (!s || s.id !== e.pointerId) return
    if (s.raf) cancelAnimationFrame(s.raf)
    composite()
    lastPoint.current = s.last
    stroke.current = null
    commit()
  }

  // ---- whole-image operations ------------------------------------------------
  const applyCrop = () => {
    if (!crop || crop.w < 1 || crop.h < 1) return
    const out = makeCanvas(crop.w, crop.h)
    ctx2d(out).drawImage(canvasRef.current!, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h)
    replaceWith(out)
  }
  const rotate = (dir: 1 | -1) => {
    const c = canvasRef.current!
    const out = makeCanvas(c.height, c.width)
    const ctx = ctx2d(out)
    ctx.translate(out.width / 2, out.height / 2)
    ctx.rotate((dir * Math.PI) / 2)
    ctx.drawImage(c, -c.width / 2, -c.height / 2)
    replaceWith(out)
  }
  const flip = (horizontal: boolean) => {
    const c = canvasRef.current!
    const out = makeCanvas(c.width, c.height)
    const ctx = ctx2d(out)
    if (horizontal) ctx.setTransform(-1, 0, 0, 1, c.width, 0)
    else ctx.setTransform(1, 0, 0, -1, 0, c.height)
    ctx.drawImage(c, 0, 0)
    replaceWith(out)
  }
  const applyResize = () => {
    const c = canvasRef.current!
    const w = Math.round(resizeW)
    const h = Math.round(resizeH)
    if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384) || (w === c.width && h === c.height)) return
    let src: HTMLCanvasElement = c
    if (smooth) {
      // halve step by step for good-quality downscaling
      while (src.width / 2 >= w && src.height / 2 >= h) {
        const half = makeCanvas(Math.round(src.width / 2), Math.round(src.height / 2))
        const hctx = ctx2d(half)
        hctx.imageSmoothingQuality = 'high'
        hctx.drawImage(src, 0, 0, half.width, half.height)
        src = half
      }
    }
    const out = makeCanvas(w, h)
    const ctx = ctx2d(out)
    ctx.imageSmoothingEnabled = smooth
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(src, 0, 0, w, h)
    replaceWith(out)
  }
  const setW = (w: number) => {
    setResizeW(w)
    if (lockRatio && size.w) setResizeH(Math.max(1, Math.round((w * size.h) / size.w)))
  }
  const setH = (h: number) => {
    setResizeH(h)
    if (lockRatio && size.h) setResizeW(Math.max(1, Math.round((h * size.w) / size.h)))
  }
  const applyAdjust = () => {
    if (!adj.b && !adj.c && !adj.s) return
    const c = canvasRef.current!
    const ctx = ctx2d(c)
    const img = ctx.getImageData(0, 0, c.width, c.height)
    adjust(img, adj.b, adj.c, adj.s)
    const next = makeCanvas(c.width, c.height)
    ctx2d(next).putImageData(img, 0, 0)
    setAdj({ b: 0, c: 0, s: 0 })
    commitMasked(next)
  }
  const fillTransparent = () => {
    const c = canvasRef.current!
    const out = makeCanvas(c.width, c.height)
    const ctx = ctx2d(out)
    ctx.fillStyle = prefs.color
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(c, 0, 0)
    commitMasked(out)
  }

  // ---- save / navigation ----------------------------------------------------------
  const save = async (): Promise<boolean> => {
    if (saving || loading || loadError) return false
    if (saveMode === 'new' && !saveName.trim()) {
      toast('새 파일 이름을 입력하세요.', 'error')
      return false
    }
    if (saveMode === 'overwrite' && !dirty) {
      toast('바뀐 내용이 없습니다.', 'info')
      return false
    }
    setSaving(true)
    try {
      const blob = await new Promise<Blob>((res, rej) =>
        canvasRef.current!.toBlob((b) => (b ? res(b) : rej(new Error('PNG 변환 실패'))), 'image/png'),
      )
      const r = await api.editImage(dataset, item.path, blob, saveMode === 'new' ? saveName.trim() : '', hasFlip && updateFlip)
      savedAt.current = hIndex.current
      bump()
      toast(
        `${r.item.path} 저장됨${r.flip_updated ? ' (_flip 도 다시 만듦)' : ''}${
          ['.jpg', '.jpeg', '.bmp'].includes(item.ext) ? ' · 투명한 부분은 흰색으로 저장됩니다' : ''
        }`,
        'success',
      )
      onSaved()
      return true
    } catch (e) {
      toast(errorText(e), 'error')
      return false
    } finally {
      setSaving(false)
    }
  }
  const nextPath = items[index + 1]?.path
  /** Save, then open the next image (the list may change after saving, so remember it first). */
  const saveAndNext = async () => {
    const target = nextPath
    if (!target) return
    if (saveMode === 'overwrite' && !dirty) return setPath(target) // nothing to save
    if (await save()) setPath(target)
  }

  const leave = async (then: () => void) => {
    if (dirtyRef.current && !(await confirm({ title: '저장하지 않은 편집', message: '저장하지 않은 편집 내용이 있습니다. 버리고 이동할까요?', confirmText: '버리기', danger: true }))) return
    then()
  }
  const go = (d: number) => {
    const ni = index + d
    if (ni < 0 || ni >= items.length) return
    leave(() => setPath(items[ni].path))
  }
  const close = () => {
    if (poly) return setPoly(null) // Esc cancels the polygon being drawn first
    leave(() => onClose(item.path))
  }

  // ---- keyboard ---------------------------------------------------------------
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {})
  keyRef.current = (e: KeyboardEvent) => {
    if (isTyping(e.target, e.key) || !isTopModal(canvasRef.current)) return
    const mod = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    if (mod && k === 'z') {
      e.preventDefault()
      if (e.shiftKey) redo()
      else undo()
    } else if (mod && k === 'y') {
      e.preventDefault()
      redo()
    } else if (mod && k === 's') {
      e.preventDefault()
      if (e.shiftKey) saveAndNext()
      else save()
    } else if (mod && k === 'a') {
      e.preventDefault()
      selectAll()
    } else if (mod && k === 'd') {
      e.preventDefault()
      setSel(null)
      setPoly(null)
    } else if (mod && e.shiftKey && k === 'i') {
      e.preventDefault()
      invertSel()
    } else if (mod) {
      return
    } else if (e.key === 'Enter' && poly) {
      e.preventDefault()
      finishPoly(poly)
    } else if (e.key === 'Backspace' && poly) {
      e.preventDefault()
      setPoly(poly.length > 1 ? poly.slice(0, -1) : null)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selRef.current) {
      e.preventDefault()
      deleteSelected()
    } else if (k === 'r' && reference) {
      const order: RefMode[] = ['under', 'over', 'off']
      setPrefs({ refMode: order[(order.indexOf(prefs.refMode) + 1) % order.length] })
    } else if (k === 'a') setAreaEditing((v) => !v)
    else if (k === 'm') setTool('rect')
    else if (k === 'l') setTool('lasso')
    else if (k === 'b') setTool('brush')
    else if (k === 'e') setTool('eraser')
    else if (k === 'g') setTool('fill')
    else if (k === 'i') setTool('picker')
    else if (k === 'c') setTool('crop')
    else if (k === 'h') setTool('pan')
    else if (e.key === '[') setPrefs({ size: Math.max(1, prefs.size - (prefs.size > 10 ? 2 : 1)) })
    else if (e.key === ']') setPrefs({ size: Math.min(500, prefs.size + (prefs.size >= 10 ? 2 : 1)) })
    else if (e.key === 'Enter' && crop) {
      e.preventDefault()
      applyCrop()
    } else if (e.key === 'ArrowLeft') go(-1)
    else if (e.key === 'ArrowRight') go(1)
  }
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e)
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  if (!item) return null
  const ref = reference?.(item) ?? null
  const refOn = !!ref && prefs.refMode !== 'off'
  const refImg = refOn && (
    <img
      className="ie-ref"
      src={ref!.url}
      alt=""
      draggable={false}
      style={{
        width: size.w * fit,
        height: size.h * fit,
        objectFit: prefs.refFit === 'stretch' ? 'fill' : 'contain',
        opacity: prefs.refOpacity / 100,
        zIndex: prefs.refMode === 'over' ? 2 : 0,
        imageRendering: scale >= 2 ? 'pixelated' : undefined,
      }}
    />
  )
  const pct = (v: number, of: number) => `${(v / of) * 100}%`
  const filter = !hasMask && (adj.b || adj.c || adj.s) ? `brightness(${1 + adj.b / 100}) contrast(${1 + adj.c / 100}) saturate(${1 + adj.s / 100})` : undefined
  const brushTool = tool === 'brush' || tool === 'eraser'

  const tools: [Tool, string, string][] = [
    ['brush', '🖌 브러시', 'B'],
    ['eraser', '⌫ 지우개', 'E'],
    ['fill', '🪣 채우기', 'G'],
    ['picker', '💧 스포이드', 'I'],
    ['rect', '▭ 사각형 선택', 'M'],
    ['lasso', '⬠ 다각형 선택', 'L'],
    ['crop', '✂ 자르기', 'C'],
    ['pan', '✋ 화면 이동', 'H · Space'],
  ]

  return (
    <Modal onClose={close} wide>
      <div className="image-editor">
        <div className="pe-head">
          <h3>{title}</h3>
          <button onClick={() => go(-1)} disabled={index === 0} title="이전 (←)">
            ‹ 이전
          </button>
          <strong className="break">{item.path}</strong>
          <button onClick={() => go(1)} disabled={index === items.length - 1} title="다음 (→)">
            다음 ›
          </button>
          <span className="muted small">
            {index + 1} / {items.length} · {size.w}×{size.h}
            {dirty && <b className="ie-dirty"> · 수정됨</b>}
          </span>
          <div className="spacer" />
          <button onClick={undo} disabled={hIndex.current === 0} title="실행 취소 (Ctrl+Z)">
            ↶ 실행 취소
          </button>
          <button onClick={redo} disabled={hIndex.current >= history.current.length - 1} title="다시 실행 (Ctrl+Shift+Z / Ctrl+Y)">
            ↷ 다시 실행
          </button>
          <button className="ghost" onClick={close}>
            ✕
          </button>
        </div>
        <div className="ie-body">
          <div className="ie-stage" ref={(el) => {
            paneRef.current = el
            zoom.containerRef(el)
          }}>
            <ZoomPane zoom={zoom}>
              <div
                className={`ie-canvas-wrap tool-${tool} ${refOn && prefs.refMode === 'under' ? 'checker' : ''}`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onPointerLeave={() => setCursor(null)}
              >
                {refImg}
                <canvas
                  ref={canvasRef}
                  className={refOn && prefs.refMode === 'under' ? 'ie-main' : 'checker ie-main'}
                  style={{
                    opacity: refOn && prefs.refMode === 'under' ? prefs.editOpacity / 100 : undefined,
                    width: size.w * fit,
                    height: size.h * fit,
                    imageRendering: scale >= 2 ? 'pixelated' : undefined,
                    filter,
                    visibility: loading ? 'hidden' : undefined,
                  }}
                />
                {hasMask && adjActive && (
                  <canvas
                    ref={adjPrevRef}
                    className="ie-overlay"
                    style={{ width: size.w * fit, height: size.h * fit, filter: `brightness(${1 + adj.b / 100}) contrast(${1 + adj.c / 100}) saturate(${1 + adj.s / 100})`, imageRendering: scale >= 2 ? 'pixelated' : undefined }}
                  />
                )}
                {sel && <canvas ref={dimRef} className="ie-overlay" style={{ width: size.w * fit, height: size.h * fit, imageRendering: scale >= 2 ? 'pixelated' : undefined }} />}
                {(sel || poly || rectSel) && (
                  <svg className="ie-sel" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                    {sel?.steps.map((st, i) => {
                      if (st.kind !== 'shape') return null
                      const kx = size.w / sel.base.w
                      const ky = size.h / sel.base.h
                      const pts = st.pts.map(([x, y]) => `${x * kx},${y * ky}`).join(' ')
                      return (
                        <g key={i} className={st.op === 'sub' ? 'sub' : ''}>
                          <polygon points={pts} className="ants-bg" vectorEffect="non-scaling-stroke" />
                          <polygon points={pts} className="ants" vectorEffect="non-scaling-stroke" />
                        </g>
                      )
                    })}
                    {rectSel && (
                      <g className={polyOp.current === 'sub' ? 'sub' : ''}>
                        <rect x={rectSel.x} y={rectSel.y} width={rectSel.w} height={rectSel.h} className="ants-bg" vectorEffect="non-scaling-stroke" />
                        <rect x={rectSel.x} y={rectSel.y} width={rectSel.w} height={rectSel.h} className="ants" vectorEffect="non-scaling-stroke" />
                      </g>
                    )}
                    {poly && (
                      <g className={polyOp.current === 'sub' ? 'sub' : ''}>
                        {(() => {
                          const pts = [...poly, ...(cursor ? [cursor] : [])].map((q) => q.join(',')).join(' ')
                          return (
                            <>
                              <polyline points={pts} className="ants-bg" vectorEffect="non-scaling-stroke" />
                              <polyline points={pts} className="ants" vectorEffect="non-scaling-stroke" />
                            </>
                          )
                        })()}
                        <circle cx={poly[0][0]} cy={poly[0][1]} r={5 / scale} className="ie-first" vectorEffect="non-scaling-stroke" />
                      </g>
                    )}
                  </svg>
                )}
                {!areaFull && (
                  <>
                    <div className="ie-area-dim" style={{ left: 0, top: 0, width: '100%', height: pct(area.t, 1) }} />
                    <div className="ie-area-dim" style={{ left: 0, top: pct(area.b, 1), width: '100%', bottom: 0 }} />
                    <div className="ie-area-dim" style={{ left: 0, top: pct(area.t, 1), width: pct(area.l, 1), height: pct(area.b - area.t, 1) }} />
                    <div className="ie-area-dim" style={{ left: pct(area.r, 1), top: pct(area.t, 1), right: 0, height: pct(area.b - area.t, 1) }} />
                    <div
                      className="ie-area-box"
                      style={{ left: pct(area.l, 1), top: pct(area.t, 1), width: pct(area.r - area.l, 1), height: pct(area.b - area.t, 1) }}
                    />
                  </>
                )}
                {!loading && areaEditing && tool !== 'pan' &&
                  (['l', 'r', 't', 'b'] as const).map((edge) => {
                    const vertical = edge === 'l' || edge === 'r'
                    return (
                      <div
                        key={edge}
                        className={`ie-edge ${vertical ? 'v' : 'h'} ${areaFull ? 'full' : ''} ${
                          // at the image border the grab zone sits outside the image, so painting
                          // along the border never grabs the edge by accident
                          (edge === 'l' || edge === 't') && area[edge] <= 0
                            ? 'out-start'
                            : (edge === 'r' || edge === 'b') && area[edge] >= 1
                              ? 'out-end'
                              : ''
                        }`}
                        style={
                          vertical
                            ? { left: pct(area[edge], 1), top: pct(area.t, 1), height: pct(area.b - area.t, 1) }
                            : { top: pct(area[edge], 1), left: pct(area.l, 1), width: pct(area.r - area.l, 1) }
                        }
                        title="드래그해서 편집 가능 영역 조절"
                        onPointerDown={(e) => {
                          if (e.button !== 0 || zoom.spaceHeld()) return
                          e.stopPropagation()
                          e.preventDefault()
                          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
                          edgeDrag.current = { id: e.pointerId, edge }
                        }}
                        onPointerMove={(e) => {
                          const d = edgeDrag.current
                          if (!d || d.id !== e.pointerId) return
                          e.stopPropagation()
                          const [x, y] = toPixel(e)
                          const w = size.w
                          const h = size.h
                          setArea((a) => {
                            const px = Math.round(vertical ? x : y)
                            const len = vertical ? w : h
                            const lo = d.edge === 'l' || d.edge === 't' ? 0 : Math.round((vertical ? a.l : a.t) * len) + 1
                            const hi = d.edge === 'l' || d.edge === 't' ? Math.round((vertical ? a.r : a.b) * len) - 1 : len
                            return { ...a, [d.edge]: Math.min(hi, Math.max(lo, px)) / len }
                          })
                        }}
                        onPointerUp={(e) => {
                          if (edgeDrag.current?.id === e.pointerId) edgeDrag.current = null
                        }}
                        onPointerCancel={() => (edgeDrag.current = null)}
                      />
                    )
                  })}
                {crop && crop.w > 0 && crop.h > 0 && (
                  <div
                    className="ie-crop"
                    style={{ left: pct(crop.x, size.w), top: pct(crop.y, size.h), width: pct(crop.w, size.w), height: pct(crop.h, size.h) }}
                  />
                )}
                {brushTool && cursor && !loading && (
                  <div
                    className="ie-brush"
                    style={{
                      left: pct(cursor[0], size.w),
                      top: pct(cursor[1], size.h),
                      width: pct(prefs.size, size.w),
                      height: pct(prefs.size, size.h),
                    }}
                  />
                )}
              </div>
            </ZoomPane>
            <ZoomBadge zoom={zoom} hint="휠 확대 · Space/가운데 버튼 드래그 이동" />
            <div className="ie-zoom-btns">
              <button onClick={() => zoom.zoomBy(1 / 1.5)} disabled={zoom.view.s <= 1} title="축소">
                −
              </button>
              <button onClick={() => zoom.zoomBy(1.5)} title="확대">
                +
              </button>
              <button onClick={zoom.reset} title="화면에 맞춤 (0)">
                맞춤
              </button>
            </div>
            {loading && <div className="ie-msg muted">불러오는 중…</div>}
            {loadError && <div className="ie-msg error">{loadError}</div>}
            {cursor && !loading && (
              <div className="ie-coords small muted">
                {Math.floor(cursor[0])}, {Math.floor(cursor[1])}
                {crop && crop.w > 0 && ` · 선택 ${crop.w}×${crop.h}`}
              </div>
            )}
          </div>

          <div className="ie-side">
            <div className="pe-group">
              <div className="pe-label">도구</div>
              <div className="ie-tools">
                {tools.map(([t, label, key]) => (
                  <button key={t} className={`chip ${tool === t ? 'active' : ''}`} onClick={() => setTool(t)} title={`단축키 ${key}`}>
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {ref && (
              <div className="pe-group small ie-refbox">
                <div className="pe-label">비교 이미지 함께 보기</div>
                <div className="muted break">{ref.label}</div>
                <div className="row wrap">
                  {(
                    [
                      ['under', '바탕에 깔기'],
                      ['over', '위에 겹치기'],
                      ['off', '숨기기'],
                    ] as const
                  ).map(([m, label]) => (
                    <button key={m} className={`chip ${prefs.refMode === m ? 'active' : ''}`} onClick={() => setPrefs({ refMode: m })}>
                      {label}
                    </button>
                  ))}
                  <span className="muted">R 키로 전환</span>
                </div>
                {prefs.refMode === 'under' && (
                  <label className="row">
                    <span className="ie-ref-label">편집 이미지</span>
                    <input type="range" min={0} max={100} value={prefs.editOpacity} onChange={(e) => setPrefs({ editOpacity: +e.target.value })} />
                    <span className="ie-adj-val">{prefs.editOpacity}%</span>
                  </label>
                )}
                {prefs.refMode !== 'off' && (
                  <label className="row">
                    <span className="ie-ref-label">비교 이미지</span>
                    <input type="range" min={0} max={100} value={prefs.refOpacity} onChange={(e) => setPrefs({ refOpacity: +e.target.value })} />
                    <span className="ie-adj-val">{prefs.refOpacity}%</span>
                  </label>
                )}
                {prefs.refMode !== 'off' && (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={prefs.refFit === 'stretch'}
                      onChange={(e) => setPrefs({ refFit: e.target.checked ? 'stretch' : 'contain' })}
                    />
                    편집 이미지 크기에 맞춤 (끄면 비율 유지)
                  </label>
                )}
                <span className="muted">투명도는 화면 표시용이며 저장되는 이미지에는 영향이 없습니다.</span>
              </div>
            )}
            {(brushTool || tool === 'fill' || tool === 'picker' || tool === 'lasso' || tool === 'rect') && (
              <div className="pe-group">
                <div className="pe-label">색</div>
                <div className="row small">
                  <input type="color" value={prefs.color} onChange={(e) => setPrefs({ color: e.target.value })} aria-label="색" />
                  <input
                    className="ie-hex"
                    value={prefs.color}
                    onChange={(e) => /^#[0-9a-fA-F]{6}$/.test(e.target.value) && setPrefs({ color: e.target.value.toLowerCase() })}
                    aria-label="컬러코드"
                  />
                </div>
                <div className="ie-swatches">
                  {PRESET_COLORS.map((c) => (
                    <button
                      key={c}
                      className={`swatch ${prefs.color === c ? 'active' : ''}`}
                      style={{ background: c }}
                      title={c}
                      onClick={() => setPrefs({ color: c })}
                    />
                  ))}
                </div>
              </div>
            )}

            {brushTool && (
              <div className="pe-group small">
                <label className="row">
                  크기
                  <input type="range" min={1} max={200} value={Math.min(200, prefs.size)} onChange={(e) => setPrefs({ size: +e.target.value })} />
                  <input type="number" min={1} max={500} value={prefs.size} onChange={(e) => setPrefs({ size: Math.max(1, Math.min(500, +e.target.value || 1)) })} />
                  px
                </label>
                <label className="row">
                  불투명도
                  <input type="range" min={1} max={100} value={prefs.opacity} onChange={(e) => setPrefs({ opacity: +e.target.value })} />
                  {prefs.opacity}%
                </label>
                <label className="check">
                  <input type="checkbox" checked={prefs.hard} onChange={(e) => setPrefs({ hard: e.target.checked })} />
                  픽셀 단위 (가장자리 부드럽게 하지 않음 · 마스크용)
                </label>
                <span className="muted">[ / ] 크기 조절 · Shift+클릭 직선</span>
              </div>
            )}
            {tool === 'fill' && (
              <div className="pe-group small">
                <label className="row">
                  허용 오차
                  <input type="range" min={0} max={255} value={prefs.tolerance} onChange={(e) => setPrefs({ tolerance: +e.target.value })} />
                  {prefs.tolerance}
                </label>
                <label className="row">
                  불투명도
                  <input type="range" min={0} max={100} value={prefs.opacity} onChange={(e) => setPrefs({ opacity: +e.target.value })} />
                  {prefs.opacity}%
                </label>
                <label className="check">
                  <input type="checkbox" checked={prefs.global} onChange={(e) => setPrefs({ global: e.target.checked })} />
                  연결되지 않은 같은 색도 모두 바꾸기
                </label>
                <span className="muted">클릭한 곳과 비슷한 색 영역을 이 색으로 바꿉니다 (불투명도 0% = 투명하게).</span>
              </div>
            )}
            {tool === 'picker' && <div className="muted small">이미지를 클릭하면 그 픽셀의 색을 가져옵니다.</div>}
            {tool === 'pan' && (
              <div className="muted small">
                {zoom.view.s > 1
                  ? '드래그해서 보이는 부분을 옮깁니다.'
                  : '먼저 휠이나 + 버튼으로 확대한 뒤 드래그해서 보이는 부분을 옮기세요.'}{' '}
                다른 도구를 쓰는 중에도 Space 를 누른 채(또는 가운데 버튼으로) 드래그하면 이동합니다.
              </div>
            )}
            {(tool === 'lasso' || tool === 'rect') && (
              <div className="pe-group small">
                <div className="row wrap">
                  {(
                    [
                      ['new', '새 선택'],
                      ['add', '추가 (Shift)'],
                      ['sub', '빼기 (Alt)'],
                    ] as const
                  ).map(([m, label]) => (
                    <button key={m} className={`chip ${selMode === m ? 'active' : ''}`} onClick={() => setSelMode(m)}>
                      {label}
                    </button>
                  ))}
                </div>
                <label className="check">
                  <input type="checkbox" checked={prefs.selAA} onChange={(e) => setPrefs({ selAA: e.target.checked })} />
                  가장자리 부드럽게 (끄면 픽셀 단위 · 마스크용)
                </label>
                {tool === 'lasso' ? (
                  <span className="muted">
                    클릭해서 꼭짓점 추가 → 첫 점 클릭·더블클릭·Enter 로 닫기. Backspace 마지막 점 취소, Esc 그리기 취소.
                    {poly && <b> 꼭짓점 {poly.length}개</b>}
                  </span>
                ) : (
                  <span className="muted">
                    드래그해서 사각형 영역을 선택합니다 (픽셀 경계에 맞춤). 그냥 클릭하면 선택 해제.
                    {rectSel && rectSel.w > 0 && <b> {rectSel.w}×{rectSel.h}</b>}
                  </span>
                )}
                <span className="muted">선택 영역은 다음/이전 이미지로 넘어가도 유지됩니다 (크기가 다르면 비율대로 맞춤).</span>
              </div>
            )}
            {sel && (
              <div className="pe-group small ie-selbox">
                <div className="pe-label">선택 영역 {isInverted(sel) && <span className="muted">(반전됨)</span>}</div>
                <span className="muted">브러시·지우개·채우기·색 보정·투명 채우기가 선택 영역 안에서만 적용됩니다.</span>
                <div className="row wrap">
                  <button className="chip" onClick={invertSel} title="Ctrl+Shift+I">
                    반전
                  </button>
                  <button className="chip" onClick={() => setSel(null)} title="Ctrl+D">
                    선택 해제
                  </button>
                  <button className="chip" onClick={deleteSelected} title="Delete">
                    내용 지우기
                  </button>
                  <button className="chip" onClick={fillSelected}>
                    현재 색으로 채우기
                  </button>
                  <button className="chip" onClick={cropToSel}>
                    선택 범위로 자르기
                  </button>
                </div>
              </div>
            )}
            {!sel && (tool === 'lasso' || tool === 'rect') && (
              <div className="row wrap small">
                <button className="chip" onClick={selectAll} title="Ctrl+A">
                  전체 선택
                </button>
              </div>
            )}
            {tool === 'crop' && (
              <div className="pe-group small">
                <span className="muted">드래그해서 영역을 고르세요 (Shift: 정사각형).</span>
                {crop && (
                  <div className="row">
                    <span>
                      {crop.w}×{crop.h} @ {crop.x},{crop.y}
                    </span>
                    <button className="primary" onClick={applyCrop}>
                      자르기 (Enter)
                    </button>
                    <button onClick={() => setCrop(null)}>취소</button>
                  </div>
                )}
              </div>
            )}

            <div className={`pe-group small ${areaFull && !areaEditing ? '' : 'ie-areabox'}`}>
              <div className="row between">
                <div className="pe-label">편집 가능 영역</div>
                <button
                  className={`chip ${areaEditing ? 'active' : ''}`}
                  onClick={() => setAreaEditing((v) => !v)}
                  title="켜야 캔버스 가장자리를 드래그해서 영역을 바꿀 수 있습니다 (단축키 A)"
                >
                  {areaEditing ? '✓ 영역 조절 끝내기' : '영역 조절 켜기'}
                </button>
              </div>
              {(() => {
                const r = areaPx(size.w, size.h)
                const setPx = (edge: 'l' | 't' | 'r' | 'b', v: number) => {
                  const len = edge === 'l' || edge === 'r' ? size.w : size.h
                  if (!len || !Number.isFinite(v)) return
                  setArea((a) => {
                    const cur = { l: a.l * size.w, t: a.t * size.h, r: a.r * size.w, b: a.b * size.h }
                    const lo = edge === 'l' || edge === 't' ? 0 : (edge === 'r' ? cur.l : cur.t) + 1
                    const hi = edge === 'l' || edge === 't' ? (edge === 'l' ? cur.r : cur.b) - 1 : len
                    return { ...a, [edge]: Math.min(hi, Math.max(lo, Math.round(v))) / len }
                  })
                }
                return (
                  <>
                    <div className="ie-area-grid">
                      <label>
                        왼쪽 <input type="number" value={r.x0} disabled={!areaEditing} onChange={(e) => setPx('l', +e.target.value)} />
                      </label>
                      <label>
                        오른쪽 <input type="number" value={r.x1} disabled={!areaEditing} onChange={(e) => setPx('r', +e.target.value)} />
                      </label>
                      <label>
                        위 <input type="number" value={r.y0} disabled={!areaEditing} onChange={(e) => setPx('t', +e.target.value)} />
                      </label>
                      <label>
                        아래 <input type="number" value={r.y1} disabled={!areaEditing} onChange={(e) => setPx('b', +e.target.value)} />
                      </label>
                    </div>
                    <div className="row wrap">
                      <span className="muted">
                        {r.x1 - r.x0}×{r.y1 - r.y0}
                        {areaFull && ' (전체)'}
                      </span>
                      <button className="chip" onClick={() => setArea({ l: 0, t: 0, r: 1, b: 1 })} disabled={areaFull || !areaEditing}>
                        전체로
                      </button>
                    </div>
                    <span className="muted">
                      {areaEditing
                        ? '캔버스의 왼쪽·오른쪽·위·아래 가장자리 선을 드래그(또는 px 입력)해서 영역을 정한 뒤 "영역 조절 끝내기"를 누르세요. '
                        : '"영역 조절 켜기"를 눌러야 영역을 바꿀 수 있습니다. '}
                      영역 안에서만 편집이 반영되고 다음 이미지로 넘어가도 유지되며
                      (크기가 다르면 비율대로), 회전·크기 변경·자르기는 이미지 전체에 적용됩니다.
                    </span>
                  </>
                )
              })()}
            </div>

            <div className="pe-group">
              <div className="pe-label">회전·반전</div>
              <div className="row wrap">
                <button className="chip" onClick={() => rotate(-1)} disabled={loading}>
                  ⟲ 왼쪽 90°
                </button>
                <button className="chip" onClick={() => rotate(1)} disabled={loading}>
                  ⟳ 오른쪽 90°
                </button>
                <button className="chip" onClick={() => flip(true)} disabled={loading}>
                  ⇋ 좌우 반전
                </button>
                <button className="chip" onClick={() => flip(false)} disabled={loading}>
                  ⇵ 상하 반전
                </button>
              </div>
            </div>

            <div className="pe-group small">
              <div className="pe-label">크기 변경</div>
              <div className="row">
                <input type="number" min={1} max={16384} value={resizeW} onChange={(e) => setW(+e.target.value)} aria-label="너비" />×
                <input type="number" min={1} max={16384} value={resizeH} onChange={(e) => setH(+e.target.value)} aria-label="높이" />
                <label className="check">
                  <input type="checkbox" checked={lockRatio} onChange={(e) => setLockRatio(e.target.checked)} />
                  비율 유지
                </label>
              </div>
              <div className="row wrap">
                {[25, 50, 200].map((p) => (
                  <button key={p} className="chip" onClick={() => setW(Math.max(1, Math.round((size.w * p) / 100)))}>
                    {p}%
                  </button>
                ))}
                <button className={`chip ${smooth ? 'active' : ''}`} onClick={() => setSmooth(true)}>
                  부드럽게
                </button>
                <button className={`chip ${!smooth ? 'active' : ''}`} onClick={() => setSmooth(false)}>
                  픽셀 유지
                </button>
                <button onClick={applyResize} disabled={loading || (resizeW === size.w && resizeH === size.h)}>
                  적용
                </button>
              </div>
            </div>

            <div className="pe-group small">
              <div className="pe-label">색 보정</div>
              {(
                [
                  ['b', '밝기'],
                  ['c', '대비'],
                  ['s', '채도'],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="row">
                  <span className="ie-adj-label">{label}</span>
                  <input type="range" min={-100} max={100} value={adj[k]} onChange={(e) => setAdj({ ...adj, [k]: +e.target.value })} />
                  <span className="ie-adj-val">{adj[k]}</span>
                </label>
              ))}
              <div className="row">
                <button onClick={applyAdjust} disabled={!adj.b && !adj.c && !adj.s}>
                  적용
                </button>
                <button onClick={() => setAdj({ b: 0, c: 0, s: 0 })} disabled={!adj.b && !adj.c && !adj.s}>
                  초기화
                </button>
              </div>
            </div>

            <div className="pe-group small">
              <div className="pe-label">투명</div>
              <div className="row wrap">
                <button className="chip" onClick={fillTransparent} disabled={loading}>
                  투명한 부분을 현재 색으로 채우기
                </button>
              </div>
            </div>

            <div className="spacer" />
            <div className="pe-group small ie-save">
              <div className="pe-label">저장</div>
              <div className="row">
                <button className={`chip ${saveMode === 'overwrite' ? 'active' : ''}`} onClick={() => setSaveMode('overwrite')}>
                  원본 덮어쓰기
                </button>
                <button className={`chip ${saveMode === 'new' ? 'active' : ''}`} onClick={() => setSaveMode('new')}>
                  새 파일로
                </button>
              </div>
              {saveMode === 'new' && (
                <label className="row">
                  <input className="grow" value={saveName} onChange={(e) => setSaveName(e.target.value)} aria-label="새 파일 이름" />
                  <code>{item.ext}</code>
                </label>
              )}
              {hasFlip && (
                <label className="check">
                  <input type="checkbox" checked={updateFlip} onChange={(e) => setUpdateFlip(e.target.checked)} />
                  {saveMode === 'new' ? '새 파일의 _flip 도 만들기' : '연결된 _flip 이미지도 다시 만들기'}
                </label>
              )}
              <span className="muted">
                {item.ext.toUpperCase().slice(1)} 형식 그대로 저장합니다
                {['.jpg', '.jpeg', '.bmp'].includes(item.ext) && ' (투명한 부분은 흰색이 됨)'}
                {saveMode === 'new' && ' · 캡션도 복사'}. Ctrl+S 저장 · Ctrl+Shift+S 저장 후 다음
              </span>
              <div className="row">
                <button
                  className="primary grow"
                  onClick={save}
                  disabled={saving || loading || !!loadError || (saveMode === 'overwrite' && !dirty)}
                >
                  {saving ? '저장 중…' : saveMode === 'new' ? '새 파일로 저장' : '저장'}
                </button>
                <button
                  className="primary grow"
                  onClick={saveAndNext}
                  disabled={saving || loading || !!loadError || !nextPath}
                  title={nextPath ? `저장하고 다음 이미지(${nextPath})로 이동 · Ctrl+Shift+S` : '다음 이미지가 없습니다'}
                >
                  저장 후 다음 ›
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  )
}
