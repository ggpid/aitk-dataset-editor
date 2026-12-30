import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { api, fileUrl, type Item } from './api'
import { errorText, isTopModal, Modal, useUi } from './ui'
import { useZoom, ZoomBadge, ZoomPane } from './zoom'

/**
 * A small in-browser image editor: brush / eraser / bucket fill / colour picker, crop,
 * rotate & flip, resize and brightness-contrast-saturation. Pixels stay in a canvas;
 * saving uploads a lossless PNG and the server writes it in the original format.
 */

type Tool = 'brush' | 'eraser' | 'shape' | 'fill' | 'picker' | 'rect' | 'lasso' | 'crop' | 'pan'
type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse'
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

/** Bounding box (x0,y0 inclusive; x1,y1 exclusive) of the non-transparent pixels of a mask. */
function maskBBox(m: HTMLCanvasElement): Rect | null {
  const d = ctx2d(m).getImageData(0, 0, m.width, m.height).data
  let x0 = m.width
  let y0 = m.height
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < m.height; y++) {
    const row = y * m.width * 4
    for (let x = 0; x < m.width; x++)
      if (d[row + x * 4 + 3]) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
}
const rectPts = (r: Rect): Pt[] => [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]]
/** Pixels floating above the image after a paste or a free transform, until applied
 * (x,y = top-left in image px). ``quad`` is where the canvas corners land (TL, TR, BR, BL,
 * relative to x,y; a plain rectangle when absent). ``base`` is the image before the pixels
 * were lifted out, restored when the transform is cancelled. */
type Floating = {
  canvas: HTMLCanvasElement
  x: number
  y: number
  quad?: Pt[]
  base?: HTMLCanvasElement
  /** A lifted polygon: its vertices in canvas px (src) and, once a vertex has been dragged,
   * where they are now (dst, relative to x,y). With dst the pixels follow the vertices
   * (mean value coordinates) instead of the quad. */
  mesh?: { src: Pt[]; dst: Pt[] | null }
}
const rectQuad = (w: number, h: number): Pt[] => [[0, 0], [w, 0], [w, h], [0, h]]
const quadOf = (f: Floating): Pt[] => f.quad ?? rectQuad(f.canvas.width, f.canvas.height)
const quadBox = (q: Pt[]) => {
  const xs = q.map((p) => p[0])
  const ys = q.map((p) => p[1])
  const x0 = Math.min(...xs)
  const y0 = Math.min(...ys)
  return { x0, y0, x1: Math.max(...xs), y1: Math.max(...ys) }
}
const centroid = (q: Pt[]): Pt => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4]
const rotatePts = (q: Pt[], c: Pt, a: number): Pt[] => {
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  return q.map(([x, y]) => [c[0] + (x - c[0]) * cos - (y - c[1]) * sin, c[1] + (x - c[0]) * sin + (y - c[1]) * cos])
}

/** Projective map from source pixels (0..w, 0..h) onto quad q (TL, TR, BR, BL):
 * X = (A s + B t + C) / (G s + H t + 1), Y = (D s + E t + F) / (G s + H t + 1). */
function homography(w: number, h: number, q: Pt[]): number[] {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3
  let a, b, d, e, g, hh
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    // parallelogram: affine
    a = x1 - x0; b = x3 - x0; d = y1 - y0; e = y3 - y0; g = 0; hh = 0
  } else {
    const den = dx1 * dy2 - dx2 * dy1
    g = (dx3 * dy2 - dx2 * dy3) / den
    hh = (dx1 * dy3 - dx3 * dy1) / den
    a = x1 - x0 + g * x1; b = x3 - x0 + hh * x3
    d = y1 - y0 + g * y1; e = y3 - y0 + hh * y3
  }
  return [a / w, b / h, x0, d / w, e / h, y0, g / w, hh / h]
}

const applyH = (M: number[], [s, t]: Pt): Pt => {
  const d = M[6] * s + M[7] * t + 1
  return [(M[0] * s + M[1] * t + M[2]) / d, (M[3] * s + M[4] * t + M[5]) / d]
}
/** Inverse of a homography from ``homography`` (maps image px back to source px). */
const invH = ([A, B, C, D, E, F, G, H]: number[]) => {
  const i = [E - F * H, C * H - B, B * F - C * E, F * G - D, A - C * G, C * D - A * F, D * H - E * G, B * G - A * H, A * E - B * D]
  return ([X, Y]: Pt): Pt => {
    const w = i[6] * X + i[7] * Y + i[8]
    return [(i[0] * X + i[1] * Y + i[2]) / w, (i[3] * X + i[4] * Y + i[5]) / w]
  }
}
/** Point map that carries quad q0 onto quad q1 (same corner order). */
const quadToQuad = (q0: Pt[], q1: Pt[]) => {
  const back = invH(homography(1, 1, q0))
  const fwd = homography(1, 1, q1)
  return (p: Pt) => applyH(fwd, back(p))
}
/** Where the polygon vertices of a lifted selection are now (relative to x,y). */
const meshDst = (f: Floating): Pt[] | null => {
  if (!f.mesh) return null
  if (f.mesh.dst) return f.mesh.dst
  const M = homography(f.canvas.width, f.canvas.height, quadOf(f))
  return f.mesh.src.map((p) => applyH(M, p))
}
/** Bounding box of the floating pixels (relative to x,y). */
const floatBox = (f: Floating) => quadBox(f.mesh?.dst ?? quadOf(f))

/** Mean value coordinates of p in polygon v (any simple polygon); null when outside. */
function mvc(p: Pt, v: Pt[], w: Float64Array): boolean {
  const n = v.length
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = v[i]
    const [xj, yj] = v[j]
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside
  }
  if (!inside) return false
  const sx = new Float64Array(n)
  const sy = new Float64Array(n)
  const r = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    sx[i] = v[i][0] - p[0]
    sy[i] = v[i][1] - p[1]
    r[i] = Math.hypot(sx[i], sy[i])
    if (r[i] < 1e-9) {
      w.fill(0)
      w[i] = 1
      return true
    }
  }
  const tanHalf = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const A = sx[i] * sy[j] - sx[j] * sy[i]
    const D = sx[i] * sx[j] + sy[i] * sy[j]
    if (Math.abs(A) < 1e-12 && D < 0) {
      // on the edge i-j: linear between the two
      w.fill(0)
      w[i] = r[j] / (r[i] + r[j])
      w[j] = r[i] / (r[i] + r[j])
      return true
    }
    tanHalf[i] = (r[i] * r[j] - D) / A
  }
  let sum = 0
  for (let i = 0; i < n; i++) {
    w[i] = (tanHalf[(i + n - 1) % n] + tanHalf[i]) / r[i]
    sum += w[i]
  }
  if (!Number.isFinite(sum) || Math.abs(sum) < 1e-12) return false
  for (let i = 0; i < n; i++) w[i] /= sum
  return true
}

/** Sample ``sd`` (sw×sh RGBA) at continuous source px (s, t) into ``od[o..o+3]``. */
function sampleAt(od: Uint8ClampedArray, o: number, sd: Uint8ClampedArray, sw: number, sh: number, s: number, t: number, smooth: boolean) {
  if (!(s >= 0 && t >= 0 && s < sw && t < sh)) return
  if (!smooth) {
    const k = ((t | 0) * sw + (s | 0)) * 4
    od[o] = sd[k]
    od[o + 1] = sd[k + 1]
    od[o + 2] = sd[k + 2]
    od[o + 3] = sd[k + 3]
    return
  }
  // bilinear with premultiplied alpha
  const fx = s - 0.5
  const fy = t - 0.5
  const ix = Math.floor(fx)
  const iy = Math.floor(fy)
  const ax = fx - ix
  const ay = fy - iy
  let r = 0, g = 0, b = 0, a = 0
  for (let j = 0; j < 4; j++) {
    const cx = Math.min(sw - 1, Math.max(0, ix + (j & 1)))
    const cy = Math.min(sh - 1, Math.max(0, iy + (j >> 1)))
    const wt = (j & 1 ? ax : 1 - ax) * (j >> 1 ? ay : 1 - ay)
    const k = (cy * sw + cx) * 4
    const al = sd[k + 3] * wt
    r += sd[k] * al
    g += sd[k + 1] * al
    b += sd[k + 2] * al
    a += al
  }
  if (a <= 0) return
  od[o] = r / a
  od[o + 1] = g / a
  od[o + 2] = b / a
  od[o + 3] = a
}

/** Warp ``src`` so its polygon ``srcPts`` lands on ``dstPts``, rendering the dst box
 * (x0, y0, bw×bh, in dst px) at ``k`` canvas px per dst px. */
function warpMesh(src: HTMLCanvasElement, srcPts: Pt[], dstPts: Pt[], x0: number, y0: number, bw: number, bh: number, k: number, smooth: boolean) {
  const ow = Math.max(1, Math.round(bw * k))
  const oh = Math.max(1, Math.round(bh * k))
  const out = new ImageData(ow, oh)
  const od = out.data
  const sw = src.width
  const sh = src.height
  const sd = ctx2d(src).getImageData(0, 0, sw, sh).data
  const n = srcPts.length
  const w = new Float64Array(n)
  const p: Pt = [0, 0]
  for (let py = 0; py < oh; py++) {
    p[1] = y0 + ((py + 0.5) * bh) / oh
    for (let px = 0; px < ow; px++) {
      p[0] = x0 + ((px + 0.5) * bw) / ow
      if (!mvc(p, dstPts, w)) continue
      let s = 0
      let t = 0
      for (let i = 0; i < n; i++) {
        s += w[i] * srcPts[i][0]
        t += w[i] * srcPts[i][1]
      }
      sampleAt(od, (py * ow + px) * 4, sd, sw, sh, s, t, smooth)
    }
  }
  const c = makeCanvas(ow, oh)
  ctx2d(c).putImageData(out, 0, 0)
  return c
}

/** Draw ``src`` warped onto the quad ``q`` (absolute image px) over ``dst``. */
function drawWarped(dst: HTMLCanvasElement, src: HTMLCanvasElement, q: Pt[], smooth: boolean) {
  const sw = src.width
  const sh = src.height
  const M = homography(sw, sh, q)
  if (!M.every(Number.isFinite)) return
  const [A, B, C, D, E, F, G, H] = M
  const ctx = ctx2d(dst)
  if (Math.abs(G) < 1e-12 && Math.abs(H) < 1e-12) {
    ctx.save()
    ctx.imageSmoothingEnabled = smooth
    ctx.imageSmoothingQuality = 'high'
    ctx.setTransform(A, D, B, E, C, F)
    ctx.drawImage(src, 0, 0)
    ctx.restore()
    return
  }
  // perspective: map every destination pixel back into the source
  const i0 = E - F * H, i1 = C * H - B, i2 = B * F - C * E
  const i3 = F * G - D, i4 = A - C * G, i5 = C * D - A * F
  const i6 = D * H - E * G, i7 = B * G - A * H, i8 = A * E - B * D
  const bb = quadBox(q)
  const x0 = Math.max(0, Math.floor(bb.x0))
  const y0 = Math.max(0, Math.floor(bb.y0))
  const x1 = Math.min(dst.width, Math.ceil(bb.x1))
  const y1 = Math.min(dst.height, Math.ceil(bb.y1))
  if (x1 <= x0 || y1 <= y0) return
  const bw = x1 - x0
  const bh = y1 - y0
  const sd = ctx2d(src).getImageData(0, 0, sw, sh).data
  const out = new ImageData(bw, bh)
  const od = out.data
  for (let py = 0; py < bh; py++) {
    const Y = y0 + py + 0.5
    for (let px = 0; px < bw; px++) {
      const X = x0 + px + 0.5
      const w = i6 * X + i7 * Y + i8
      if (Math.abs(w) < 1e-12) continue
      const s = (i0 * X + i1 * Y + i2) / w
      const t = (i3 * X + i4 * Y + i5) / w
      sampleAt(od, (py * bw + px) * 4, sd, sw, sh, s, t, smooth)
    }
  }
  const tmp = makeCanvas(bw, bh)
  ctx2d(tmp).putImageData(out, 0, 0)
  ctx.drawImage(tmp, x0, y0)
}
type Rect = { x: number; y: number; w: number; h: number }
/** One history state: every layer's pixels (unchanged layers share the previous ImageData). */
type Snapshot = { layers: { id: string; name: string; data: ImageData }[]; active: string }
/** A layer: its own canvas (the active one is what the tools draw on), shown stacked in order. */
type Layer = { id: string; name: string; canvas: HTMLCanvasElement; visible: boolean; opacity: number }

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
  cutFillOn: boolean // cut leaves cutFillColor instead of transparency
  cutFillColor: string
  xfSmooth: boolean // free transform: smooth resampling (off: nearest, for masks)
  refMode: RefMode // compare: the other image under / over the edited one
  refOpacity: number
  editOpacity: number // display-only opacity of the edited image
  refFit: 'stretch' | 'contain'
  shape: ShapeKind
  shapeWidth: number
  shapeFill: boolean // rectangle / ellipse filled instead of outlined
  shapeNewLayer: boolean // each shape on a new layer
  eraseReplace: boolean // eraser swaps one colour for another instead of erasing
  eraseFrom: string // colour to replace (#rrggbb)
  eraseTo: string // replacement colour (#rrggbb)
  eraseToClear: boolean // replace with transparency
  eraseTol: number // 0..255 per channel
}
const DEFAULT_PREFS: Prefs = {
  color: '#ffffff',
  size: 12,
  opacity: 100,
  hard: false,
  tolerance: 16,
  global: false,
  selAA: false,
  cutFillOn: false,
  cutFillColor: '#ffffff',
  xfSmooth: true,
  refMode: 'under',
  refOpacity: 100,
  editOpacity: 70,
  refFit: 'stretch',
  shape: 'rect',
  shapeWidth: 3,
  shapeFill: false,
  eraseReplace: false,
  eraseFrom: '#ffffff',
  eraseTo: '#000000',
  eraseToClear: false,
  eraseTol: 16,
  shapeNewLayer: false,
}

const AREA_KEY = 'aitk-editor.image-editor.area:'
type Area = { l: number; t: number; r: number; b: number }
/** The editable area last used for this dataset (whole image when none / invalid). */
function loadArea(dataset: string): { area: Area; inverted: boolean } {
  const whole = { area: { l: 0, t: 0, r: 1, b: 1 }, inverted: false }
  try {
    const v = JSON.parse(localStorage.getItem(AREA_KEY + dataset) ?? 'null')
    const a = v?.area
    const ok = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 1
    if (!a || ![a.l, a.t, a.r, a.b].every(ok) || a.l >= a.r || a.t >= a.b) return whole
    return { area: { l: a.l, t: a.t, r: a.r, b: a.b }, inverted: !!v.inverted }
  } catch {
    return whole
  }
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
const PRESET_COLORS = ['#ffffff', '#000000', '#808080', '#b9b543', '#666666', '#a34f4f', '#5768bc', '#14991d']

const hexToRgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const
}
/** Pixels of ``src`` within ``tol`` of colour ``from`` (per channel, non-transparent), painted
 * opaque in colour ``to``; everything else transparent. */
function colorMatchCanvas(src: HTMLCanvasElement, from: string, tol: number, to: string) {
  const [fr, fg, fb] = hexToRgb(from)
  const [tr, tg, tb] = hexToRgb(to)
  const img = ctx2d(src).getImageData(0, 0, src.width, src.height)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const hit = d[i + 3] > 0 && Math.abs(d[i] - fr) <= tol && Math.abs(d[i + 1] - fg) <= tol && Math.abs(d[i + 2] - fb) <= tol
    if (hit) {
      d[i] = tr
      d[i + 1] = tg
      d[i + 2] = tb
      d[i + 3] = 255
    } else d[i + 3] = 0
  }
  const out = makeCanvas(src.width, src.height)
  ctx2d(out).putImageData(img, 0, 0)
  return out
}
const rgbToHex = (r: number, g: number, b: number) => '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)

/** Draw a shape from a to b on ctx (cleared first). Shift: 45° lines / square boxes.
 * ``hard``: no antialiasing (alpha thresholded), for masks. */
function drawShape(ctx: CanvasRenderingContext2D, kind: ShapeKind, a: Pt, b0: Pt, shift: boolean, width: number, fill: boolean, hard: boolean, color: string) {
  const W = ctx.canvas.width
  const H = ctx.canvas.height
  ctx.clearRect(0, 0, W, H)
  let b = b0
  const dx = b0[0] - a[0]
  const dy = b0[1] - a[1]
  if (shift) {
    if (kind === 'line' || kind === 'arrow') {
      const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4)
      const len = Math.hypot(dx, dy)
      b = [a[0] + Math.cos(ang) * len, a[1] + Math.sin(ang) * len]
    } else {
      const d = Math.max(Math.abs(dx), Math.abs(dy))
      b = [a[0] + (dx < 0 ? -d : d), a[1] + (dy < 0 ? -d : d)]
    }
  }
  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = width
  const pad = width * 4 + 12
  const bx0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - pad))
  const by0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - pad))
  const bx1 = Math.min(W, Math.ceil(Math.max(a[0], b[0]) + pad))
  const by1 = Math.min(H, Math.ceil(Math.max(a[1], b[1]) + pad))
  if (kind === 'line' || kind === 'arrow') {
    // odd widths sit on pixel centres so a 1px line stays one pixel wide
    const snap = (v: number) => (width % 2 ? Math.floor(v) + 0.5 : Math.round(v))
    const p0: Pt = [snap(a[0]), snap(a[1])]
    let p1: Pt = [snap(b[0]), snap(b[1])]
    ctx.lineCap = kind === 'line' ? 'round' : 'butt'
    if (kind === 'arrow') {
      const ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0])
      const head = Math.max(10, width * 4)
      const tip = p1
      ctx.beginPath()
      ctx.moveTo(tip[0], tip[1])
      ctx.lineTo(tip[0] - head * Math.cos(ang - Math.PI / 7), tip[1] - head * Math.sin(ang - Math.PI / 7))
      ctx.lineTo(tip[0] - head * Math.cos(ang + Math.PI / 7), tip[1] - head * Math.sin(ang + Math.PI / 7))
      ctx.closePath()
      ctx.fill()
      p1 = [tip[0] - head * 0.8 * Math.cos(ang), tip[1] - head * 0.8 * Math.sin(ang)] // shaft ends inside the head
    }
    ctx.beginPath()
    ctx.moveTo(p0[0], p0[1])
    ctx.lineTo(p1[0], p1[1])
    ctx.stroke()
  } else {
    const x0 = Math.round(Math.min(a[0], b[0]))
    const y0 = Math.round(Math.min(a[1], b[1]))
    const x1 = Math.round(Math.max(a[0], b[0]))
    const y1 = Math.round(Math.max(a[1], b[1]))
    const w = x1 - x0
    const h = y1 - y0
    // outlines stay inside the dragged box
    const solid = fill || w <= width * 2 || h <= width * 2
    if (kind === 'rect') {
      ctx.lineJoin = 'miter'
      if (solid) ctx.fillRect(x0, y0, w, h)
      else ctx.strokeRect(x0 + width / 2, y0 + width / 2, w - width, h - width)
    } else {
      ctx.beginPath()
      const rx = solid ? w / 2 : (w - width) / 2
      const ry = solid ? h / 2 : (h - width) / 2
      ctx.ellipse(x0 + w / 2, y0 + h / 2, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2)
      if (solid) ctx.fill()
      else ctx.stroke()
    }
  }
  ctx.restore()
  if (hard && bx1 > bx0 && by1 > by0) {
    const img = ctx.getImageData(bx0, by0, bx1 - bx0, by1 - by0)
    const d = img.data
    for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 128 ? 255 : 0
    ctx.putImageData(img, bx0, by0)
  }
  return Math.hypot(b[0] - a[0], b[1] - a[1])
}

/** #rrggbb text field that only reports valid values. */
function HexInput({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  return (
    <input
      className="hex-input"
      value={text}
      disabled={disabled}
      spellCheck={false}
      onChange={(e) => {
        const v = e.target.value.trim()
        setText(v)
        const hex = v.startsWith('#') ? v : `#${v}`
        if (/^#[0-9a-fA-F]{6}$/.test(hex)) onChange(hex.toLowerCase())
      }}
      onBlur={() => setText(value)}
      onKeyDown={(e) => e.stopPropagation()}
      style={{ width: 80 }}
    />
  )
}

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
  for (const [py, x0, x1] of hardRows(x, y, size)) ctx.fillRect(x0, py, x1 - x0 + 1, 1)
}

/** Pixels a hard ("픽셀 단위") stamp paints, as rows [y, x0, x1] (inclusive). Pixel centres
 * within the circle; odd sizes centre on a pixel, even on a pixel corner. */
function hardRows(x: number, y: number, size: number): [number, number, number][] {
  if (size <= 1) return [[Math.floor(y), Math.floor(x), Math.floor(x)]]
  const r = size / 2
  const cx = size % 2 ? Math.floor(x) + 0.5 : Math.round(x)
  const cy = size % 2 ? Math.floor(y) + 0.5 : Math.round(y)
  const rows: [number, number, number][] = []
  for (let py = Math.floor(cy - r); py <= Math.ceil(cy + r); py++) {
    const dy = py + 0.5 - cy
    if (Math.abs(dy) > r) continue
    const half = Math.sqrt(r * r - dy * dy)
    const x0 = Math.ceil(cx - half - 0.5)
    const x1 = Math.floor(cx + half - 0.5)
    if (x1 >= x0) rows.push([py, x0, x1])
  }
  return rows
}

/** Outline (SVG points) around the pixels of ``hardRows``: right edges down, left edges up. */
function hardOutline(rows: [number, number, number][]): string {
  const right = rows.flatMap(([py, , x1]) => [`${x1 + 1},${py}`, `${x1 + 1},${py + 1}`])
  const left = rows
    .slice()
    .reverse()
    .flatMap(([py, x0]) => [`${x0},${py + 1}`, `${x0},${py}`])
  return [...right, ...left].join(' ')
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
  // Layers: canvasRef always points at the active layer's canvas, so every tool edits that layer.
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const layerSeq = useRef(1)
  const [layers, setLayersState] = useState<Layer[]>(() => [{ id: 'bg', name: '배경', canvas: makeCanvas(1, 1), visible: true, opacity: 100 }])
  const [activeId, setActiveIdState] = useState('bg')
  const layersRef = useRef(layers)
  const activeRef = useRef(activeId)
  if (!canvasRef.current) canvasRef.current = layers[0].canvas
  const setLayers = (list: Layer[], active: string) => {
    layersRef.current = list
    activeRef.current = active
    canvasRef.current = list.find((l) => l.id === active)!.canvas
    setLayersState(list)
    setActiveIdState(active)
  }
  const [renamingLayer, setRenamingLayer] = useState<string | null>(null)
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
  const [area, setArea] = useState(() => loadArea(dataset).area)
  const [areaEditing, setAreaEditing] = useState(false) // edges can be changed only while this is on
  const [areaInverted, setAreaInverted] = useState(() => loadArea(dataset).inverted) // edit only OUTSIDE the rectangle
  // Remember the area per dataset in this browser.
  useEffect(() => {
    try {
      const full = area.l <= 0 && area.t <= 0 && area.r >= 1 && area.b >= 1
      if (full && !areaInverted) localStorage.removeItem(AREA_KEY + dataset)
      else localStorage.setItem(AREA_KEY + dataset, JSON.stringify({ area, inverted: areaInverted }))
    } catch {
      /* storage unavailable */
    }
  }, [dataset, area, areaInverted])
  const areaFull = area.l <= 0 && area.t <= 0 && area.r >= 1 && area.b >= 1
  const areaInv = areaInverted && !areaFull // inverting the whole image would leave nothing
  const areaPx = (w: number, h: number) => ({
    x0: Math.round(area.l * w),
    y0: Math.round(area.t * h),
    x1: Math.round(area.r * w),
    y1: Math.round(area.b * h),
  })
  const edgeDrag = useRef<{ id: number; edge: 'l' | 't' | 'r' | 'b' } | null>(null)
  /** Where edits may land: selection ∩ editable area (null = everywhere). Cached per state. */
  const maskCache = useRef<{ key: string; mask: HTMLCanvasElement | null }>({ key: '', mask: null })
  const editMask = (withSel = true): HTMLCanvasElement | null => {
    const c = canvasRef.current
    if (!c) return null
    const cur = withSel ? selRef.current : null
    const key = `${withSel ? selRev : '-'}|${area.l},${area.t},${area.r},${area.b}|${areaInv}|${c.width}x${c.height}`
    if (maskCache.current.key === key) return maskCache.current.mask
    let m: HTMLCanvasElement | null = cur?.mask ?? null
    if (!areaFull) {
      const r = areaPx(c.width, c.height)
      m = makeCanvas(c.width, c.height)
      const mctx = ctx2d(m)
      mctx.fillStyle = '#fff'
      if (areaInv) {
        // everything except the rectangle
        mctx.fillRect(0, 0, m.width, m.height)
        mctx.clearRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0)
        if (cur) {
          mctx.globalCompositeOperation = 'destination-in'
          mctx.drawImage(cur.mask, 0, 0)
        }
      } else {
        if (cur) {
          mctx.drawImage(cur.mask, 0, 0)
          mctx.globalCompositeOperation = 'destination-in'
        }
        mctx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0)
      }
    }
    maskCache.current = { key, mask: m }
    return m
  }
  const hasMask = !!sel || !areaFull
  const [poly, setPoly] = useState<Pt[] | null>(null)
  const polyOp = useRef<SelOp>('new')
  const [selMode, setSelMode] = useState<SelOp>('new')
  const [rectDraft, setRectDraft] = useState<Rect>({ x: 0, y: 0, w: 64, h: 64 }) // px inputs without a selection
  // copy / paste: the clipboard survives moving to another image; a paste floats until applied
  const clipboard = useRef<Floating | null>(null)
  const [, setClipRev] = useState(0)
  const floatingRef = useRef<Floating | null>(null)
  const [floating, setFloatingState] = useState<Floating | null>(null)
  const setFloating = (f: Floating | null) => {
    floatingRef.current = f
    setFloatingState(f)
  }
  const floatDrag = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number } | null>(null)
  // free transform handles: 'free' scales/rotates, 'distort' moves corners on their own (Ctrl does it too)
  // 'vertex': drag the lifted polygon's own vertices one by one
  const [xfMode, setXfMode] = useState<'free' | 'distort' | 'vertex'>('free')
  const xfDrag = useRef<{ id: number; kind: 'corner' | 'edge' | 'rotate' | 'vertex'; i: number; q0: Pt[]; p0: Pt; dst0: Pt[] | null } | null>(null)
  const meshCanvasRef = useRef<HTMLCanvasElement>(null)
  const floatCanvasRef = useRef<HTMLCanvasElement>(null)
  const dimRef = useRef<HTMLCanvasElement>(null)

  const adjPrevRef = useRef<HTMLCanvasElement>(null)

  const zoom = useZoom(item?.path, tool === 'pan', tool === 'pan', true) // right-drag always pans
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
    setFloating(null)
    setSaveName(`${item.name.slice(0, item.name.length - item.ext.length)}_edit`)
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      // a fresh image starts with a single background layer
      const c = layersRef.current[0].canvas
      layerSeq.current = 1
      setLayers([{ id: 'bg', name: '배경', canvas: c, visible: true, opacity: 100 }], 'bg')
      c.width = img.naturalWidth
      c.height = img.naturalHeight
      const ctx = ctx2d(c)
      ctx.clearRect(0, 0, c.width, c.height)
      ctx.drawImage(img, 0, 0)
      history.current = []
      hIndex.current = 0
      history.current = [takeSnapshot('all')]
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
  /** Snapshot all layers; only ``changed`` ones are read back, the rest reuse the last state. */
  function takeSnapshot(changed: 'all' | string[] = [activeRef.current]): Snapshot {
    const prev = history.current[hIndex.current]
    const old = new Map(prev?.layers.map((l) => [l.id, l.data]) ?? [])
    return {
      active: activeRef.current,
      layers: layersRef.current.map((l) => {
        const o = old.get(l.id)
        const reuse = o && changed !== 'all' && !changed.includes(l.id) && o.width === l.canvas.width && o.height === l.canvas.height
        return { id: l.id, name: l.name, data: reuse ? o : ctx2d(l.canvas).getImageData(0, 0, l.canvas.width, l.canvas.height) }
      }),
    }
  }
  const historyBytes = (h: Snapshot[]) => {
    const seen = new Set<ImageData>()
    let n = 0
    for (const snap of h) for (const l of snap.layers) if (!seen.has(l.data)) (seen.add(l.data), (n += l.data.data.length))
    return n
  }
  /** Record a history state. ``changed``: layers whose pixels changed (default: the active one). */
  const commit = useCallback((changed?: 'all' | string[]) => {
    const c = canvasRef.current!
    const snap = takeSnapshot(changed)
    const h = history.current.slice(0, hIndex.current + 1)
    h.push(snap)
    // keep memory bounded: drop the oldest states (at least 5 remain)
    while (h.length > 5 && historyBytes(h) > HISTORY_BYTES) {
      h.shift()
      savedAt.current -= 1 // saved state may have scrolled out (then never "clean" again)
    }
    history.current = h
    hIndex.current = h.length - 1
    setSize((s) => (s.w === c.width && s.h === c.height ? s : { w: c.width, h: c.height }))
    bump()
  }, [])

  const restore = (i: number) => {
    const snap = history.current[i]
    // rebuild the layer stack; existing layers keep their canvas, visibility and opacity
    const cur = new Map(layersRef.current.map((l) => [l.id, l]))
    const list = snap.layers.map((ls) => {
      const ex = cur.get(ls.id)
      const canvas = ex?.canvas ?? makeCanvas(ls.data.width, ls.data.height)
      if (canvas.width !== ls.data.width || canvas.height !== ls.data.height) {
        canvas.width = ls.data.width
        canvas.height = ls.data.height
      }
      ctx2d(canvas).putImageData(ls.data, 0, 0)
      return { id: ls.id, name: ls.name, canvas, visible: ex?.visible ?? true, opacity: ex?.opacity ?? 100 }
    })
    setLayers(list, snap.active)
    const w = list[0].canvas.width
    const h = list[0].canvas.height
    if (selRef.current && (selRef.current.mask.width !== w || selRef.current.mask.height !== h)) setSel(null)
    hIndex.current = i
    setSize({ w, h })
    setResizeW(w)
    setResizeH(h)
    setCrop(null)
    bump()
  }
  const undo = () => {
    if (floatingRef.current) return cancelFloating() // first undo drops an unapplied paste / transform
    if (hIndex.current > 0) restore(hIndex.current - 1)
  }
  const redo = () => !floatingRef.current && hIndex.current < history.current.length - 1 && restore(hIndex.current + 1)

  /** Transform every layer with ``fn`` (crop / rotate / flip / resize). */
  const replaceWith = (fn: (c: HTMLCanvasElement) => HTMLCanvasElement) => {
    for (const l of layersRef.current) {
      const out = fn(l.canvas)
      l.canvas.width = out.width
      l.canvas.height = out.height
      ctx2d(l.canvas).drawImage(out, 0, 0)
    }
    const c = canvasRef.current!
    setResizeW(c.width)
    setResizeH(c.height)
    setCrop(null)
    setSel(null) // geometry changed
    setPoly(null)
    setFloating(null)
    commit('all')
  }

  /** Write ``next`` (a full-size version of the image) into the canvas, but only inside the
   * selection when there is one (partial mask alpha blends old and new). */
  const commitMasked = (next: HTMLCanvasElement, withSel = true) => {
    const c = canvasRef.current!
    const ctx = ctx2d(c)
    const m = editMask(withSel)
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
    const b = maskBBox(m)
    if (!b) return toast('선택된 픽셀이 없습니다.', 'info')
    replaceWith((c) => {
      const out = makeCanvas(b.w, b.h)
      ctx2d(out).drawImage(c, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h)
      return out
    })
  }

  /** Replace the selection with a rectangle given in image px (clamped to the image). */
  const selectRect = (r: Rect) => {
    const c = canvasRef.current!
    const x = Math.min(c.width - 1, Math.max(0, Math.round(r.x)))
    const y = Math.min(c.height - 1, Math.max(0, Math.round(r.y)))
    const w = Math.min(c.width - x, Math.max(1, Math.round(r.w)))
    const h = Math.min(c.height - y, Math.max(1, Math.round(r.h)))
    addShape(rectPts({ x, y, w, h }), 'new')
  }
  /** Move the selection outline by (dx, dy) image px. */
  const moveSel = (dx: number, dy: number) => {
    const cur = selRef.current
    if (!cur || (!dx && !dy)) return
    const c = canvasRef.current!
    const m = makeCanvas(cur.mask.width, cur.mask.height)
    ctx2d(m).drawImage(cur.mask, dx, dy)
    const kx = cur.base.w / c.width
    const ky = cur.base.h / c.height
    const steps = cur.steps.map((st) =>
      st.kind === 'shape' ? { ...st, pts: st.pts.map(([x, y]) => [x + dx * kx, y + dy * ky] as Pt) } : st,
    )
    setSel({ mask: m, steps, base: cur.base })
  }
  /** Offset that centres a box of w×h inside the editable area (whole image when unrestricted). */
  const centreOffset = (box: Rect, horizontal: boolean) => {
    const c = canvasRef.current!
    const a = areaInv ? { x0: 0, y0: 0, x1: c.width, y1: c.height } : areaPx(c.width, c.height)
    return horizontal
      ? Math.round(a.x0 + (a.x1 - a.x0 - box.w) / 2) - box.x
      : Math.round(a.y0 + (a.y1 - a.y0 - box.h) / 2) - box.y
  }
  const centre = (horizontal: boolean) => {
    const f = floatingRef.current
    if (f) {
      const bb = floatBox(f)
      const box = { x: Math.round(f.x + bb.x0), y: Math.round(f.y + bb.y0), w: Math.round(bb.x1 - bb.x0), h: Math.round(bb.y1 - bb.y0) }
      const d = centreOffset(box, horizontal)
      return setFloating(horizontal ? { ...f, x: f.x + d } : { ...f, y: f.y + d })
    }
    const m = selRef.current?.mask
    const b = m && maskBBox(m)
    if (!b) return
    const d = centreOffset(b, horizontal)
    moveSel(horizontal ? d : 0, horizontal ? 0 : d)
  }

  /** Copy the selected pixels (or the whole image) into the editor clipboard. */
  const copySel = (quiet = false) => {
    const c = canvasRef.current!
    const m = selRef.current?.mask
    const b = m ? maskBBox(m) : { x: 0, y: 0, w: c.width, h: c.height }
    if (!b) {
      toast('선택된 픽셀이 없습니다.', 'info')
      return false
    }
    const out = makeCanvas(b.w, b.h)
    const o = ctx2d(out)
    o.drawImage(c, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h)
    if (m) {
      o.globalCompositeOperation = 'destination-in'
      o.drawImage(m, -b.x, -b.y)
    }
    clipboard.current = { canvas: out, x: b.x, y: b.y }
    setClipRev((r) => r + 1)
    if (!quiet) toast(`${b.w}×${b.h} 복사됨 — Ctrl+V 로 붙여넣기 (다른 이미지에도 가능)`, 'info')
    return true
  }
  const cutSel = () => {
    if (!copySel(true)) return
    const c = canvasRef.current!
    const p = prefsRef.current
    // the cut part becomes transparent, or the chosen colour when that option is on
    const next = makeCanvas(c.width, c.height)
    if (p.cutFillOn) {
      const n = ctx2d(next)
      n.fillStyle = p.cutFillColor
      n.fillRect(0, 0, next.width, next.height)
    }
    commitMasked(next)
    toast(`잘라냄 (${p.cutFillOn ? `${p.cutFillColor} 로 채움` : '투명'}) — Ctrl+V 로 붙여넣기`, 'info')
  }
  /** Paste the clipboard as a floating layer at the place it was copied from (clamped). */
  const paste = () => {
    const clip = clipboard.current
    if (!clip) return toast('복사한 내용이 없습니다. 먼저 Ctrl+C 로 복사하세요.', 'info')
    if (floatingRef.current) commitFloating()
    const c = canvasRef.current!
    const x = Math.min(Math.max(0, clip.x), Math.max(0, c.width - clip.canvas.width))
    const y = Math.min(Math.max(0, clip.y), Math.max(0, c.height - clip.canvas.height))
    setFloating({ canvas: clip.canvas, x, y, quad: rectQuad(clip.canvas.width, clip.canvas.height) })
  }
  const copyAndFloat = () => {
    if (copySel(true)) paste()
  }
  /** Draw the floating pixels into the image (only inside the editable area). */
  const commitFloating = () => {
    const f = floatingRef.current
    if (!f) return
    const next = copyOfCanvas()
    const smooth = prefsRef.current.xfSmooth
    if (f.mesh?.dst) {
      const bb = floatBox(f)
      const x0 = Math.max(0, Math.floor(f.x + bb.x0))
      const y0 = Math.max(0, Math.floor(f.y + bb.y0))
      const x1 = Math.min(next.width, Math.ceil(f.x + bb.x1))
      const y1 = Math.min(next.height, Math.ceil(f.y + bb.y1))
      if (x1 > x0 && y1 > y0) {
        const dst = f.mesh.dst.map(([x, y]) => [f.x + x, f.y + y] as Pt)
        ctx2d(next).drawImage(warpMesh(f.canvas, f.mesh.src, dst, x0, y0, x1 - x0, y1 - y0, 1, smooth), x0, y0)
      }
    } else if (f.quad) drawWarped(next, f.canvas, f.quad.map(([x, y]) => [f.x + x, f.y + y] as Pt), smooth)
    else ctx2d(next).drawImage(f.canvas, f.x, f.y)
    setFloating(null)
    commitMasked(next, false)
  }
  /** Drop the floating pixels; a lifted selection goes back where it was. */
  const cancelFloating = () => {
    const f = floatingRef.current
    if (!f) return
    if (f.base) {
      const ctx = ctx2d(canvasRef.current!)
      ctx.save()
      ctx.globalCompositeOperation = 'copy'
      ctx.drawImage(f.base, 0, 0)
      ctx.restore()
      bump()
    }
    setFloating(null)
  }
  /** Free transform: lift the selected pixels (inside the editable area) into a floating
   * layer with handles. The hole is transparent, or the cut colour when that option is on. */
  const transformSel = () => {
    if (floatingRef.current) return
    const c = canvasRef.current!
    const m = selRef.current ? editMask(true) : null
    if (!m) return toast('먼저 사각형/다각형으로 영역을 선택하세요.', 'info')
    const b = maskBBox(m)
    if (!b) return toast('선택된 픽셀이 없습니다.', 'info')
    const out = makeCanvas(b.w, b.h)
    const o = ctx2d(out)
    o.drawImage(c, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h)
    o.globalCompositeOperation = 'destination-in'
    o.drawImage(m, -b.x, -b.y)
    const base = copyOfCanvas()
    const p = prefsRef.current
    const ctx = ctx2d(c)
    ctx.save()
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(m, 0, 0)
    if (p.cutFillOn) {
      const fill = makeCanvas(c.width, c.height)
      const fctx = ctx2d(fill)
      fctx.fillStyle = p.cutFillColor
      fctx.fillRect(0, 0, c.width, c.height)
      fctx.globalCompositeOperation = 'destination-in'
      fctx.drawImage(m, 0, 0)
      ctx.globalCompositeOperation = 'lighter'
      ctx.drawImage(fill, 0, 0)
    }
    ctx.restore()
    bump()
    // a single polygon keeps its vertices as handles
    const cur = selRef.current!
    const st = cur.steps.length === 1 ? cur.steps[0] : null
    let mesh: Floating['mesh']
    if (st?.kind === 'shape') {
      const kx = c.width / cur.base.w
      const ky = c.height / cur.base.h
      const pts: Pt[] = []
      for (const [x, y] of st.pts) {
        const pt: Pt = [x * kx - b.x, y * ky - b.y]
        const last = pts[pts.length - 1]
        if (!last || Math.hypot(last[0] - pt[0], last[1] - pt[1]) > 0.5) pts.push(pt)
      }
      if (pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 0.5) pts.pop()
      if (pts.length >= 3) mesh = { src: pts, dst: null }
      const axisRect = pts.length === 4 && pts.every((p, i) => {
        const q = pts[(i + 1) % 4]
        return Math.abs(p[0] - q[0]) < 0.5 || Math.abs(p[1] - q[1]) < 0.5
      })
      setXfMode(mesh && !axisRect ? 'vertex' : 'free')
    }
    setFloating({ canvas: out, x: b.x, y: b.y, quad: rectQuad(b.w, b.h), base, mesh })
  }
  /** Change the floating quad (relative to its x,y). */
  const setQuad = (q: Pt[], from?: { q0: Pt[]; dst0: Pt[] | null }) => {
    const f = floatingRef.current
    if (!f) return
    // moved vertices ride along with the frame
    const dst0 = from ? from.dst0 : f.mesh?.dst ?? null
    const mesh = f.mesh && dst0 ? { ...f.mesh, dst: dst0.map(quadToQuad(from ? from.q0 : quadOf(f), q)) } : f.mesh
    setFloating({ ...f, quad: q, mesh })
  }
  const resetTransform = () => {
    const f = floatingRef.current
    if (f) setFloating({ ...f, quad: rectQuad(f.canvas.width, f.canvas.height), mesh: f.mesh && { ...f.mesh, dst: null } })
  }
  const setQuadFrom = (q: Pt[], from: { q0: Pt[]; dst0: Pt[] | null }) => setQuad(q, from)
  /** Handle drag for the free transform. ``p`` is the pointer in image px. */
  const dragHandle = (p: Pt, e: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    const d = xfDrag.current
    const f = floatingRef.current
    if (!d || !f) return
    const P: Pt = [p[0] - f.x, p[1] - f.y]
    const q0 = d.q0
    if (d.kind === 'vertex') {
      const dst = [...(d.dst0 ?? meshDst(f)!)]
      dst[d.i] = [d.dst0![d.i][0] + P[0] - d.p0[0], d.dst0![d.i][1] + P[1] - d.p0[1]]
      return setFloating({ ...f, mesh: { ...f.mesh!, dst } })
    }
    const from = { q0, dst0: d.dst0 && f.mesh?.dst ? d.dst0 : null }
    const setQuad = (q: Pt[]) => setQuadFrom(q, from)
    const distort = xfMode === 'distort' || e.ctrlKey || e.metaKey
    const delta: Pt = [P[0] - d.p0[0], P[1] - d.p0[1]]
    if (d.kind === 'rotate') {
      const c = centroid(q0)
      let a = Math.atan2(P[1] - c[1], P[0] - c[0]) - Math.atan2(d.p0[1] - c[1], d.p0[0] - c[0])
      if (e.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12)
      return setQuad(rotatePts(q0, c, a))
    }
    if (distort) {
      const q = q0.map((pt) => [...pt] as Pt)
      const idx = d.kind === 'corner' ? [d.i] : [d.i, (d.i + 1) % 4]
      for (const i of idx) q[i] = [q0[i][0] + delta[0], q0[i][1] + delta[1]]
      return setQuad(q)
    }
    // scale along the box's own axes (exact for rectangles / parallelograms)
    const u: Pt = [q0[1][0] - q0[0][0], q0[1][1] - q0[0][1]]
    const v: Pt = [q0[3][0] - q0[0][0], q0[3][1] - q0[0][1]]
    const det = u[0] * v[1] - u[1] * v[0]
    if (Math.abs(det) < 1e-9) return
    const toUV = (x: number, y: number): Pt => [(x * v[1] - y * v[0]) / det, (u[0] * y - u[1] * x) / det]
    const mid = (i: number, j: number): Pt => [(q0[i][0] + q0[j][0]) / 2, (q0[i][1] + q0[j][1]) / 2]
    const handle: Pt = d.kind === 'corner' ? q0[d.i] : mid(d.i, (d.i + 1) % 4)
    const anchor: Pt = e.altKey ? centroid(q0) : d.kind === 'corner' ? q0[(d.i + 2) % 4] : mid((d.i + 2) % 4, (d.i + 3) % 4)
    const h0 = toUV(handle[0] - anchor[0], handle[1] - anchor[1])
    const h1 = toUV(handle[0] + delta[0] - anchor[0], handle[1] + delta[1] - anchor[1])
    let fu = d.kind === 'edge' && d.i % 2 === 0 ? 1 : Math.abs(h0[0]) > 1e-9 ? h1[0] / h0[0] : 1
    let fv = d.kind === 'edge' && d.i % 2 === 1 ? 1 : Math.abs(h0[1]) > 1e-9 ? h1[1] / h0[1] : 1
    if (e.shiftKey) {
      if (d.kind === 'corner') fu = fv = Math.abs(fu) > Math.abs(fv) ? fu : fv
      else if (d.i % 2 === 0) fu = fv
      else fv = fu
    }
    setQuad(
      q0.map(([x, y]) => {
        const [a, b] = toUV(x - anchor[0], y - anchor[1])
        return [anchor[0] + a * fu * u[0] + b * fv * v[0], anchor[1] + a * fu * u[1] + b * fv * v[1]] as Pt
      }),
    )
  }
  // Preview of vertex-warped pixels (reduced resolution for big areas; full on apply).
  useEffect(() => {
    const el = meshCanvasRef.current
    const f = floating
    if (!el || !f?.mesh?.dst) return
    const bb = floatBox(f)
    const bw = Math.max(1, bb.x1 - bb.x0)
    const bh = Math.max(1, bb.y1 - bb.y0)
    const k = Math.min(1, Math.sqrt(250000 / (bw * bh)))
    const out = warpMesh(f.canvas, f.mesh.src, f.mesh.dst, bb.x0, bb.y0, bw, bh, k, prefs.xfSmooth)
    el.width = out.width
    el.height = out.height
    const ctx = ctx2d(el)
    ctx.clearRect(0, 0, el.width, el.height)
    ctx.drawImage(out, 0, 0)
  }, [floating, prefs.xfSmooth])

  /** CSS matrix3d that shows the floating canvas on its quad (element px = image px × fit). */
  const quadCss = (f: Floating) => {
    const [A, B, C, D, E, F, G, H] = homography(f.canvas.width, f.canvas.height, quadOf(f))
    const k = fit
    const m = [A, D, 0, G / k, B, E, 0, H / k, 0, 0, 1, 0, C * k, F * k, 0, 1]
    return m.every(Number.isFinite) ? `matrix3d(${m.join(',')})` : undefined
  }
  const flipFloating = (horizontal: boolean) => {
    const f = floatingRef.current
    if (!f) return
    const q = quadOf(f)
    setQuad(horizontal ? [q[1], q[0], q[3], q[2]] : [q[3], q[2], q[1], q[0]])
  }
  const rotateFloating = (deg: number) => {
    const f = floatingRef.current
    if (f) setQuad(rotatePts(quadOf(f), centroid(quadOf(f)), (deg * Math.PI) / 180))
  }

  // Show the floating pixels.
  useEffect(() => {
    const el = floatCanvasRef.current
    if (!el || !floating) return
    el.width = floating.canvas.width
    el.height = floating.canvas.height
    const fctx = ctx2d(el)
    fctx.clearRect(0, 0, el.width, el.height)
    fctx.drawImage(floating.canvas, 0, 0)
  }, [floating?.canvas]) // eslint-disable-line react-hooks/exhaustive-deps

  // Selection box for the px inputs: the rectangle itself, or the bounding box of any other shape.
  const selBox = useMemo(() => {
    const cur = selRef.current
    if (!cur || !size.w) return null
    const st = cur.steps.length === 1 ? cur.steps[0] : null
    if (st && st.kind === 'shape' && st.pts.length === 4) {
      const xs = [...new Set(st.pts.map((q) => q[0]))]
      const ys = [...new Set(st.pts.map((q) => q[1]))]
      if (xs.length === 2 && ys.length === 2) {
        const kx = size.w / cur.base.w
        const ky = size.h / cur.base.h
        const x0 = Math.round(Math.min(...xs) * kx)
        const y0 = Math.round(Math.min(...ys) * ky)
        return { rect: { x: x0, y: y0, w: Math.round(Math.max(...xs) * kx) - x0, h: Math.round(Math.max(...ys) * ky) - y0 }, exact: true }
      }
    }
    const b = maskBBox(cur.mask)
    return b ? { rect: b, exact: false } : null
  }, [selRev, size.w, size.h]) // eslint-disable-line react-hooks/exhaustive-deps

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
    shapeFrom?: Pt // shape tool: drag start
    replace?: { match: HTMLCanvasElement; scratch: HTMLCanvasElement; alpha: number } // eraser colour replace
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
    if (s.replace) {
      // colour replace: only the brushed pixels that matched the colour; they fade out and
      // the replacement colour fades in (so a transparent replacement just erases them)
      const k = ctx2d(s.replace.scratch)
      k.globalCompositeOperation = 'copy'
      k.drawImage(s.replace.match, 0, 0)
      k.globalCompositeOperation = 'destination-in'
      k.drawImage(layer, 0, 0)
      ctx.drawImage(s.replace.scratch, 0, 0) // destination-out at the brush opacity
      if (s.replace.alpha > 0) {
        ctx.globalCompositeOperation = 'source-over'
        ctx.globalAlpha = (p.opacity / 100) * s.replace.alpha
        ctx.drawImage(s.replace.scratch, 0, 0)
      }
    } else ctx.drawImage(layer, 0, 0)
    ctx.restore()
  }
  const schedule = () => {
    if (stroke.current && !stroke.current.raf) stroke.current.raf = requestAnimationFrame(composite)
  }

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || loading || loadError || tool === 'pan' || zoom.spaceHeld()) return
    if ((e.target as HTMLElement).closest('button, input, select, .ie-zoom-btns')) return // stage overlays
    const c = canvasRef.current!
    const [x, y] = toPixel(e)
    const p = prefsRef.current
    const f = floatingRef.current
    if (f) {
      // while a paste floats, dragging anywhere moves it
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
      floatDrag.current = { id: e.pointerId, sx: x, sy: y, ox: f.x, oy: f.y }
      return
    }
    if (tool === 'picker') {
      if (x < 0 || y < 0 || x >= c.width || y >= c.height) return
      const px = Math.min(c.width - 1, Math.max(0, Math.floor(x)))
      const py = Math.min(c.height - 1, Math.max(0, Math.floor(y)))
      const d = ctx2d(flattened()).getImageData(px, py, 1, 1).data // what is shown, all layers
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
    if (tool === 'shape') {
      // like a brush stroke: the shape is redrawn on a scratch layer while dragging
      if (p.shapeNewLayer) addLayer(false)
      const lc = canvasRef.current!
      const base = makeCanvas(lc.width, lc.height)
      ctx2d(base).drawImage(lc, 0, 0)
      stroke.current = {
        id: e.pointerId,
        base,
        layer: makeCanvas(lc.width, lc.height),
        masked: editMask() ? makeCanvas(lc.width, lc.height) : null,
        last: [x, y],
        raf: 0,
        shapeFrom: [x, y],
      }
      return
    }
    if (tool === 'eraser' && p.eraseReplace && e.altKey) {
      // Alt+click: pick the colour to replace from the image
      if (x < 0 || y < 0 || x >= c.width || y >= c.height) return
      const d = ctx2d(c).getImageData(Math.floor(x), Math.floor(y), 1, 1).data
      if (d[3] === 0) toast('투명한 픽셀입니다.', 'info')
      else setPrefs({ eraseFrom: rgbToHex(d[0], d[1], d[2]) })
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
    if (tool === 'eraser' && p.eraseReplace) {
      stroke.current.replace = {
        match: colorMatchCanvas(base, p.eraseFrom, p.eraseTol, p.eraseTo),
        scratch: makeCanvas(c.width, c.height),
        alpha: p.eraseToClear ? 0 : 1,
      }
    }
    schedule()
  }

  const onPointerMove = (e: ReactPointerEvent) => {
    const [x, y] = toPixel(e)
    setCursor([x, y])
    const fd = floatDrag.current
    if (fd && fd.id === e.pointerId && floatingRef.current) {
      setFloating({ ...floatingRef.current, x: Math.round(fd.ox + x - fd.sx), y: Math.round(fd.oy + y - fd.sy) })
      return
    }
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
    if (s.shapeFrom) {
      drawShape(lctx, p.shape, s.shapeFrom, [x, y], e.shiftKey, p.shapeWidth, p.shapeFill, p.hard, p.color)
      s.last = [x, y]
      schedule()
      return
    }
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
    if (floatDrag.current?.id === e.pointerId) {
      floatDrag.current = null
      return
    }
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
    if (s.shapeFrom) {
      const p = prefsRef.current
      const [x, y] = toPixel(e)
      const len = drawShape(ctx2d(s.layer), p.shape, s.shapeFrom, [x, y], e.shiftKey, p.shapeWidth, p.shapeFill, p.hard, p.color)
      if (len < 1) {
        // a click without a drag: nothing to draw (drop the layer made for it)
        stroke.current = null
        const ctx = ctx2d(canvasRef.current!)
        ctx.save()
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(s.base, 0, 0)
        ctx.restore()
        if (p.shapeNewLayer) {
          const list = layersRef.current.filter((l) => l.id !== activeRef.current)
          const prev = history.current[hIndex.current]?.active
          setLayers(list, list.some((l) => l.id === prev) ? prev! : list[list.length - 1].id)
        }
        return
      }
    }
    composite()
    lastPoint.current = s.last
    stroke.current = null
    commit()
  }

  // ---- whole-image operations ------------------------------------------------
  const applyCrop = () => {
    if (!crop || crop.w < 1 || crop.h < 1) return
    const r = crop
    replaceWith((c) => {
      const out = makeCanvas(r.w, r.h)
      ctx2d(out).drawImage(c, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h)
      return out
    })
  }
  const rotate = (dir: 1 | -1) =>
    replaceWith((c) => {
      const out = makeCanvas(c.height, c.width)
      const ctx = ctx2d(out)
      ctx.translate(out.width / 2, out.height / 2)
      ctx.rotate((dir * Math.PI) / 2)
      ctx.drawImage(c, -c.width / 2, -c.height / 2)
      return out
    })
  const flip = (horizontal: boolean) =>
    replaceWith((c) => {
      const out = makeCanvas(c.width, c.height)
      const ctx = ctx2d(out)
      if (horizontal) ctx.setTransform(-1, 0, 0, 1, c.width, 0)
      else ctx.setTransform(1, 0, 0, -1, 0, c.height)
      ctx.drawImage(c, 0, 0)
      return out
    })
  const applyResize = () => {
    const c = canvasRef.current!
    const w = Math.round(resizeW)
    const h = Math.round(resizeH)
    if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384) || (w === c.width && h === c.height)) return
    replaceWith((layer) => resized(layer, w, h))
  }
  const resized = (c: HTMLCanvasElement, w: number, h: number) => {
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
    return out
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

  // ---- layers ------------------------------------------------------------------------
  /** The visible layers merged (what gets saved). */
  const flattened = () => {
    const ls = layersRef.current
    const c = canvasRef.current!
    if (ls.length === 1 && ls[0].visible && ls[0].opacity === 100) return c
    const out = makeCanvas(c.width, c.height)
    const o = ctx2d(out)
    for (const l of ls) {
      if (!l.visible) continue
      o.globalAlpha = l.opacity / 100
      o.drawImage(l.canvas, 0, 0)
    }
    return out
  }
  /** Apply a floating paste / transform before the layer stack changes. */
  const settle = () => floatingRef.current && commitFloating()
  const activeIndex = () => layersRef.current.findIndex((l) => l.id === activeRef.current)
  const addLayer = (record = true) => {
    settle()
    const c = canvasRef.current!
    const n = layerSeq.current++
    const l: Layer = { id: `L${n}-${Date.now()}`, name: `레이어 ${n}`, canvas: makeCanvas(c.width, c.height), visible: true, opacity: 100 }
    const list = [...layersRef.current]
    list.splice(activeIndex() + 1, 0, l)
    setLayers(list, l.id)
    if (record) commit([l.id])
    return l
  }
  const duplicateLayer = () => {
    settle()
    const src = layersRef.current[activeIndex()]
    const l: Layer = { ...src, id: `L${layerSeq.current++}-${Date.now()}`, name: `${src.name} 복사`, canvas: makeCanvas(src.canvas.width, src.canvas.height) }
    ctx2d(l.canvas).drawImage(src.canvas, 0, 0)
    const list = [...layersRef.current]
    list.splice(activeIndex() + 1, 0, l)
    setLayers(list, l.id)
    commit([l.id])
  }
  const deleteLayer = () => {
    settle()
    const list = [...layersRef.current]
    if (list.length < 2) return
    const i = activeIndex()
    list.splice(i, 1)
    setLayers(list, list[Math.max(0, i - 1)].id)
    commit([])
  }
  const moveLayer = (d: 1 | -1) => {
    settle()
    const list = [...layersRef.current]
    const i = activeIndex()
    const j = i + d
    if (j < 0 || j >= list.length) return
    ;[list[i], list[j]] = [list[j], list[i]]
    setLayers(list, activeRef.current)
    commit([])
  }
  const mergeDown = () => {
    settle()
    const list = [...layersRef.current]
    const i = activeIndex()
    if (i < 1) return
    const top = list[i]
    const below = list[i - 1]
    const ctx = ctx2d(below.canvas)
    ctx.save()
    ctx.globalAlpha = top.visible ? top.opacity / 100 : 0
    ctx.drawImage(top.canvas, 0, 0)
    ctx.restore()
    list.splice(i, 1)
    setLayers(list, below.id)
    commit([below.id])
  }
  const flattenLayers = async () => {
    settle()
    const ls = layersRef.current
    if (ls.length < 2) return
    if (
      ls.some((l) => !l.visible) &&
      !(await confirm({ title: '레이어 합치기', message: '숨긴 레이어는 버려집니다. 합칠까요?', confirmText: '합치기' }))
    )
      return
    const out = flattened()
    const bottom = ls[0]
    const ctx = ctx2d(bottom.canvas)
    ctx.clearRect(0, 0, bottom.canvas.width, bottom.canvas.height)
    ctx.drawImage(out, 0, 0)
    setLayers([{ ...bottom, visible: true, opacity: 100 }], bottom.id)
    commit([bottom.id])
  }
  const selectLayer = (id: string) => {
    if (id === activeRef.current) return
    settle()
    setLayers(layersRef.current, id)
  }
  const setLayerProp = (id: string, patch: Partial<Pick<Layer, 'visible' | 'opacity'>>) =>
    setLayers(
      layersRef.current.map((l) => (l.id === id ? { ...l, ...patch } : l)),
      activeRef.current,
    )
  const renameLayer = (id: string, name: string) => {
    setRenamingLayer(null)
    const n = name.trim()
    const l = layersRef.current.find((x) => x.id === id)
    if (!n || !l || l.name === n) return
    setLayers(
      layersRef.current.map((x) => (x.id === id ? { ...x, name: n } : x)),
      activeRef.current,
    )
    commit([])
  }

  // ---- save / navigation ----------------------------------------------------------
  const save = async (): Promise<boolean> => {
    if (saving || loading || loadError) return false
    if (saveMode === 'new' && !saveName.trim()) {
      toast('새 파일 이름을 입력하세요.', 'error')
      return false
    }
    const applied = !!floatingRef.current
    if (applied) commitFloating() // save what is shown
    if (saveMode === 'overwrite' && !dirty && !applied) {
      toast('바뀐 내용이 없습니다.', 'info')
      return false
    }
    setSaving(true)
    try {
      const blob = await new Promise<Blob>((res, rej) =>
        flattened().toBlob((b) => (b ? res(b) : rej(new Error('PNG 변환 실패'))), 'image/png'),
      )
      const r = await api.editImage(dataset, item.path, blob, saveMode === 'new' ? saveName.trim() : '', hasFlip && updateFlip)
      savedAt.current = hIndex.current
      bump()
      toast(
        `${r.item.path} 저장됨${r.flip_updated ? ' (_flip 도 다시 만듦)' : ''}${
          ['.jpg', '.jpeg', '.bmp'].includes(item.ext) ? ' · 투명한 부분은 흰색으로 저장됩니다' : ''
        }`,
        'success',
        'left',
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
    if (saveMode === 'overwrite' && !dirty && !floatingRef.current) return setPath(target) // nothing to save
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
    if (floatingRef.current) return cancelFloating() // ...or an unapplied paste / transform
    leave(() => onClose(item.path))
  }
  /** Esc: drop the selection first, then the usual close steps. */
  const escape = () => {
    if (!poly && !floatingRef.current && selRef.current) {
      setSel(null)
      return
    }
    close()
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
    } else if (mod && k === 'c') {
      e.preventDefault()
      copySel()
    } else if (mod && k === 'x') {
      e.preventDefault()
      cutSel()
    } else if (mod && k === 'v') {
      e.preventDefault()
      paste()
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
    } else if (floatingRef.current && e.key === 'Enter') {
      e.preventDefault()
      commitFloating()
    } else if (floatingRef.current && e.key.startsWith('Arrow')) {
      e.preventDefault()
      const f = floatingRef.current
      const st = e.shiftKey ? 10 : 1
      const dx = e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0
      const dy = e.key === 'ArrowUp' ? -st : e.key === 'ArrowDown' ? st : 0
      setFloating({ ...f, x: f.x + dx, y: f.y + dy })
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
    else if (k === 't' && selRef.current && !floatingRef.current) transformSel()
    else if (k === 'm') setTool('rect')
    else if (k === 'l') setTool('lasso')
    else if (k === 'b') setTool('brush')
    else if (k === 'u') setTool('shape')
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
    } else if (e.key.startsWith('Arrow') && selRef.current) {
      // with a selection, arrows nudge it (Shift: 10px) instead of changing image
      e.preventDefault()
      const st = e.shiftKey ? 10 : 1
      moveSel(e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0, e.key === 'ArrowUp' ? -st : e.key === 'ArrowDown' ? st : 0)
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
    ['shape', '◺ 도형', 'U'],
    ['fill', '🪣 채우기', 'G'],
    ['picker', '💧 스포이드', 'I'],
    ['rect', '▭ 사각형 선택', 'M'],
    ['lasso', '⬠ 다각형 선택', 'L'],
    ['crop', '✂ 자르기', 'C'],
    ['pan', '✋ 화면 이동', 'H · Space'],
  ]

  return (
    <Modal onClose={escape} wide>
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
          {/* Pointer handlers sit on the whole stage, so a selection, crop or stroke can start
              in the dark area outside the image (clamped to the edge) and drag inward. */}
          <div
            className={`ie-stage tool-${tool}`}
            ref={(el) => {
              paneRef.current = el
              zoom.containerRef(el)
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <ZoomPane zoom={zoom}>
              <div
                className={`ie-canvas-wrap tool-${tool} ${refOn && prefs.refMode === 'under' ? 'checker' : ''}`}
                onPointerLeave={() => setCursor(null)}
              >
                {refImg}
                <div
                  className={`ie-layers ${refOn && prefs.refMode === 'under' ? '' : 'checker'}`}
                  style={{
                    opacity: refOn && prefs.refMode === 'under' ? prefs.editOpacity / 100 : undefined,
                    width: size.w * fit,
                    height: size.h * fit,
                    visibility: loading ? 'hidden' : undefined,
                  }}
                >
                  {layers.map((l, i) => (
                    <div
                      key={l.id}
                      className="ie-layer"
                      style={{ zIndex: i, opacity: l.opacity / 100, visibility: l.visible ? undefined : 'hidden' }}
                      ref={(el) => {
                        // each layer shows its own canvas element; the active one is canvasRef
                        if (!el) return
                        if (l.canvas.parentElement !== el) el.replaceChildren(l.canvas)
                        l.canvas.className = l.id === activeId ? 'ie-main' : ''
                        l.canvas.style.imageRendering = scale >= 2 ? 'pixelated' : ''
                        l.canvas.style.filter = l.id === activeId && filter ? filter : ''
                      }}
                    />
                  ))}
                </div>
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
                {floating && (
                  <canvas
                    ref={floatCanvasRef}
                    className="ie-floating"
                    style={{
                      left: pct(floating.x, size.w),
                      top: pct(floating.y, size.h),
                      width: pct(floating.canvas.width, size.w),
                      height: pct(floating.canvas.height, size.h),
                      imageRendering: scale >= 2 || !prefs.xfSmooth ? 'pixelated' : undefined,
                      transform: floating.quad ? quadCss(floating) : undefined,
                      transformOrigin: '0 0',
                      boxShadow: floating.quad ? 'none' : undefined,
                      visibility: floating.mesh?.dst ? 'hidden' : undefined,
                    }}
                  />
                )}
                {floating?.mesh?.dst && (() => {
                  const bb = floatBox(floating)
                  return (
                    <canvas
                      ref={meshCanvasRef}
                      className="ie-floating"
                      style={{
                        left: pct(floating.x + bb.x0, size.w),
                        top: pct(floating.y + bb.y0, size.h),
                        width: pct(Math.max(1, bb.x1 - bb.x0), size.w),
                        height: pct(Math.max(1, bb.y1 - bb.y0), size.h),
                        boxShadow: 'none',
                        imageRendering: scale >= 2 || !prefs.xfSmooth ? 'pixelated' : undefined,
                      }}
                    />
                  )
                })()}
                {floating?.quad && (() => {
                  const q = floating.quad.map(([x, y]) => [floating.x + x, floating.y + y] as Pt)
                  const mid = (i: number): Pt => [(q[i][0] + q[(i + 1) % 4][0]) / 2, (q[i][1] + q[(i + 1) % 4][1]) / 2]
                  // rotation knob: beyond the top edge, away from the centre
                  const c = centroid(q)
                  const t = mid(0)
                  const len = Math.hypot(t[0] - c[0], t[1] - c[1]) || 1
                  const rk: Pt = [t[0] + ((t[0] - c[0]) / len) * (28 / scale), t[1] + ((t[1] - c[1]) / len) * (28 / scale)]
                  const r = 5 / scale
                  const start = (kind: 'corner' | 'edge' | 'rotate' | 'vertex', i: number) => (e: ReactPointerEvent) => {
                    if (e.button !== 0) return
                    e.stopPropagation()
                    e.preventDefault()
                    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
                    const [px, py] = toPixel(e)
                    xfDrag.current = { id: e.pointerId, kind, i, q0: quadOf(floating), p0: [px - floating.x, py - floating.y], dst0: meshDst(floating) }
                  }
                  const handlers = (kind: 'corner' | 'edge' | 'rotate' | 'vertex', i: number) => ({
                    onPointerDown: start(kind, i),
                    onPointerMove: (e: ReactPointerEvent) => {
                      if (xfDrag.current?.id !== e.pointerId) return
                      e.stopPropagation()
                      dragHandle(toPixel(e), e)
                    },
                    onPointerUp: (e: ReactPointerEvent) => {
                      if (xfDrag.current?.id !== e.pointerId) return
                      e.stopPropagation()
                      // after moving vertices the frame becomes their bounding box again
                      const d = xfDrag.current
                      xfDrag.current = null
                      const f = floatingRef.current
                      if (d.kind === 'vertex' && f?.mesh?.dst) {
                        const bb = quadBox(f.mesh.dst)
                        setFloating({ ...f, quad: [[bb.x0, bb.y0], [bb.x1, bb.y0], [bb.x1, bb.y1], [bb.x0, bb.y1]] })
                      }
                    },
                  })
                  const md = meshDst(floating)?.map(([x, y]) => [floating.x + x, floating.y + y] as Pt)
                  if (xfMode === 'vertex' && md)
                    return (
                      <svg className="ie-xf" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                        <polygon points={md.map((p) => p.join(',')).join(' ')} vectorEffect="non-scaling-stroke" />
                        {md.map((p, i) => (
                          <circle
                            key={i}
                            cx={p[0]}
                            cy={p[1]}
                            r={r * 1.1}
                            className="ie-xf-h vertex"
                            vectorEffect="non-scaling-stroke"
                            {...handlers('vertex', i)}
                          />
                        ))}
                      </svg>
                    )
                  return (
                    <svg className="ie-xf" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                      <polygon points={q.map((p) => p.join(',')).join(' ')} vectorEffect="non-scaling-stroke" />
                      {md && <polygon points={md.map((p) => p.join(',')).join(' ')} className="ie-xf-shape" vectorEffect="non-scaling-stroke" />}
                      <line x1={t[0]} y1={t[1]} x2={rk[0]} y2={rk[1]} vectorEffect="non-scaling-stroke" />
                      <circle cx={rk[0]} cy={rk[1]} r={r * 1.2} className="ie-xf-rot" vectorEffect="non-scaling-stroke" {...handlers('rotate', 0)}>
                        <title>드래그해서 회전 (Shift: 15° 단위)</title>
                      </circle>
                      {[0, 1, 2, 3].map((i) => {
                        const m = mid(i)
                        return (
                          <rect
                            key={`e${i}`}
                            x={m[0] - r * 0.8}
                            y={m[1] - r * 0.8}
                            width={r * 1.6}
                            height={r * 1.6}
                            className="ie-xf-h"
                            vectorEffect="non-scaling-stroke"
                            {...handlers('edge', i)}
                          />
                        )
                      })}
                      {q.map((p, i) => (
                        <rect
                          key={`c${i}`}
                          x={p[0] - r}
                          y={p[1] - r}
                          width={r * 2}
                          height={r * 2}
                          className="ie-xf-h corner"
                          vectorEffect="non-scaling-stroke"
                          {...handlers('corner', i)}
                        />
                      ))}
                    </svg>
                  )
                })()}
                {areaInv && (
                  <div className="ie-area-dim" style={{ left: pct(area.l, 1), top: pct(area.t, 1), width: pct(area.r - area.l, 1), height: pct(area.b - area.t, 1) }} />
                )}
                {!areaFull && (
                  <>
                    {!areaInv && (<>
                    <div className="ie-area-dim" style={{ left: 0, top: 0, width: '100%', height: pct(area.t, 1) }} />
                    <div className="ie-area-dim" style={{ left: 0, top: pct(area.b, 1), width: '100%', bottom: 0 }} />
                    <div className="ie-area-dim" style={{ left: 0, top: pct(area.t, 1), width: pct(area.l, 1), height: pct(area.b - area.t, 1) }} />
                    <div className="ie-area-dim" style={{ left: pct(area.r, 1), top: pct(area.t, 1), right: 0, height: pct(area.b - area.t, 1) }} />
                    </>)}
                    <svg className="ie-line-svg" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                      <rect
                        className="ie-area-line"
                        x={area.l * size.w}
                        y={area.t * size.h}
                        width={(area.r - area.l) * size.w}
                        height={(area.b - area.t) * size.h}
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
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
                  // SVG so the edge stays 1 screen px at any zoom (CSS borders/outlines don't)
                  <svg className="ie-line-svg" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                    <path
                      className="ie-crop-dim"
                      fillRule="evenodd"
                      d={`M${-size.w},${-size.h}H${2 * size.w}V${2 * size.h}H${-size.w}Z M${crop.x},${crop.y}h${crop.w}v${crop.h}h${-crop.w}Z`}
                    />
                    <rect className="ie-crop-line" x={crop.x} y={crop.y} width={crop.w} height={crop.h} vectorEffect="non-scaling-stroke" />
                  </svg>
                )}
                {brushTool && cursor && !loading && (
                  // An SVG stroke stays 1 screen px at any zoom (CSS borders under 1px get rounded up
                  // to 1px and then scaled with the zoom). Pixel mode outlines the exact pixels painted.
                  <svg className="ie-brush-px" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none">
                    {prefs.hard ? (
                      <polygon points={hardOutline(hardRows(cursor[0], cursor[1], prefs.size))} vectorEffect="non-scaling-stroke" />
                    ) : (
                      <circle cx={cursor[0]} cy={cursor[1]} r={Math.max(prefs.size / 2, 1.5 / scale)} vectorEffect="non-scaling-stroke" />
                    )}
                  </svg>
                )}
              </div>
            </ZoomPane>
            <ZoomBadge zoom={zoom} hint="휠 확대 · 우클릭/Space/가운데 버튼 드래그 이동" />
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

            <div className="pe-group small">
              <div className="pe-label">레이어</div>
              <div className="ie-layer-list">
                {[...layers].reverse().map((l) => (
                  <div
                    key={l.id}
                    className={`ie-layer-row ${l.id === activeId ? 'active' : ''}`}
                    onClick={() => selectLayer(l.id)}
                    onDoubleClick={() => setRenamingLayer(l.id)}
                    title="클릭: 선택 · 더블클릭: 이름 바꾸기"
                  >
                    <button
                      className="ghost ie-eye"
                      title={l.visible ? '숨기기' : '보이기'}
                      onClick={(e) => {
                        e.stopPropagation()
                        setLayerProp(l.id, { visible: !l.visible })
                      }}
                    >
                      {l.visible ? '👁' : '◌'}
                    </button>
                    {renamingLayer === l.id ? (
                      <input
                        autoFocus
                        defaultValue={l.name}
                        onClick={(e) => e.stopPropagation()}
                        onBlur={(e) => renameLayer(l.id, e.target.value)}
                        onKeyDown={(e) => {
                          e.stopPropagation()
                          if (e.key === 'Enter') renameLayer(l.id, e.currentTarget.value)
                          else if (e.key === 'Escape') setRenamingLayer(null)
                        }}
                      />
                    ) : (
                      <span className={`ie-layer-name ${l.visible ? '' : 'muted'}`}>{l.name}</span>
                    )}
                    {l.opacity < 100 && <span className="muted">{l.opacity}%</span>}
                  </div>
                ))}
              </div>
              {(() => {
                const a = layers.find((l) => l.id === activeId)
                return (
                  a && (
                    <label className="row">
                      불투명도
                      <input type="range" min={0} max={100} value={a.opacity} onChange={(e) => setLayerProp(a.id, { opacity: +e.target.value })} />
                      {a.opacity}%
                    </label>
                  )
                )
              })()}
              <div className="row wrap">
                <button className="chip" onClick={() => addLayer()} title="선택한 레이어 위에 빈 레이어 추가">
                  ＋ 새 레이어
                </button>
                <button className="chip" onClick={duplicateLayer}>
                  ⧉ 복제
                </button>
                <button className="chip" onClick={() => moveLayer(1)} disabled={layers[layers.length - 1]?.id === activeId} title="위로">
                  ▲
                </button>
                <button className="chip" onClick={() => moveLayer(-1)} disabled={layers[0]?.id === activeId} title="아래로">
                  ▼
                </button>
                <button className="chip" onClick={mergeDown} disabled={layers[0]?.id === activeId} title="바로 아래 레이어와 합치기">
                  ⤓ 아래로 합치기
                </button>
                <button className="chip" onClick={flattenLayers} disabled={layers.length < 2}>
                  ⧈ 모두 합치기
                </button>
                <button className="chip danger" onClick={deleteLayer} disabled={layers.length < 2}>
                  🗑 삭제
                </button>
              </div>
              <span className="muted">
                그리기·지우기·채우기·선택 편집은 선택한 레이어에만 적용됩니다. 저장하면 보이는 레이어를 합쳐서 저장합니다.
              </span>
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
            {(tool === 'brush' || tool === 'shape' || tool === 'fill' || tool === 'picker' || tool === 'lasso' || tool === 'rect') && (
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

            {tool === 'shape' && (
              <div className="pe-group small">
                <div className="row wrap">
                  {(
                    [
                      ['line', '╱ 선'],
                      ['arrow', '➚ 화살표'],
                      ['rect', '▭ 사각형'],
                      ['ellipse', '◯ 원'],
                    ] as const
                  ).map(([k, label]) => (
                    <button key={k} className={`chip ${prefs.shape === k ? 'active' : ''}`} onClick={() => setPrefs({ shape: k })}>
                      {label}
                    </button>
                  ))}
                </div>
                <label className="row">
                  두께
                  <input type="range" min={1} max={50} value={Math.min(50, prefs.shapeWidth)} onChange={(e) => setPrefs({ shapeWidth: +e.target.value })} />
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={prefs.shapeWidth}
                    onChange={(e) => setPrefs({ shapeWidth: Math.max(1, Math.min(200, Math.round(+e.target.value) || 1)) })}
                  />
                  px
                </label>
                {(prefs.shape === 'rect' || prefs.shape === 'ellipse') && (
                  <label className="check">
                    <input type="checkbox" checked={prefs.shapeFill} onChange={(e) => setPrefs({ shapeFill: e.target.checked })} />
                    안을 채우기 (끄면 테두리만)
                  </label>
                )}
                <label className="row">
                  불투명도
                  <input type="range" min={1} max={100} value={prefs.opacity} onChange={(e) => setPrefs({ opacity: +e.target.value })} />
                  {prefs.opacity}%
                </label>
                <label className="check">
                  <input type="checkbox" checked={prefs.hard} onChange={(e) => setPrefs({ hard: e.target.checked })} />
                  픽셀 단위 (가장자리 부드럽게 하지 않음 · 마스크용)
                </label>
                <label className="check">
                  <input type="checkbox" checked={prefs.shapeNewLayer} onChange={(e) => setPrefs({ shapeNewLayer: e.target.checked })} />
                  도형마다 새 레이어에 그리기
                </label>
                <span className="muted">드래그해서 그립니다 · Shift: 45° 선 / 정사각형·정원 · 선택 영역·편집 가능 영역 안에만 그려짐</span>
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
                {tool === 'eraser' && (
                  <>
                    <label className="check">
                      <input type="checkbox" checked={prefs.eraseReplace} onChange={(e) => setPrefs({ eraseReplace: e.target.checked })} />
                      색 치환 (지우는 대신 특정 색을 다른 색으로 바꿈)
                    </label>
                    {prefs.eraseReplace && (
                      <>
                        <label className="row">
                          바꿀 색
                          <input type="color" value={prefs.eraseFrom} onChange={(e) => setPrefs({ eraseFrom: e.target.value })} />
                          <HexInput value={prefs.eraseFrom} onChange={(v) => setPrefs({ eraseFrom: v })} />
                        </label>
                        <label className="row">
                          새 색
                          <input
                            type="color"
                            value={prefs.eraseTo}
                            disabled={prefs.eraseToClear}
                            onChange={(e) => setPrefs({ eraseTo: e.target.value })}
                          />
                          <HexInput value={prefs.eraseTo} disabled={prefs.eraseToClear} onChange={(v) => setPrefs({ eraseTo: v })} />
                          <label className="check">
                            <input type="checkbox" checked={prefs.eraseToClear} onChange={(e) => setPrefs({ eraseToClear: e.target.checked })} />
                            투명
                          </label>
                        </label>
                        <label className="row">
                          허용 오차
                          <input type="range" min={0} max={255} value={prefs.eraseTol} onChange={(e) => setPrefs({ eraseTol: +e.target.value })} />
                          {prefs.eraseTol}
                        </label>
                        <span className="muted">
                          문지른 곳 중 바꿀 색(±허용 오차)인 픽셀만 새 색으로 바뀝니다 · Alt+클릭으로 이미지에서 바꿀 색 고르기
                        </span>
                      </>
                    )}
                  </>
                )}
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
                다른 도구를 쓰는 중에도 마우스 오른쪽 버튼으로(또는 Space 를 누른 채, 가운데 버튼으로) 드래그하면 이동합니다.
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

            {floating && (
              <div className="pe-group small ie-floatbox">
                <div className="pe-label">
                  {floating.base ? '자유 변형' : '붙여넣은 이미지'} (
                  {(() => {
                    const bb = floatBox(floating)
                    return `${Math.round(bb.x1 - bb.x0)}×${Math.round(bb.y1 - bb.y0)}`
                  })()}
                  )
                </div>
                <div className="ie-area-grid">
                  <label>
                    X <input type="number" value={floating.x} onChange={(e) => Number.isFinite(+e.target.value) && setFloating({ ...floating, x: Math.round(+e.target.value) })} />
                  </label>
                  <label>
                    Y <input type="number" value={floating.y} onChange={(e) => Number.isFinite(+e.target.value) && setFloating({ ...floating, y: Math.round(+e.target.value) })} />
                  </label>
                </div>
                <div className="row wrap">
                  <button className="chip" onClick={() => centre(true)}>⇔ 가로 가운데</button>
                  <button className="chip" onClick={() => centre(false)}>⇕ 세로 가운데</button>
                </div>
                {floating.quad && (
                  <>
                    <div className="row wrap">
                      {floating.mesh && (
                        <button
                          className={`chip ${xfMode === 'vertex' ? 'active' : ''}`}
                          onClick={() => setXfMode('vertex')}
                          title="선택한 다각형의 꼭짓점을 하나씩 잡아 늘리기 (주변만 자연스럽게 따라 늘어남)"
                        >
                          ✦ 꼭짓점 이동
                        </button>
                      )}
                      <button className={`chip ${xfMode === 'free' ? 'active' : ''}`} onClick={() => setXfMode('free')} title="모서리·변: 크기, 바깥 동그라미: 회전">
                        ⤡ 크기·회전
                      </button>
                      <button className={`chip ${xfMode === 'distort' ? 'active' : ''}`} onClick={() => setXfMode('distort')} title="꼭짓점·변을 따로 움직여 왜곡/원근 (Ctrl+드래그도 동일)">
                        ◇ 왜곡·원근
                      </button>
                    </div>
                    <div className="row wrap">
                      <button className="chip" onClick={() => flipFloating(true)}>⇋ 좌우 뒤집기</button>
                      <button className="chip" onClick={() => flipFloating(false)}>⇅ 상하 뒤집기</button>
                      <button className="chip" onClick={() => rotateFloating(-90)}>⟲ 90°</button>
                      <button className="chip" onClick={() => rotateFloating(90)}>⟳ 90°</button>
                      <button className="chip" onClick={resetTransform}>↺ 원래대로</button>
                    </div>
                    <label className="check">
                      <input type="checkbox" checked={prefs.xfSmooth} onChange={(e) => setPrefs({ xfSmooth: e.target.checked })} />
                      부드럽게 보간 (끄면 픽셀 유지 · 마스크용)
                    </label>
                  </>
                )}
                <div className="row wrap">
                  <button className="primary" onClick={commitFloating}>확정 (Enter)</button>
                  <button onClick={cancelFloating}>취소 (Esc)</button>
                </div>
                <span className="muted">
                  {floating.quad && xfMode === 'vertex'
                    ? '다각형의 꼭짓점(동그라미)을 잡아 끌면 그 꼭짓점 쪽만 늘어나거나 줄어듭니다. 안쪽 드래그·방향키로 이동. '
                    : floating.quad
                    ? '모서리: 크기 (Shift 비율 유지, Alt 가운데 기준) · 변: 한 방향 크기 · 위쪽 동그라미: 회전 (Shift 15°) · 왜곡 모드 또는 Ctrl+드래그: 꼭짓점/변을 따로 움직여 왜곡·원근. 안쪽 드래그·방향키로 이동. '
                    : '드래그 또는 방향키(Shift: 10px)로 옮긴 뒤 확정하세요. '}
                  편집 가능 영역 밖은 반영되지 않습니다. 저장하면 자동으로 확정됩니다.
                </span>
              </div>
            )}
            {!floating && (sel || tool === 'rect') && (() => {
              const r = selBox?.rect ?? rectDraft
              const setField = (k: keyof Rect, v: number) => {
                if (!Number.isFinite(v)) return
                const next = { ...r, [k]: v }
                if (sel) selectRect(next)
                else setRectDraft(next)
              }
              return (
                <div className="pe-group small">
                  <div className="pe-label">사각형 선택 (px)</div>
                  <div className="ie-area-grid">
                    <label>
                      X <input type="number" min={0} value={r.x} onChange={(e) => setField('x', +e.target.value)} />
                    </label>
                    <label>
                      Y <input type="number" min={0} value={r.y} onChange={(e) => setField('y', +e.target.value)} />
                    </label>
                    <label>
                      너비 <input type="number" min={1} value={r.w} onChange={(e) => setField('w', +e.target.value)} />
                    </label>
                    <label>
                      높이 <input type="number" min={1} value={r.h} onChange={(e) => setField('h', +e.target.value)} />
                    </label>
                  </div>
                  {!sel && (
                    <div className="row">
                      <button className="chip" onClick={() => selectRect(rectDraft)}>
                        이 값으로 선택
                      </button>
                    </div>
                  )}
                  {sel && selBox && !selBox.exact && <span className="muted">사각형이 아닌 선택은 둘러싼 범위를 보여주며, 값을 바꾸면 사각형 선택으로 바뀝니다.</span>}
                </div>
              )
            })()}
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
                <div className="row wrap">
                  <button className="chip" onClick={() => centre(true)} title="선택 영역을 편집 가능 영역(없으면 캔버스)의 가로 가운데로">
                    ⇔ 가로 가운데
                  </button>
                  <button className="chip" onClick={() => centre(false)} title="선택 영역을 편집 가능 영역(없으면 캔버스)의 세로 가운데로">
                    ⇕ 세로 가운데
                  </button>
                </div>
                <div className="row wrap">
                  <button className="chip" onClick={() => copySel()} title="Ctrl+C">
                    복사
                  </button>
                  <button className="chip" onClick={cutSel} title="Ctrl+X">
                    잘라내기
                  </button>
                  <button className="chip" onClick={copyAndFloat} title="복사해서 바로 띄운 뒤 드래그로 옮기기">
                    복사해서 이동
                  </button>
                  <button className="chip" onClick={transformSel} title="선택한 부분을 띄워서 크기·회전·왜곡 (T)">
                    ⤡ 자유 변형 (T)
                  </button>
                </div>
                <label className="check">
                  <input type="checkbox" checked={prefs.cutFillOn} onChange={(e) => setPrefs({ cutFillOn: e.target.checked })} />
                  잘라내기 시 잘라낸 부분을 투명 대신 색으로 채우기
                </label>
                {prefs.cutFillOn && (
                  <div className="row wrap ie-cutfill">
                    <input
                      type="color"
                      value={prefs.cutFillColor}
                      onChange={(e) => setPrefs({ cutFillColor: e.target.value })}
                      aria-label="잘라낸 부분을 채울 색"
                    />
                    <code>{prefs.cutFillColor}</code>
                    {(['#ffffff', '#000000'] as const).map((c) => (
                      <button
                        key={c}
                        className={`swatch ${prefs.cutFillColor === c ? 'active' : ''}`}
                        style={{ background: c }}
                        title={c}
                        onClick={() => setPrefs({ cutFillColor: c })}
                      />
                    ))}
                    <button className="chip" onClick={() => setPrefs({ cutFillColor: prefs.color })} title="위의 현재 색을 사용">
                      현재 색
                    </button>
                  </div>
                )}
              </div>
            )}
            {!floating && clipboard.current && (
              <div className="row wrap small">
                <button className="chip" onClick={paste} title="Ctrl+V">
                  📋 붙여넣기 ({clipboard.current.canvas.width}×{clipboard.current.canvas.height})
                </button>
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
                        {areaInv && ' · 반전: 바깥만 편집'}
                      </span>
                      <button
                        className={`chip ${areaInverted ? 'active' : ''}`}
                        onClick={() => setAreaInverted((v) => !v)}
                        disabled={!areaEditing || (areaFull && !areaInverted)}
                        title="사각형 안 대신 바깥만 편집되게 합니다"
                      >
                        ⇄ 영역 반전
                      </button>
                      <button
                        className="chip"
                        onClick={() => {
                          setArea({ l: 0, t: 0, r: 1, b: 1 })
                          setAreaInverted(false)
                        }}
                        disabled={(areaFull && !areaInverted) || !areaEditing}
                      >
                        전체로
                      </button>
                    </div>
                    <span className="muted">
                      {areaEditing
                        ? '캔버스의 왼쪽·오른쪽·위·아래 가장자리 선을 드래그(또는 px 입력)해서 영역을 정한 뒤 "영역 조절 끝내기"를 누르세요. '
                        : '"영역 조절 켜기"를 눌러야 영역을 바꿀 수 있습니다. '}
                      영역 안(반전하면 바깥)에서만 편집이 반영되고 다음 이미지로 넘어가도 유지되며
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
                  disabled={saving || loading || !!loadError || (saveMode === 'overwrite' && !dirty && !floating)}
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
