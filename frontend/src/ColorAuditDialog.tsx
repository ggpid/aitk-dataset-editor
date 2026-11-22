import { useEffect, useRef, useState } from 'react'
import { api, type ColorAuditResult } from './api'
import { CancelledError, useJobs } from './jobs'
import { errorText, Modal, Spinner, useUi } from './ui'

const PREFS_KEY = 'aitk-editor.color-audit'
const HEX = /#?[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g

interface Prefs {
  colors: string[]
  tolerance: number
  ignore_transparent: boolean
  alpha_threshold: number
  max_ratio: number
}

const DEFAULTS: Prefs = {
  colors: ['#ffffff', '#b9b543', '#666666', '#a34f4f', '#5768bc'],
  tolerance: 10,
  ignore_transparent: true,
  alpha_threshold: 16,
  max_ratio: 0,
}

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') }
  } catch {
    return DEFAULTS
  }
}

/** Accepts "#rrggbb", "rrggbb" or "#rgb", separated by anything. */
function parseCodes(text: string): string[] {
  return (text.match(HEX) ?? []).map((c) => {
    let h = c.replace('#', '').toLowerCase()
    if (h.length === 3) h = h.split('').map((x) => x + x).join('')
    return `#${h}`
  })
}

/** Find images that use colours outside the given palette. */
export default function ColorAuditDialog({
  dataset,
  paths,
  scopeLabel,
  onClose,
  onSelect,
}: {
  dataset: string
  paths: string[]
  scopeLabel: string
  onClose: () => void
  onSelect: (paths: string[]) => void
}) {
  const { toast } = useUi()
  const { runJob } = useJobs()
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const [input, setInput] = useState('')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ColorAuditResult | null>(null)
  const [viewing, setViewing] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [previewErr, setPreviewErr] = useState<string | null>(null)
  const urlRef = useRef<string | null>(null)
  const set = (p: Partial<Prefs>) => setPrefs((v) => ({ ...v, ...p }))

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* ignore */
    }
  }, [prefs])

  const addCodes = () => {
    const codes = parseCodes(input)
    if (!codes.length) {
      toast('#rrggbb 형식의 컬러코드를 찾지 못했습니다.', 'error')
      return
    }
    set({ colors: [...new Set([...prefs.colors, ...codes])] })
    setInput('')
  }

  const run = async () => {
    if (!prefs.colors.length || running) return
    setRunning(true)
    setResult(null)
    setViewing(null)
    try {
      const r = await runJob(() => api.colorAudit(dataset, { paths, ...prefs }))
      setResult(r)
      setViewing(r.flagged[0]?.path ?? null)
    } catch (e) {
      if (e instanceof CancelledError) toast('컬러 검사를 취소했습니다.', 'info')
      else toast(errorText(e), 'error')
    } finally {
      setRunning(false)
    }
  }

  // Highlight preview for the selected flagged image (uses the settings of the last run).
  const ranWith = useRef<Prefs>(prefs)
  if (running) ranWith.current = prefs
  useEffect(() => {
    if (!viewing) return
    const ctl = new AbortController()
    setPreviewErr(null)
    api
      .colorAuditPreview(dataset, { path: viewing, ...ranWith.current }, ctl.signal)
      .then((url) => {
        if (urlRef.current) URL.revokeObjectURL(urlRef.current)
        urlRef.current = url
        setPreview(url)
      })
      .catch((e) => !ctl.signal.aborted && setPreviewErr(errorText(e)))
    return () => ctl.abort()
  }, [dataset, viewing])
  useEffect(() => () => void (urlRef.current && URL.revokeObjectURL(urlRef.current)), [])

  return (
    <Modal onClose={() => !running && onClose()}>
      <div className="dialog mask-dialog color-audit">
        <h3>컬러 검사</h3>
        <div className="small">
          대상: <b>{scopeLabel}</b> · 아래 컬러(± 허용 오차)가 아닌 픽셀이 있는 이미지를 찾습니다.
        </div>

        <div className="form-field">
          <span className="muted small">허용 컬러 ({prefs.colors.length}개)</span>
          <div className="palette-chips">
            {prefs.colors.map((c) => (
              <span key={c} className="palette-chip">
                <span className="swatch-dot" style={{ background: c }} />
                <code>{c}</code>
                <button type="button" className="ghost" title="빼기" onClick={() => set({ colors: prefs.colors.filter((x) => x !== c) })}>
                  ✕
                </button>
              </span>
            ))}
            {!prefs.colors.length && <span className="error-text small">컬러를 하나 이상 넣으세요.</span>}
          </div>
          <div className="row">
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addCodes()
                }
              }}
              placeholder="#ffffff, #b9b543 … 여러 개를 한꺼번에 붙여넣어도 됩니다"
              className="grow"
            />
            <input
              type="color"
              aria-label="색 고르기"
              onChange={(e) => set({ colors: [...new Set([...prefs.colors, e.target.value])] })}
            />
            <button type="button" onClick={addCodes} disabled={!input.trim()}>
              추가
            </button>
            <button type="button" className="ghost" onClick={() => set({ colors: [] })} disabled={!prefs.colors.length}>
              모두 지우기
            </button>
          </div>
        </div>

        <div className="row wrap small audit-opts">
          <label className="row">
            허용 오차
            <input
              type="number"
              min={0}
              max={442}
              value={prefs.tolerance}
              onChange={(e) => set({ tolerance: Math.max(0, Math.min(442, +e.target.value || 0)) })}
            />
            <span className="muted">(RGB 거리, 0 = 정확히 일치)</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={prefs.ignore_transparent} onChange={(e) => set({ ignore_transparent: e.target.checked })} />
            투명한 픽셀은 검사 안 함 (알파 ≤
            <input
              type="number"
              min={0}
              max={254}
              value={prefs.alpha_threshold}
              disabled={!prefs.ignore_transparent}
              onChange={(e) => set({ alpha_threshold: Math.max(0, Math.min(254, Math.round(+e.target.value) || 0)) })}
            />
            )
          </label>
          <label className="row">
            허용 비율
            <input
              type="number"
              min={0}
              max={100}
              step={0.1}
              value={prefs.max_ratio}
              onChange={(e) => set({ max_ratio: Math.max(0, Math.min(100, +e.target.value || 0)) })}
            />
            % 초과면 검출
          </label>
        </div>

        <div className="row end">
          <button type="button" onClick={onClose} disabled={running}>
            닫기
          </button>
          <button type="button" className="primary" onClick={run} disabled={!prefs.colors.length || running || !paths.length}>
            {running ? '검사 중…' : `${paths.length}개 검사`}
          </button>
        </div>

        {result && (
          <div className="audit-result">
            <div className="row">
              <span>
                {result.checked}개 이미지 중{' '}
                {result.flagged.length ? (
                  <b className="error-text">{result.flagged.length}개가 허용 컬러를 벗어남</b>
                ) : (
                  <b style={{ color: 'var(--ok)' }}>모두 허용 컬러 안에 있음 ✓</b>
                )}
                {result.skipped > 0 && <span className="muted"> · 이미지 아님/읽기 실패 {result.skipped}개 제외</span>}
              </span>
              <div className="spacer" />
              {result.flagged.length > 0 && (
                <button
                  className="primary"
                  onClick={() => {
                    onSelect(result.flagged.map((f) => f.path))
                    onClose()
                  }}
                >
                  검출된 {result.flagged.length}개 선택
                </button>
              )}
            </div>
            {result.flagged.length > 0 && (
              <div className="audit-body">
                <div className="audit-list">
                  {result.flagged.map((f) => (
                    <button
                      key={f.path}
                      className={`audit-row ${viewing === f.path ? 'active' : ''}`}
                      onClick={() => setViewing(f.path)}
                    >
                      <span className="break">{f.path}</span>
                      <span className="muted small">
                        {f.out_px.toLocaleString()}px · {f.ratio}%
                      </span>
                      <span className="audit-top">
                        {f.top.map((t) => (
                          <span key={t.color} className="swatch-dot" style={{ background: t.color }} title={`${t.color} × ${t.count}`} />
                        ))}
                      </span>
                    </button>
                  ))}
                </div>
                <div className="audit-preview">
                  {previewErr ? (
                    <span className="error-text small">{previewErr}</span>
                  ) : viewing && preview ? (
                    <>
                      <img src={preview} alt="" />
                      <span className="muted small">왼쪽 원본 · 오른쪽 빨강 = 허용 컬러를 벗어난 픽셀</span>
                      <span className="small">
                        자주 나온 컬러:{' '}
                        {result.flagged
                          .find((f) => f.path === viewing)
                          ?.top.map((t) => (
                            <span key={t.color} className="palette-chip small">
                              <span className="swatch-dot" style={{ background: t.color }} />
                              <code>{t.color}</code> × {t.count.toLocaleString()}
                            </span>
                          ))}
                      </span>
                    </>
                  ) : (
                    <Spinner />
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
