import { useEffect, useState } from 'react'
import { api, type ResizeOptions } from './api'
import { CancelledError, useJobs } from './jobs'
import { previewName } from './RenameDialog'
import { errorText, Modal, Spinner, useUi } from './ui'

export default function DuplicateDialog({
  name,
  hasFlips,
  paths,
  linkedCount = 0,
  onClose,
  onDuplicated,
}: {
  name: string
  hasFlips: boolean
  /** Copy only these items into a new dataset (selection mode). */
  paths?: string[]
  /** How many linked _flip / original files of ``paths`` exist outside the selection. */
  linkedCount?: number
  onClose: () => void
  onDuplicated: (newName: string) => void
}) {
  const { toast } = useUi()
  const { runJob } = useJobs()
  const [value, setValue] = useState<string | null>(null)
  const [includeFlips, setIncludeFlips] = useState(true)
  const [fill, setFill] = useState(false)
  const [fillColor, setFillColor] = useState('#ffffff')
  const [resizeOn, setResizeOn] = useState(false)
  const [resize, setResizeState] = useState<ResizeOptions>(loadResize)
  const [saving, setSaving] = useState(false)
  const setResize = (patch: Partial<ResizeOptions>) =>
    setResizeState((r) => {
      const next = { ...r, ...patch }
      try {
        localStorage.setItem(RESIZE_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })

  useEffect(() => {
    api
      .suggestDuplicateName(name, paths ? 'selected' : 'copy')
      .then((r) => setValue(r.name))
      .catch(() => setValue(`${name}_${paths ? 'selected' : 'copy'}`))
  }, [name, paths])

  const final = previewName(value ?? '')
  const invalid = !final || final.startsWith('.') || !/[^_.-]/.test(final)
  const resizeInvalid =
    resizeOn &&
    (resize.mode === 'long_side'
      ? !(resize.long_side >= 1 && resize.long_side <= 16384)
      : resize.mode === 'scale'
        ? !(resize.scale > 0 && resize.scale <= 1000)
        : !(resize.width >= 1 && resize.width <= 16384 && resize.height >= 1 && resize.height <= 16384))
  const resizeLabel =
    resize.mode === 'long_side'
      ? `긴 변 ${resize.long_side}px`
      : resize.mode === 'scale'
        ? `${resize.scale}%`
        : `${resize.width}×${resize.height}, ${
            resize.fit === 'stretch'
              ? '늘이기'
              : resize.fit === 'crop'
                ? '비율 유지·크롭'
                : `비율 유지·배경 ${resize.pad_transparent ? '투명' : resize.pad_color}`
          }`

  const submit = async () => {
    if (value === null || invalid || resizeInvalid || saving) return
    setSaving(true)
    let started: Awaited<ReturnType<typeof api.duplicateDataset>>
    try {
      // Name problems (invalid / already exists) come back here, so the dialog stays open for them.
      started = await api.duplicateDataset(
        name,
        value,
        paths ? includeFlips && linkedCount > 0 : includeFlips,
        fill ? fillColor : null,
        resizeOn ? resize : null,
        paths ?? null,
      )
    } catch (e) {
      toast(errorText(e), 'error')
      setSaving(false)
      return
    }
    // The copy itself runs in the background; its progress is shown in the job panel.
    onClose()
    try {
      const r = await runJob(() => Promise.resolve(started))
      toast(
        `'${name}' → '${r.name}' ${paths ? '선택 항목 ' : ''}복제됨 (${r.count}개${r.linked ? `, 연결된 _flip/원본 ${r.linked}개 포함` : ''}${r.skipped_flips ? `, _flip ${r.skipped_flips}개 제외` : ''}${fill ? `, 투명 이미지 ${r.filled}개를 ${fillColor} 로 채움` : ''}${resizeOn ? `, ${r.resized}개 크기 변경(${resizeLabel})` : ''})`,
        'success',
      )
      onDuplicated(r.name)
    } catch (e) {
      if (e instanceof CancelledError) toast('복제를 취소했습니다.', 'info')
      else toast(errorText(e), 'error')
    }
  }

  return (
    <Modal onClose={() => !saving && onClose()}>
      <form
        className="dialog"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <h3>{paths ? `선택한 ${paths.length}개를 새 데이터셋으로 복제` : '데이터셋 복제'}</h3>
        {value === null ? (
          <Spinner />
        ) : (
          <>
            <label className="form-field">
              <span className="muted small">
                {paths ? (
                  <>
                    <b>{name}</b> 에서 선택한 {paths.length}개 항목을 담을 새 데이터셋 이름
                  </>
                ) : (
                  <>
                    <b>{name}</b> 의 복사본 이름
                  </>
                )}
              </span>
              <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} onFocus={(e) => e.target.select()} />
            </label>
            <div className="small">
              폴더 이름: <code>{invalid ? '-' : final}</code>
              {!invalid && final !== value.trim() && <span className="muted"> (사용할 수 없는 문자는 _ 로 바뀝니다)</span>}
            </div>
            {paths && linkedCount > 0 && (
              <label className="check">
                <input type="checkbox" checked={includeFlips} onChange={(e) => setIncludeFlips(e.target.checked)} />
                선택하지 않은 연결된 _flip·원본 {linkedCount}개도 함께 복제
              </label>
            )}
            {!paths && hasFlips && (
              <label className="check">
                <input type="checkbox" checked={!includeFlips} onChange={(e) => setIncludeFlips(!e.target.checked)} />
                _flip 파일은 복제하지 않기
              </label>
            )}
            <label className="check">
              <input type="checkbox" checked={fill} onChange={(e) => setFill(e.target.checked)} />
              투명한 부분을 색으로 채워 불투명하게 복제
            </label>
            {fill && (
              <div className="row small fill-row">
                <input type="color" value={fillColor} onChange={(e) => setFillColor(e.target.value)} aria-label="채울 색" />
                <code>{fillColor}</code>
                {(
                  [
                    ['#ffffff', '흰색'],
                    ['#000000', '검은색'],
                    ['#808080', '회색'],
                  ] as const
                ).map(([c, label]) => (
                  <button
                    type="button"
                    key={c}
                    className={`chip ${fillColor === c ? 'active' : ''}`}
                    onClick={() => setFillColor(c)}
                  >
                    {label}
                  </button>
                ))}
                <span className="muted">
                  PNG·WebP·TIFF 등 투명도가 있는 이미지만 바뀌고(반투명 가장자리는 자연스럽게 섞임), 나머지는 그대로 복사됩니다.
                </span>
              </div>
            )}
            <label className="check">
              <input type="checkbox" checked={resizeOn} onChange={(e) => setResizeOn(e.target.checked)} />
              해상도를 변경해서 복제
            </label>
            {resizeOn && (
              <div className="resize-opts small">
                <div className="row">
                  {(
                    [
                      ['long_side', '긴 변 기준'],
                      ['scale', '비율(%)'],
                      ['exact', '정확한 크기'],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      type="button"
                      key={m}
                      className={`chip ${resize.mode === m ? 'active' : ''}`}
                      onClick={() => setResize({ mode: m })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="row">
                  {resize.mode === 'long_side' && (
                    <>
                      <label>
                        긴 변{' '}
                        <input
                          type="number"
                          min={1}
                          max={16384}
                          value={resize.long_side}
                          onChange={(e) => setResize({ long_side: +e.target.value })}
                        />{' '}
                        px
                      </label>
                      {[512, 768, 1024, 1536, 2048].map((n) => (
                        <button
                          type="button"
                          key={n}
                          className={`chip ${resize.long_side === n ? 'active' : ''}`}
                          onClick={() => setResize({ long_side: n })}
                        >
                          {n}
                        </button>
                      ))}
                    </>
                  )}
                  {resize.mode === 'scale' && (
                    <>
                      <label>
                        <input
                          type="number"
                          min={1}
                          max={1000}
                          step="any"
                          value={resize.scale}
                          onChange={(e) => setResize({ scale: +e.target.value })}
                        />{' '}
                        %
                      </label>
                      {[25, 50, 75, 200].map((n) => (
                        <button
                          type="button"
                          key={n}
                          className={`chip ${resize.scale === n ? 'active' : ''}`}
                          onClick={() => setResize({ scale: n })}
                        >
                          {n}%
                        </button>
                      ))}
                    </>
                  )}
                  {resize.mode === 'exact' && (
                    <label>
                      <input
                        type="number"
                        min={1}
                        max={16384}
                        value={resize.width}
                        onChange={(e) => setResize({ width: +e.target.value })}
                        aria-label="너비"
                      />{' '}
                      ×{' '}
                      <input
                        type="number"
                        min={1}
                        max={16384}
                        value={resize.height}
                        onChange={(e) => setResize({ height: +e.target.value })}
                        aria-label="높이"
                      />{' '}
                      px
                    </label>
                  )}
                </div>
                {resize.mode === 'exact' && (
                  <div className="row">
                    비율이 다르면:
                    {(
                      [
                        ['stretch', '늘이기', '비율을 무시하고 정확한 크기로 늘이거나 줄입니다'],
                        ['pad', '비율 유지 + 배경 추가', '이미지 전체가 들어가게 줄이고 남는 부분을 배경으로 채웁니다'],
                        ['crop', '비율 유지 + 크롭', '크기를 꽉 채우게 맞추고 넘치는 부분을 가운데 기준으로 잘라냅니다'],
                      ] as const
                    ).map(([f, label, title]) => (
                      <button
                        key={f}
                        type="button"
                        title={title}
                        className={`chip ${resize.fit === f ? 'active' : ''}`}
                        onClick={() => setResize({ fit: f })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                {resize.mode === 'exact' && resize.fit === 'pad' && (
                  <div className="row">
                    배경:
                    <button
                      type="button"
                      className={`chip ${resize.pad_transparent ? 'active' : ''}`}
                      onClick={() => setResize({ pad_transparent: true })}
                    >
                      투명
                    </button>
                    <button
                      type="button"
                      className={`chip ${!resize.pad_transparent ? 'active' : ''}`}
                      onClick={() => setResize({ pad_transparent: false })}
                    >
                      색
                    </button>
                    {!resize.pad_transparent && (
                      <>
                        <input
                          type="color"
                          value={resize.pad_color}
                          onChange={(e) => setResize({ pad_color: e.target.value })}
                          aria-label="배경 색"
                        />
                        {['#ffffff', '#000000'].map((c) => (
                          <button
                            key={c}
                            type="button"
                            className={`chip ${resize.pad_color === c ? 'active' : ''}`}
                            onClick={() => setResize({ pad_color: c })}
                          >
                            {c === '#ffffff' ? '흰색' : '검정'}
                          </button>
                        ))}
                        <code>{resize.pad_color}</code>
                      </>
                    )}
                    <span className="muted">{resize.pad_transparent ? 'JPG·BMP 처럼 투명을 못 담는 형식은 흰색' : ''}</span>
                  </div>
                )}
                {resize.mode !== 'exact' && (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={resize.no_upscale}
                      onChange={(e) => setResize({ no_upscale: e.target.checked })}
                    />
                    원본보다 크게 확대하지 않기
                  </label>
                )}
                <div className="row">
                  보간:
                  <button
                    type="button"
                    className={`chip ${resize.resample === 'lanczos' ? 'active' : ''}`}
                    onClick={() => setResize({ resample: 'lanczos' })}
                  >
                    부드럽게 (Lanczos)
                  </button>
                  <button
                    type="button"
                    className={`chip ${resize.resample === 'nearest' ? 'active' : ''}`}
                    onClick={() => setResize({ resample: 'nearest' })}
                  >
                    픽셀 유지 (Nearest)
                  </button>
                  <span className="muted">마스크·패턴 가이드처럼 색이 섞이면 안 되면 픽셀 유지</span>
                </div>
                <span className="muted">
                  PNG·JPG·WebP·BMP·TIFF 이미지만 바뀌고 형식·파일명은 그대로입니다. GIF·동영상·캡션은 그대로 복사됩니다.
                  {fill && ' 색 채우기를 먼저 한 뒤 크기를 바꿉니다.'}
                </span>
              </div>
            )}
            {paths ? (
              <div className="dialog-msg small">
                선택한 이미지와 그 캡션(.txt)만 하위 폴더 구조를 유지해서 새 데이터셋으로 복사합니다. 원본 데이터셋은
                그대로입니다.
              </div>
            ) : (
              <div className="dialog-msg small">
                이미지·캡션·<code>_controls</code> 폴더를 복사합니다. ai-toolkit 캐시 폴더(<code>*_cache</code>)는 학습 시 다시
                만들어지므로 복사하지 않습니다.
              </div>
            )}
          </>
        )}
        <div className="row end">
          <button type="button" onClick={onClose} disabled={saving}>
            취소
          </button>
          <button type="submit" className="primary" disabled={value === null || invalid || resizeInvalid || saving}>
            {saving ? '시작 중…' : '복제'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

const RESIZE_KEY = 'duplicate.resize'
const RESIZE_DEFAULT: ResizeOptions = {
  mode: 'long_side',
  long_side: 1024,
  scale: 50,
  width: 1024,
  height: 1024,
  no_upscale: true,
  resample: 'lanczos',
  fit: 'stretch',
  pad_transparent: true,
  pad_color: '#ffffff',
}

function loadResize(): ResizeOptions {
  try {
    const raw = localStorage.getItem(RESIZE_KEY)
    if (raw) return { ...RESIZE_DEFAULT, ...JSON.parse(raw) }
  } catch {
    /* ignore */
  }
  return RESIZE_DEFAULT
}
