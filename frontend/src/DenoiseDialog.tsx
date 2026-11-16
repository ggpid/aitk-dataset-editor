import { useEffect, useRef, useState } from 'react'
import { api, type DenoiseResult } from './api'
import { CancelledError, useJobs } from './jobs'
import { previewName } from './RenameDialog'
import { errorText, Modal, Spinner, useUi } from './ui'

const PREFS_KEY = 'aitk-editor.denoise'
const CLEANABLE = /\.(png|webp|tiff?|bmp)$/i

interface Prefs {
  threshold: number
  min_area: number
  line_px: number
}
const DEFAULTS: Prefs = { threshold: 16, min_area: 64, line_px: 2 }

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') }
  } catch {
    return DEFAULTS
  }
}

function NumberSlider({
  label,
  help,
  value,
  min,
  max,
  sliderMax,
  onChange,
}: {
  label: string
  help: string
  value: number
  min: number
  max: number
  sliderMax: number
  onChange: (v: number) => void
}) {
  return (
    <label className="mask-param">
      <span>
        {label} <span className="muted small">{help}</span>
      </span>
      <div className="row">
        <input type="range" min={min} max={sliderMax} value={Math.min(value, sliderMax)} onChange={(e) => onChange(+e.target.value)} />
        <input
          type="number"
          min={min}
          max={max}
          value={value}
          onChange={(e) => onChange(Math.max(min, Math.min(max, Math.round(+e.target.value) || 0)))}
        />
      </div>
    </label>
  )
}

/** Remove small specks and thin lines from the opaque parts of transparent images. */
export default function DenoiseDialog({
  name,
  hasFlips,
  onClose,
  onDone,
}: {
  name: string
  hasFlips: boolean
  onClose: () => void
  onDone: (target: string, inPlace: boolean) => void
}) {
  const { toast, confirm } = useUi()
  const { runJob } = useJobs()
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const [paths, setPaths] = useState<string[] | null>(null)
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<{ url: string; removed: number; regions: number; hasAlpha: boolean } | null>(null)
  const [previewErr, setPreviewErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [mode, setMode] = useState<'new' | 'inplace'>('new')
  const [newName, setNewName] = useState(`${name}_clean`)
  const [includeFlips, setIncludeFlips] = useState(true)
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState<DenoiseResult | null>(null)
  const urlRef = useRef<string | null>(null)
  const set = (p: Partial<Prefs>) => setPrefs((v) => ({ ...v, ...p }))

  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
    } catch {
      /* ignore */
    }
  }, [prefs])

  useEffect(() => {
    api
      .listItems(name)
      .then((items) => {
        const p = items.filter((i) => CLEANABLE.test(i.path)).map((i) => i.path)
        const originals = p.filter((x) => !/_flip\.[^.]+$/.test(x))
        setPaths(originals.length ? [...originals, ...p.filter((x) => !originals.includes(x))] : p)
        setPath((originals[0] ?? p[0]) || '')
      })
      .catch((e) => toast(errorText(e), 'error'))
  }, [name, toast])

  useEffect(() => {
    if (!path) return
    setLoading(true)
    const ctl = new AbortController()
    const t = setTimeout(async () => {
      try {
        const r = await api.denoisePreview(name, { path, ...prefs }, ctl.signal)
        if (urlRef.current) URL.revokeObjectURL(urlRef.current)
        urlRef.current = r.url
        setPreview(r)
        setPreviewErr(null)
      } catch (e) {
        if (!ctl.signal.aborted) setPreviewErr(errorText(e))
      } finally {
        if (!ctl.signal.aborted) setLoading(false)
      }
    }, 250)
    return () => {
      clearTimeout(t)
      ctl.abort()
    }
  }, [name, path, prefs])

  useEffect(() => () => void (urlRef.current && URL.revokeObjectURL(urlRef.current)), [])

  const list = paths ?? []
  const pi = list.indexOf(path)
  const finalName = previewName(newName)
  const invalidName = !finalName || finalName.startsWith('.') || !/[^_.-]/.test(finalName)
  const off = prefs.min_area <= 0 && prefs.line_px <= 0
  const canSubmit = !!paths?.length && !off && !saving && (mode === 'inplace' || !invalidName)

  const submit = async () => {
    if (!canSubmit) return
    if (
      mode === 'inplace' &&
      !(await confirm({
        title: '원본 이미지에서 노이즈 제거',
        message: `'${name}' 의 이미지 파일을 직접 고칩니다. 지운 부분은 되돌릴 수 없습니다. (새 데이터셋으로 저장하면 원본이 남습니다)`,
        confirmText: '원본 덮어쓰기',
        danger: true,
      }))
    )
      return
    setSaving(true)
    let started: Awaited<ReturnType<typeof api.denoiseDataset>>
    try {
      started = await api.denoiseDataset(name, {
        ...prefs,
        new_name: mode === 'new' ? newName : null,
        include_flips: includeFlips,
      })
    } catch (e) {
      toast(errorText(e), 'error')
      setSaving(false)
      return
    }
    try {
      const r = await runJob(() => Promise.resolve(started))
      setResult(r)
      onDone(r.name, r.in_place)
    } catch (e) {
      if (e instanceof CancelledError) toast('노이즈 제거를 취소했습니다.', 'info')
      else toast(errorText(e), 'error')
    } finally {
      setSaving(false)
    }
  }

  if (result)
    return (
      <Modal onClose={onClose}>
        <div className="dialog mask-dialog">
          <h3>노이즈 제거 완료</h3>
          <ul className="plain">
            <li>
              이미지 {result.processed}개 중 <b>{result.changed.length}</b>개에서 노이즈를 지웠습니다
              {result.in_place ? ' (원본 덮어씀)' : <> → <code>{result.name}</code></>}
            </li>
            {result.changed.length > 0 && (
              <li className="muted">
                지운 픽셀 {result.changed.reduce((n, c) => n + c.removed, 0).toLocaleString()}개 · 영역{' '}
                {result.changed.reduce((n, c) => n + c.regions, 0).toLocaleString()}개
              </li>
            )}
          </ul>
          {result.changed.length > 0 && (
            <details>
              <summary>바뀐 이미지 보기</summary>
              <pre className="key-list">
                {result.changed.map((c) => `${c.path}  (${c.removed}px, ${c.regions}곳)`).join('\n')}
              </pre>
            </details>
          )}
          <div className="row end">
            <button className="primary" onClick={onClose}>
              닫기
            </button>
          </div>
        </div>
      </Modal>
    )

  return (
    <Modal onClose={() => !saving && onClose()}>
      <form
        className="dialog mask-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <h3>노이즈 제거</h3>
        <div className="small">
          투명 배경 이미지의 불투명한 부분에서 <b>작은 조각</b>과 <b>얇은 선</b>을 지워 투명하게 만듭니다. (PNG·WebP·TIFF 등
          투명도가 있는 이미지만, {paths ? `대상 ${list.length}개` : <Spinner />})
        </div>
        <div className="mask-body">
          <div className="mask-params">
            <NumberSlider
              label="최소 면적(px)"
              help="이보다 작은 따로 떨어진 영역 제거 (0=끔)"
              value={prefs.min_area}
              min={0}
              max={10000000}
              sliderMax={2000}
              onChange={(v) => set({ min_area: v })}
            />
            <NumberSlider
              label="얇은 선 두께(px)"
              help="이 두께 이하의 선·가는 돌출부 제거 (0=끔)"
              value={prefs.line_px}
              min={0}
              max={64}
              sliderMax={16}
              onChange={(v) => set({ line_px: v })}
            />
            <NumberSlider
              label="알파 임계값"
              help="이 값보다 큰 알파를 불투명으로 간주"
              value={prefs.threshold}
              min={0}
              max={254}
              sliderMax={254}
              onChange={(v) => set({ threshold: v })}
            />
            <span className="muted small">
              얇은 선 제거는 건물의 아주 뾰족한 모서리도 조금 깎을 수 있으니 미리보기로 확인하세요.
            </span>
            <button type="button" className="ghost small" onClick={() => setPrefs(DEFAULTS)}>
              기본값으로
            </button>
          </div>
          <div className="mask-preview">
            <div className="row">
              <button type="button" onClick={() => setPath(list[pi - 1])} disabled={pi <= 0}>
                ‹
              </button>
              <select value={path} onChange={(e) => setPath(e.target.value)} disabled={!list.length}>
                {list.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <button type="button" onClick={() => setPath(list[pi + 1])} disabled={pi < 0 || pi >= list.length - 1}>
                ›
              </button>
              {loading && <Spinner />}
            </div>
            <div className="mask-preview-img">
              {previewErr ? (
                <span className="error-text small">{previewErr}</span>
              ) : preview ? (
                <img src={preview.url} alt="미리보기" />
              ) : (
                <span className="muted small">{paths && !list.length ? '투명도를 가질 수 있는 이미지가 없습니다' : '불러오는 중…'}</span>
              )}
            </div>
            {preview && !previewErr && (
              <div className="small">
                왼쪽 원본 (<span style={{ color: '#ff4040' }}>빨강 = 지울 부분</span>) · 오른쪽 결과 · 지울 픽셀{' '}
                <b>{preview.removed.toLocaleString()}</b> · 영역 <b>{preview.regions}</b>곳
                {!preview.hasAlpha && <span className="badge warn">투명 영역 없음 → 바뀌지 않음</span>}
              </div>
            )}
          </div>
        </div>
        <div className="form-field">
          <span className="muted small">저장 방식</span>
          <div className="segmented">
            <button type="button" className={mode === 'new' ? 'active' : ''} onClick={() => setMode('new')}>
              새 데이터셋으로
            </button>
            <button type="button" className={mode === 'inplace' ? 'active' : ''} onClick={() => setMode('inplace')}>
              원본 덮어쓰기
            </button>
          </div>
        </div>
        {mode === 'new' ? (
          <>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} aria-label="새 데이터셋 이름" />
            <div className="small muted">
              폴더: <code>{invalidName ? '-' : finalName}</code> · 투명도 없는 이미지·캡션 등 나머지 파일은 그대로 복사됩니다.
            </div>
          </>
        ) : (
          <div className="small error-text">원본 이미지 파일을 직접 고칩니다 (되돌릴 수 없음).</div>
        )}
        {hasFlips && (
          <label className="check small">
            <input type="checkbox" checked={includeFlips} onChange={(e) => setIncludeFlips(e.target.checked)} />
            <code>_flip</code> 이미지도 처리
          </label>
        )}
        <div className="row end">
          <button type="button" onClick={onClose} disabled={saving}>
            닫기
          </button>
          <button type="submit" className={mode === 'inplace' ? 'danger' : 'primary'} disabled={!canSubmit}>
            {saving ? '처리 중…' : mode === 'inplace' ? '원본에서 노이즈 제거' : '노이즈 제거'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
