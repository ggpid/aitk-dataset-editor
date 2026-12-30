import { filesFromDrop } from '../dropfiles'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import ZipDialog from '../ZipDialog'
import { api, downloadUrl, triggerDownload, type Item, type PatternList } from '../api'
import { CaptionEditor, Media, OpenDetailButton, useArrowKeys } from '../components'
import AlphaMaskDialog from '../AlphaMaskDialog'
import DenoiseDialog from '../DenoiseDialog'
import PatternEditor from '../PatternEditor'
import ImageEditor, { isEditable } from '../ImageEditor'
import RenameItemsDialog from '../RenameItemsDialog'
import CaptionBatchDialog from '../CaptionBatchDialog'
import ColorAuditDialog from '../ColorAuditDialog'
import DuplicateDialog from '../DuplicateDialog'
import { CancelledError, useJobs } from '../jobs'
import RenameDialog from '../RenameDialog'
import { copyText, errorText, formatBytes, Modal, Spinner, useIncremental, useUi, gridLayout, thumbRes } from '../ui'
import { useZoom, ZoomBadge, ZoomPane } from '../zoom'

type Filter = 'all' | 'original' | 'flip' | 'nocaption'

const THUMB_MAX = 600 // slider maximum = one tile per row

export default function DatasetPage() {
  const name = useParams().name!
  const { toast, confirm } = useUi()
  const [items, setItems] = useState<Item[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [thumb, setThumb] = useState(200)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [viewing, setViewing] = useState<number | null>(null)
  const { runJob, runUpload, busyDatasets } = useJobs()
  const busy = busyDatasets.has(name)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const [renaming, setRenaming] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const [zipping, setZipping] = useState(false)
  const [copyingSel, setCopyingSel] = useState<string[] | null>(null)
  const [alphaMasking, setAlphaMasking] = useState(false)
  const [denoising, setDenoising] = useState(false)
  const [patterns, setPatterns] = useState<PatternList | null>(null)
  const [patternItem, setPatternItem] = useState<Item | null>(null)
  const [editItem, setEditItem] = useState<Item | null>(null)
  const [renamingItems, setRenamingItems] = useState<string[] | null>(null)
  const [captioning, setCaptioning] = useState<string[] | null>(null)
  const [auditing, setAuditing] = useState<string[] | null>(null)
  const navigate = useNavigate()

  const load = useCallback(async () => {
    try {
      setItems(await api.listItems(name))
      setError(null)
    } catch (e) {
      setError(errorText(e))
    }
  }, [name])

  const loadPatterns = useCallback(() => {
    api
      .listPatterns(name)
      .then(setPatterns)
      .catch(() => setPatterns(null))
  }, [name])

  useEffect(() => {
    load()
    loadPatterns()
    setSelected(new Set())
  }, [load, loadPatterns])

  const shown = useMemo(() => {
    if (!items) return []
    const q = search.trim().toLowerCase()
    return items.filter((it) => {
      if (filter === 'original' && it.is_flip) return false
      if (filter === 'flip' && !it.is_flip) return false
      if (filter === 'nocaption' && it.caption !== null && it.caption.trim() !== '') return false
      if (q && !it.path.toLowerCase().includes(q) && !(it.caption ?? '').toLowerCase().includes(q)) return false
      return true
    })
  }, [items, filter, search])

  const { visible, sentinel } = useIncremental(shown)

  // Deleting can remove several shown items at once (original + _flip); keep the viewer in range.
  useEffect(() => {
    if (viewing === null) return
    if (!shown.length) setViewing(null)
    else if (viewing >= shown.length) setViewing(shown.length - 1)
  }, [shown.length, viewing])

  const updateCaption = (path: string, caption: string) =>
    setItems((list) => list?.map((it) => (it.path === path ? { ...it, caption } : it)) ?? null)

  // Progress is shown in the job panel; here we only report the outcome and refresh
  // (also after a cancel or error, since part of the work may already be done).
  const run = async (fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (e) {
      if (e instanceof CancelledError) toast('작업을 취소했습니다. 이미 처리된 파일은 그대로 남습니다.', 'info')
      else toast(errorText(e), 'error')
    } finally {
      await load()
    }
  }

  const upload = (files: File[]) =>
    files.length > 0 &&
    run(async () => {
      const saved = await runUpload(name, files)
      toast(`${saved.length}개 파일 업로드됨`, 'success')
    })

  /** Originals and their _flip copies are deleted together (a.png <-> a_flip.png). */
  const linkedCount = (paths: string[]) => {
    const wanted = new Set(paths)
    const keys = new Set(items?.filter((i) => wanted.has(i.path)).map((i) => i.key))
    const linked = new Set<string>()
    for (const k of keys) {
      const other = k.endsWith('_flip') ? k.slice(0, -'_flip'.length) : `${k}_flip`
      if (other && !keys.has(other)) linked.add(other)
    }
    return items?.filter((i) => linked.has(i.key) && !wanted.has(i.path)).length ?? 0
  }

  const deletePaths = async (paths: string[]) => {
    const linked = linkedCount(paths)
    const ok = await confirm({
      title: `${paths.length}개 항목 삭제`,
      message: (
        <ul className="plain">
          {linked > 0 && (
            <li>
              연결된 원본/<code>_flip</code> 항목 <b>{linked}개</b>도 함께 삭제됩니다 (총 {paths.length + linked}개).
            </li>
          )}
          <li className="muted">이미지와 캡션(.txt) 파일이 함께 영구 삭제됩니다.</li>
        </ul>
      ),
      confirmText: '삭제',
      danger: true,
    })
    if (!ok) return false
    await run(async () => {
      const r = await runJob(() => api.deleteItems(name, paths, true))
      toast(`${r.deleted}개 삭제됨${r.flips_deleted ? ` (+ 연결된 원본/_flip ${r.flips_deleted}개)` : ''}`, 'success')
      setSelected(new Set())
    })
    return true
  }

  const addFlips = async () => {
    const originals = items?.filter((i) => !i.is_flip).length ?? 0
    const ok = await confirm({
      title: '좌우 반전(flip) 이미지 추가',
      message: (
        <>
          원본 이미지 {originals}개에 대해 <code>파일명_flip.확장자</code> 로 좌우 반전된 이미지를 만들고 캡션도 복사합니다. 이미
          _flip 이 있는 항목은 건너뜁니다.
        </>
      ),
      confirmText: 'flip 추가',
    })
    if (!ok) return
    run(async () => {
      const r = await runJob(() => api.addFlips(name))
      const extra = [
        r.skipped.length ? `${r.skipped.length}개 이미 있음` : '',
        r.unsupported.length ? `${r.unsupported.length}개 미지원(영상 등)` : '',
      ]
        .filter(Boolean)
        .join(', ')
      toast(`${r.created.length}개 flip 생성${extra ? ` (${extra})` : ''}`, 'success')
    })
  }

  const removeFlips = async () => {
    const flips = items?.filter((i) => i.is_flip).length ?? 0
    const ok = await confirm({
      title: '_flip 항목 모두 제거',
      message: `파일명이 _flip 으로 끝나는 ${flips}개 항목과 캡션을 삭제합니다.`,
      confirmText: '모두 제거',
      danger: true,
    })
    if (!ok) return
    run(async () => {
      const r = await runJob(() => api.removeFlips(name))
      toast(`${r.removed.length}개 flip 제거됨`, 'success')
    })
  }

  const toggle = (path: string, e?: MouseEvent) => {
    setSelected((prev) => {
      const next = new Set(prev)
      // Shift+click selects a range within the currently shown list.
      if (e?.shiftKey && prev.size) {
        const last = [...prev].pop()!
        const i1 = shown.findIndex((i) => i.path === last)
        const i2 = shown.findIndex((i) => i.path === path)
        if (i1 >= 0 && i2 >= 0) {
          const [s, t] = i1 < i2 ? [i1, i2] : [i2, i1]
          shown.slice(s, t + 1).forEach((i) => next.add(i.path))
          return next
        }
      }
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  if (error)
    return (
      <div className="page narrow">
        <div className="card error-card">{error}</div>
      </div>
    )
  if (!items) return <Spinner />

  const flipCount = items.filter((i) => i.is_flip).length
  const noCaption = items.filter((i) => !i.caption?.trim()).length

  return (
    <div
      className={`page ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        filesFromDrop(e.dataTransfer)
          .then(({ files, folders }) => {
            if (folders && !files.length) toast('놓은 폴더에서 이미지 파일을 찾지 못했습니다.', 'info')
            else upload(files)
          })
          .catch((err) => toast(errorText(err), 'error'))
      }}
    >
      <div className="page-head">
        <h1>
          <Link to="/" className="muted">
            데이터셋 /
          </Link>{' '}
          {name}{' '}
          <button className="ghost rename-btn" title="이름 변경" onClick={() => setRenaming(true)} disabled={busy}>
            ✎
          </button>
        </h1>
        <div className="row">
          <button
            onClick={() => setDenoising(true)}
            disabled={busy || !items.length}
            title="불투명한 부분에서 작은 조각과 얇은 선(노이즈)을 지웁니다"
          >
            🧹 노이즈 제거
          </button>
          <button
            onClick={() => setAlphaMasking(true)}
            disabled={busy || !items.length}
            title="불투명한 부분은 흰색, 투명한 부분은 검은색인 마스크 데이터셋을 만듭니다"
          >
            🎭 불투명 영역 마스크
          </button>
          <button onClick={() => setDuplicating(true)} disabled={busy}>
            ⧉ 복제
          </button>
          <button
            onClick={() => setZipping(true)}
            title="데이터셋 폴더 전체(하위 폴더·캡션 포함)를 ZIP 으로 다운로드"
          >
            ⬇ ZIP
          </button>
          <button onClick={() => fileInput.current?.click()} disabled={busy}>
            ⬆ 업로드
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept="image/*,video/*,audio/*,.txt"
            onChange={(e) => {
              upload(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          <button onClick={addFlips} disabled={busy}>
            ⇋ flip 추가
          </button>
          <button className="danger ghost" onClick={removeFlips} disabled={!flipCount || busy}>
            _flip 모두 제거
          </button>
        </div>
      </div>

      <div className="toolbar">
        <div className="segmented">
          {(
            [
              ['all', `전체 ${items.length}`],
              ['original', `원본 ${items.length - flipCount}`],
              ['flip', `flip ${flipCount}`],
              ['nocaption', `캡션 없음 ${noCaption}`],
            ] as [Filter, string][]
          ).map(([f, label]) => (
            <button key={f} className={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>
              {label}
            </button>
          ))}
        </div>
        <input placeholder="파일명/캡션 검색" value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="slider">
          크기
          <input type="range" min={120} max={THUMB_MAX} step={20} value={thumb} onChange={(e) => setThumb(+e.target.value)} />
          {thumb >= THUMB_MAX && <span className="muted small">한 줄에 1개</span>}
        </label>
        <div className="spacer" />
        {selected.size > 0 ? (
          <>
            <span>{selected.size}개 선택</span>
            <button onClick={() => setSelected(new Set())}>선택 해제</button>
            <button onClick={() => setAuditing([...selected])}>컬러 검사</button>
            <button onClick={() => setCopyingSel([...selected])} title="선택한 항목(캡션 포함)만 새 데이터셋으로 복제">
              ⧉ 새 데이터셋으로 복제
            </button>
            <button onClick={() => setCaptioning([...selected])} disabled={busy}>
              일괄 캡션
            </button>
            <button onClick={() => setRenamingItems([...selected])} disabled={busy}>
              접두사/접미사
            </button>
            <button className="danger" onClick={() => deletePaths([...selected])}>
              선택 삭제
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() => setAuditing(shown.map((i) => i.path))}
              disabled={!shown.length}
              title="입력한 컬러코드를 벗어나는 픽셀이 있는 이미지를 찾습니다 (일부만 하려면 먼저 선택)"
            >
              컬러 검사
            </button>
            <button
              onClick={() => setCaptioning(shown.map((i) => i.path))}
              disabled={!shown.length || busy}
              title="보이는 항목 전체의 캡션을 한 번에 바꿉니다 (일부만 하려면 먼저 선택)"
            >
              일괄 캡션
            </button>
            <button
              onClick={() => setRenamingItems(shown.map((i) => i.path))}
              disabled={!shown.length || busy}
              title="보이는 항목 전체의 파일명에 접두사/접미사를 붙입니다 (일부만 하려면 먼저 선택)"
            >
              접두사/접미사
            </button>
            <button onClick={() => setSelected(new Set(shown.map((i) => i.path)))} disabled={!shown.length}>
              보이는 항목 모두 선택
            </button>
          </>
        )}
      </div>

      {items.length === 0 ? (
        <div className="empty dropzone" onClick={() => fileInput.current?.click()}>
          이미지와 캡션(.txt)을 여기로 끌어다 놓거나 클릭해서 업로드하세요.
        </div>
      ) : (
        <div {...gridLayout(thumb, THUMB_MAX)}>
          {visible.map((it) => (
            <div key={it.path} className={`tile ${selected.has(it.path) ? 'selected' : ''}`}>
              <div className="tile-media" onClick={(e) => toggle(it.path, e)}>
                <Media dataset={name} item={it} size={thumbRes(thumb, THUMB_MAX)} />
                <input
                  type="checkbox"
                  className="tile-check"
                  checked={selected.has(it.path)}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(it.path, e)
                  }}
                  readOnly
                />
                {it.is_flip && <span className="tag">flip</span>}
                <OpenDetailButton onOpen={() => setViewing(shown.indexOf(it))} />
                <button
                  type="button"
                  className="open-detail tile-download"
                  title={`원본 다운로드 (${it.name})`}
                  aria-label="원본 다운로드"
                  onClick={(e) => {
                    e.stopPropagation()
                    triggerDownload(downloadUrl(name, it))
                  }}
                >
                  ⬇
                </button>
              </div>
              <div className="tile-body">
                <div className="tile-name-row">
                  <div
                    className="tile-name copyable"
                    title={`${it.path}\n클릭하면 파일 이름 복사`}
                    onClick={() =>
                      copyText(it.path).then(
                        () => toast(`'${it.path}' 복사됨`, 'success'),
                        () => toast('클립보드에 복사하지 못했습니다.', 'error'),
                      )
                    }
                  >
                    {it.path}
                  </div>
                  {isEditable(it) && (
                    <button
                      className="pattern-btn"
                      title="이미지 편집 (브러시·지우개·자르기·회전·크기·색 보정)"
                      onClick={() => setEditItem(it)}
                    >
                      ✎ 편집
                    </button>
                  )}
                  {it.kind === 'image' && (
                    <button
                      className={`pattern-btn ${patterns && it.key in patterns.items ? 'has' : ''}`}
                      title={
                        patterns && it.key in patterns.items
                          ? `${patterns.dataset} 에 패턴이 있습니다 (편집)`
                          : '패턴 가이드 그리기 / 기존 패턴 복제'
                      }
                      onClick={() => setPatternItem(it)}
                    >
                      {patterns && it.key in patterns.items ? '▦ 패턴 ✓' : '▦ 패턴'}
                    </button>
                  )}
                </div>
                <CaptionEditor dataset={name} item={it} onSaved={(c) => updateCaption(it.path, c)} />
              </div>
            </div>
          ))}
        </div>
      )}
      {sentinel}

      {viewing !== null && shown[viewing] && (
        <Lightbox
          dataset={name}
          items={shown}
          index={viewing}
          setIndex={setViewing}
          onClose={() => setViewing(null)}
          onCaption={updateCaption}
          onDelete={(it) => deletePaths([it.path])}
          onEdit={(it) => {
            setViewing(null)
            setEditItem(it)
          }}
        />
      )}
      {editItem && (
        <ImageEditor
          dataset={name}
          items={shown.filter(isEditable)}
          startIndex={Math.max(0, shown.filter(isEditable).indexOf(editItem))}
          onClose={() => setEditItem(null)}
          onSaved={load}
        />
      )}
      {auditing && (
        <ColorAuditDialog
          dataset={name}
          paths={auditing}
          scopeLabel={selected.size ? `선택한 ${auditing.length}개` : `보이는 항목 ${auditing.length}개`}
          onClose={() => setAuditing(null)}
          onSelect={(paths) => setSelected(new Set(paths))}
        />
      )}
      {captioning && (
        <CaptionBatchDialog
          dataset={name}
          paths={captioning}
          scopeLabel={selected.size ? `선택한 ${captioning.length}개` : `보이는 항목 ${captioning.length}개`}
          hasFlips={items.some((i) => i.is_flip)}
          onClose={() => setCaptioning(null)}
          onDone={load}
        />
      )}
      {renamingItems && (
        <RenameItemsDialog
          dataset={name}
          paths={renamingItems}
          scopeLabel={selected.size ? `선택한 ${renamingItems.length}개` : `보이는 항목 ${renamingItems.length}개`}
          hasFlips={items.some((i) => i.is_flip)}
          hasPatterns={!!patterns?.exists}
          onClose={() => setRenamingItems(null)}
          onDone={() => {
            setSelected(new Set())
            load()
            loadPatterns()
          }}
        />
      )}
      {patternItem && (
        <PatternEditor
          dataset={name}
          items={shown.filter((i) => i.kind === 'image')}
          startIndex={Math.max(0, shown.filter((i) => i.kind === 'image').indexOf(patternItem))}
          patterns={patterns}
          onClose={() => setPatternItem(null)}
          onSaved={loadPatterns}
        />
      )}
      {denoising && (
        <DenoiseDialog
          name={name}
          hasFlips={items.some((i) => i.is_flip)}
          onClose={() => setDenoising(false)}
          onDone={(_, inPlace) => {
            if (inPlace) load()
          }}
        />
      )}
      {alphaMasking && <AlphaMaskDialog name={name} onClose={() => setAlphaMasking(false)} onCreated={() => {}} />}
      {copyingSel && (
        <DuplicateDialog
          name={name}
          hasFlips={items.some((i) => i.is_flip)}
          paths={copyingSel}
          linkedCount={linkedOutside(items, copyingSel)}
          onClose={() => setCopyingSel(null)}
          onDuplicated={(n) => {
            setCopyingSel(null)
            setSelected(new Set())
            navigate(`/datasets/${encodeURIComponent(n)}`)
          }}
        />
      )}
      {zipping && <ZipDialog dataset={name} items={items ?? []} onClose={() => setZipping(false)} />}
      {duplicating && (
        <DuplicateDialog
          name={name}
          hasFlips={items.some((i) => i.is_flip)}
          onClose={() => setDuplicating(false)}
          onDuplicated={(n) => {
            setDuplicating(false)
            navigate(`/datasets/${encodeURIComponent(n)}`)
          }}
        />
      )}
      {renaming && (
        <RenameDialog
          name={name}
          onClose={() => setRenaming(false)}
          onRenamed={(n) => {
            setRenaming(false)
            navigate(`/datasets/${encodeURIComponent(n)}`, { replace: true })
          }}
        />
      )}
      {dragging && <div className="drop-overlay">여기에 놓으면 업로드됩니다</div>}
    </div>
  )
}

/** Linked original/_flip items of ``paths`` that are not themselves in ``paths``. */
function linkedOutside(items: Item[], paths: string[]): number {
  const chosen = new Set(paths)
  const byKey = new Map<string, Item[]>()
  for (const it of items) byKey.set(it.key, [...(byKey.get(it.key) ?? []), it])
  const out = new Set<string>()
  for (const it of items) {
    if (!chosen.has(it.path)) continue
    const other = it.is_flip ? it.key.slice(0, -'_flip'.length) : `${it.key}_flip`
    for (const o of byKey.get(other) ?? []) if (!chosen.has(o.path)) out.add(o.path)
  }
  return out.size
}

function Lightbox({
  dataset,
  items,
  index,
  setIndex,
  onClose,
  onCaption,
  onDelete,
  onEdit,
}: {
  dataset: string
  items: Item[]
  index: number
  setIndex: (i: number) => void
  onClose: () => void
  onCaption: (path: string, caption: string) => void
  onDelete: (it: Item) => void
  onEdit: (it: Item) => void
}) {
  const it = items[index]
  const prev = useCallback(() => setIndex(Math.max(0, index - 1)), [index, setIndex])
  const next = useCallback(() => setIndex(Math.min(items.length - 1, index + 1)), [index, items.length, setIndex])
  useArrowKeys(prev, next)
  const zoom = useZoom(it.path)
  return (
    <Modal onClose={onClose} wide>
      <div className="lightbox">
        <div className="lightbox-media" ref={zoom.containerRef}>
          <button className="nav prev" onClick={prev} disabled={index === 0}>
            ‹
          </button>
          <ZoomPane zoom={zoom}>
            <Media dataset={dataset} item={it} full />
          </ZoomPane>
          <ZoomBadge zoom={zoom} hint="휠로 확대" />
          <button className="nav next" onClick={next} disabled={index === items.length - 1}>
            ›
          </button>
        </div>
        <div className="lightbox-side">
          <div className="row between">
            <strong className="break">{it.path}</strong>
            <button className="ghost" onClick={onClose}>
              ✕
            </button>
          </div>
          <div className="muted small">
            {index + 1} / {items.length} · {formatBytes(it.size)}
          </div>
          <CaptionEditor dataset={dataset} item={it} rows={10} onSaved={(c) => onCaption(it.path, c)} />
          <small className="muted">
            Ctrl+Enter 또는 포커스 해제 시 저장 · ←/→ 이동 · 휠 확대/축소, 드래그 이동, 더블클릭·0 원래 크기 · Esc 닫기
          </small>
          <div className="spacer" />
          {isEditable(it) && (
            <button onClick={() => onEdit(it)} title="브러시·지우개·자르기·회전·크기·색 보정">
              ✎ 이미지 편집
            </button>
          )}
          <button onClick={() => triggerDownload(downloadUrl(dataset, it))} title="원본 파일 다운로드">
            ⬇ 다운로드
          </button>
          <button className="danger" onClick={() => onDelete(it)}>
            이 항목 삭제
          </button>
        </div>
      </div>
    </Modal>
  )
}
