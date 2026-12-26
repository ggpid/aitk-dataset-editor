import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { BLENDS, type Blend } from './blend'
import { downloadUrl, fileUrl, triggerDownload, type Item, type Pair } from './api'
import { CaptionEditor, useArrowKeys } from './components'
import { isEditable } from './ImageEditor'
import { errorText, Modal, useUi } from './ui'
import { useZoom, ZoomBadge, ZoomPane } from './zoom'

type Mode = 'side' | 'overlay' | 'swipe' | 'diff' | 'blink' | 'a' | 'b'
type Fit = 'stretch' | 'contain'

const MODES: [Mode, string][] = [
  ['side', '나란히'],
  ['overlay', '겹치기(투명도)'],
  ['swipe', '슬라이더'],
  ['diff', '차이'],
  ['blink', '깜빡임'],
  ['a', 'A만'],
  ['b', 'B만'],
]

const MODE_KEY = 'aitk-editor.overlay'

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('이미지를 불러오지 못했습니다.'))
    img.src = src
  })
}

/**
 * Render what the viewer shows for a pair at full resolution (A's size, zoom ignored):
 * the same rules as the on-screen view (B stretched to A or fitted inside it, opacity,
 * difference, swipe split, one side only). Returns a PNG blob.
 */
async function renderView(
  aSrc: string,
  bSrc: string,
  mode: Mode,
  opts: { opacity: number; blend: Blend; fit: Fit; swipe: number; showing: 'a' | 'b' | null },
): Promise<Blob> {
  const [A, B] = await Promise.all([loadImage(aSrc), loadImage(bSrc)])
  const W = A.naturalWidth
  const H = A.naturalHeight
  const c = document.createElement('canvas')
  const ctx = c.getContext('2d')!
  if (mode === 'side') {
    // A and B next to each other, B scaled to A's height.
    const bw = Math.round((B.naturalWidth * H) / B.naturalHeight)
    c.width = W + bw
    c.height = H
    ctx.drawImage(A, 0, 0, W, H)
    ctx.drawImage(B, W, 0, bw, H)
  } else {
    c.width = W
    c.height = H
    let bx = 0
    let by = 0
    let bw = W
    let bh = H
    if (opts.fit === 'contain') {
      const s = Math.min(W / B.naturalWidth, H / B.naturalHeight)
      bw = B.naturalWidth * s
      bh = B.naturalHeight * s
      bx = (W - bw) / 2
      by = (H - bh) / 2
    }
    const drawA = () => ctx.drawImage(A, 0, 0, W, H)
    const drawB = () => ctx.drawImage(B, bx, by, bw, bh)
    const only = mode === 'a' || mode === 'b' || mode === 'blink' ? opts.showing : null
    if (only === 'a') drawA()
    else if (only === 'b') drawB()
    else if (mode === 'swipe') {
      const x = (W * opts.swipe) / 100
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, 0, x, H)
      ctx.clip()
      drawA()
      ctx.restore()
      ctx.save()
      ctx.beginPath()
      ctx.rect(x, 0, W - x, H)
      ctx.clip()
      drawB()
      ctx.restore()
    } else {
      drawA()
      if (mode === 'diff') ctx.globalCompositeOperation = 'difference'
      else {
        ctx.globalAlpha = opts.opacity / 100
        if (opts.blend !== 'normal') ctx.globalCompositeOperation = opts.blend
      }
      drawB()
    }
  }
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 로 저장하지 못했습니다.'))), 'image/png'),
  )
}

function loadPrefs(): { mode: Mode; opacity: number; blend: Blend; fit: Fit } {
  try {
    const v = JSON.parse(localStorage.getItem(MODE_KEY) ?? '{}')
    return { mode: v.mode ?? 'overlay', opacity: v.opacity ?? 50, blend: v.blend ?? 'normal', fit: v.fit ?? 'stretch' }
  } catch {
    return { mode: 'overlay', opacity: 50, blend: 'normal', fit: 'stretch' }
  }
}

export default function OverlayViewer({
  a,
  b,
  pairs,
  index,
  setIndex,
  onClose,
  onCaption,
  onDelete,
  onEdit,
}: {
  a: string
  b: string
  pairs: Pair[]
  index: number
  setIndex: (i: number) => void
  onClose: () => void
  onCaption: (side: 'a' | 'b', path: string, caption: string) => void
  onDelete: (side: 'a' | 'b' | 'both') => void
  onEdit?: (side: 'a' | 'b') => void
}) {
  const pair = pairs[index]
  const prefs = useRef(loadPrefs()).current
  const [mode, setMode] = useState<Mode>(prefs.mode)
  const [opacity, setOpacity] = useState(prefs.opacity)
  const [blend, setBlend] = useState<Blend>(prefs.blend)
  const [fit, setFit] = useState<Fit>(prefs.fit)
  const [swipe, setSwipe] = useState(50)
  const [blinkB, setBlinkB] = useState(false)
  const [rendering, setRendering] = useState(false)
  const { toast } = useUi()
  const [blinkMs, setBlinkMs] = useState(600)
  const [sizes, setSizes] = useState<{ a?: [number, number]; b?: [number, number] }>({})
  const dragging = useRef(false)
  const stage = useRef<HTMLDivElement>(null)
  // In swipe mode a plain left-drag moves the divider; pan with Space+drag or middle-drag.
  const zoom = useZoom(pair.key, mode !== 'swipe')

  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, JSON.stringify({ mode, opacity, blend, fit }))
    } catch {
      /* ignore */
    }
  }, [mode, opacity, blend, fit])

  useEffect(() => setSizes({}), [pair.key])

  useEffect(() => {
    if (mode !== 'blink') return
    const t = setInterval(() => setBlinkB((v) => !v), blinkMs)
    return () => clearInterval(t)
  }, [mode, blinkMs])

  const prev = useCallback(() => setIndex(Math.max(0, index - 1)), [index, setIndex])
  const next = useCallback(() => setIndex(Math.min(pairs.length - 1, index + 1)), [index, pairs.length, setIndex])
  useArrowKeys(prev, next)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT') return
      const n = Number(e.key)
      if (n >= 1 && n <= MODES.length) setMode(MODES[n - 1][0])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const moveSwipe = (clientX: number) => {
    const rect = stage.current?.getBoundingClientRect()
    if (!rect) return
    setSwipe(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)))
  }

  const sizeMismatch =
    sizes.a && sizes.b && (sizes.a[0] !== sizes.b[0] || sizes.a[1] !== sizes.b[1])

  const topStyle: CSSProperties = { objectFit: fit === 'stretch' ? 'fill' : 'contain' }
  if (mode === 'overlay') {
    topStyle.opacity = opacity / 100
    if (blend !== 'normal') topStyle.mixBlendMode = blend
  }
  if (mode === 'swipe') topStyle.clipPath = `inset(0 0 0 ${swipe}%)`
  if (mode === 'diff') topStyle.mixBlendMode = 'difference'
  if (mode === 'blink') topStyle.opacity = blinkB ? 1 : 0
  if (mode === 'a') topStyle.opacity = 0
  const showing = mode === 'a' ? 'a' : mode === 'b' ? 'b' : mode === 'blink' ? (blinkB ? 'b' : 'a') : null
  // Each region shows only its own image, even where that image is transparent:
  // while only B is shown (B만, 깜빡임's B phase) A is hidden, and in 슬라이더 A is clipped
  // to the left of the divider just as B is clipped to the right.
  const baseStyle: CSSProperties | undefined =
    showing === 'b'
      ? { visibility: 'hidden' }
      : mode === 'swipe'
        ? { clipPath: `inset(0 ${100 - swipe}% 0 0)` }
        : undefined

  return (
    <Modal onClose={onClose} wide>
      <div className="overlay-viewer">
        <div className="ov-toolbar">
          <div className="segmented">
            {MODES.map(([m, label], i) => (
              <button key={m} className={mode === m ? 'active' : ''} onClick={() => setMode(m)} title={`단축키 ${i + 1}`}>
                {label}
              </button>
            ))}
          </div>
          {mode === 'overlay' && (
            <label className="slider">
              B 투명도
              <input type="range" min={0} max={100} value={opacity} onChange={(e) => setOpacity(+e.target.value)} />
              <span className="num">{opacity}%</span>
            </label>
          )}
          {mode === 'overlay' && (
            <label className="slider" title="B를 A 위에 겹치는 방식 (포토샵 레이어 혼합 모드)">
              혼합
              <select value={blend} onChange={(e) => setBlend(e.target.value as Blend)}>
                {BLENDS.map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === 'swipe' && (
            <label className="slider">
              위치
              <input type="range" min={0} max={100} value={swipe} onChange={(e) => setSwipe(+e.target.value)} />
            </label>
          )}
          {mode === 'blink' && (
            <label className="slider">
              간격
              <input
                type="range"
                min={150}
                max={2000}
                step={50}
                value={blinkMs}
                onChange={(e) => setBlinkMs(+e.target.value)}
              />
              <span className="num">{blinkMs}ms</span>
            </label>
          )}
          {mode !== 'side' && (
            <label className="check">
              <input
                type="checkbox"
                checked={fit === 'stretch'}
                onChange={(e) => setFit(e.target.checked ? 'stretch' : 'contain')}
              />
              B를 A 크기에 맞춤
            </label>
          )}
          <div className="spacer" />
          {onEdit && (
            <>
              <button
                disabled={!isEditable(pair.a)}
                title="A 이미지 편집 (B를 바탕에 깔거나 겹쳐서 보면서)"
                onClick={() => onEdit('a')}
              >
                ✎ A 편집
              </button>
              <button
                disabled={!isEditable(pair.b)}
                title="B 이미지 편집 (A를 바탕에 깔거나 겹쳐서 보면서)"
                onClick={() => onEdit('b')}
              >
                ✎ B 편집
              </button>
            </>
          )}
          <button title={`A 원본 다운로드 (${pair.a.name})`} onClick={() => triggerDownload(downloadUrl(a, pair.a))}>
            ⬇ A
          </button>
          <button title={`B 원본 다운로드 (${pair.b.name})`} onClick={() => triggerDownload(downloadUrl(b, pair.b))}>
            ⬇ B
          </button>
          <button
            title="지금 보이는 모드 그대로 원본 해상도 PNG 로 저장 (확대/이동은 반영하지 않음)"
            disabled={rendering || pair.a.kind !== 'image' || pair.b.kind !== 'image'}
            onClick={async () => {
              setRendering(true)
              try {
                const blob = await renderView(fileUrl(a, pair.a), fileUrl(b, pair.b), mode, { opacity, blend, fit, swipe, showing })
                const url = URL.createObjectURL(blob)
                // Mode tag in the file name, e.g. p1_overlay50.png / p1_swipe25.png / p1_B.png
                const tag =
                  mode === 'overlay'
                    ? `overlay${opacity}${blend === 'normal' ? '' : `_${blend}`}`
                    : mode === 'swipe'
                      ? `swipe${Math.round(swipe)}`
                      : mode === 'a' || mode === 'b' || mode === 'blink'
                        ? (showing ?? 'a').toUpperCase()
                        : mode
                triggerDownload(url, `${pair.key.replace(/\//g, '_')}_${tag}.png`)
                setTimeout(() => URL.revokeObjectURL(url), 10000)
              } catch (e) {
                toast(errorText(e), 'error')
              } finally {
                setRendering(false)
              }
            }}
          >
            {rendering ? '저장 중…' : '⬇ 현재 보기'}
          </button>
          <span className="muted small">
            {index + 1} / {pairs.length}
          </span>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="ov-main" ref={zoom.containerRef}>
          <button className="nav prev" onClick={prev} disabled={index === 0}>
            ‹
          </button>
          {mode === 'side' ? (
            <div className="ov-side">
              {(['a', 'b'] as const).map((side) => (
                <figure key={side}>
                  <ZoomPane zoom={zoom}>
                    <FullMedia
                      dataset={side === 'a' ? a : b}
                      item={pair[side]}
                      onSize={(s) => setSizes((v) => ({ ...v, [side]: s }))}
                    />
                  </ZoomPane>
                  <figcaption>
                    <span className={`side-badge side-${side}`}>{side.toUpperCase()}</span>
                  </figcaption>
                </figure>
              ))}
            </div>
          ) : (
            <ZoomPane zoom={zoom}>
            <div
              ref={stage}
              className={`ov-stage ${mode === 'swipe' ? 'swiping' : ''}`}
              onMouseDown={(e) => {
                if (mode !== 'swipe' || e.button !== 0 || zoom.spaceHeld()) return
                dragging.current = true
                moveSwipe(e.clientX)
              }}
              onMouseMove={(e) => dragging.current && moveSwipe(e.clientX)}
              onMouseUp={() => (dragging.current = false)}
              onMouseLeave={() => (dragging.current = false)}
            >
              <FullMedia
                dataset={a}
                item={pair.a}
                className="ov-base"
                style={baseStyle}
                onSize={(s) => setSizes((v) => ({ ...v, a: s }))}
              />
              <FullMedia
                dataset={b}
                item={pair.b}
                className="ov-top"
                style={topStyle}
                onSize={(s) => setSizes((v) => ({ ...v, b: s }))}
              />
              {mode === 'swipe' && (
                <>
                  <div className="swipe-line" style={{ left: `${swipe}%` }} />
                  <span className="side-badge side-a floating left">A</span>
                  <span className="side-badge side-b floating right">B</span>
                </>
              )}
              {showing && <span className={`side-badge side-${showing} floating`}>{showing.toUpperCase()}</span>}
            </div>
            </ZoomPane>
          )}
          <ZoomBadge zoom={zoom} hint={mode === 'swipe' ? '휠 확대 · Space+드래그 이동' : '휠로 확대'} />
          <button className="nav next" onClick={next} disabled={index === pairs.length - 1}>
            ›
          </button>
        </div>

        <div className="ov-info">
          <div className="row">
            <strong className="break">{pair.key}</strong>
            {sizes.a && (
              <span className="muted small">
                A {sizes.a[0]}×{sizes.a[1]}
                {sizes.b && ` · B ${sizes.b[0]}×${sizes.b[1]}`}
              </span>
            )}
            {sizeMismatch && <span className="badge warn">해상도 다름</span>}
          </div>
          <div className="ov-captions">
            {(['a', 'b'] as const).map((side) => (
              <div key={side}>
                <div className="small">
                  <span className={`side-badge side-${side}`}>{side.toUpperCase()}</span>{' '}
                  <span className="muted">{side === 'a' ? a : b}/{pair[side].path}</span>
                </div>
                <CaptionEditor
                  dataset={side === 'a' ? a : b}
                  item={pair[side]}
                  rows={3}
                  onSaved={(c) => onCaption(side, pair[side].path, c)}
                />
              </div>
            ))}
          </div>
          <div className="row">
            <small className="muted">←/→ 이동 · 1~7 보기 모드 · 휠 확대/축소, 드래그 이동, 더블클릭·0 원래 크기 · Esc 닫기</small>
            <div className="spacer" />
            <span className="muted small">이 짝 삭제:</span>
            <button className="danger ghost" onClick={() => onDelete('a')}>
              A만
            </button>
            <button className="danger ghost" onClick={() => onDelete('b')}>
              B만
            </button>
            <button className="danger" onClick={() => onDelete('both')}>
              둘다
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function FullMedia({
  dataset,
  item,
  className,
  style,
  onSize,
}: {
  dataset: string
  item: Item
  className?: string
  style?: CSSProperties
  onSize: (s: [number, number]) => void
}) {
  if (item.kind === 'video') {
    return (
      <video
        className={className}
        style={style}
        src={fileUrl(dataset, item)}
        autoPlay
        muted
        loop
        playsInline
        onLoadedMetadata={(e) => onSize([e.currentTarget.videoWidth, e.currentTarget.videoHeight])}
      />
    )
  }
  return (
    <img
      className={className}
      style={style}
      src={fileUrl(dataset, item)}
      draggable={false}
      alt={item.name}
      onLoad={(e) => onSize([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])}
    />
  )
}
