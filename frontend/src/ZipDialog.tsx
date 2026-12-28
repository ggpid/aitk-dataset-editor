import { useState } from 'react'
import { datasetZipUrl, triggerDownload, type Item } from './api'
import { Modal, useUi } from './ui'

/** File names ending in _1 … _9 (before the extension), e.g. cat_3.png / cat_3.txt. */
export const NUMBERED_SUFFIX = /_[1-9]$/
const stem = (path: string) => (path.split('/').pop() ?? '').replace(/\.[^.]*$/, '')

/** Options for downloading the whole dataset as a zip. */
export default function ZipDialog({ dataset, items, onClose }: { dataset: string; items: Item[]; onClose: () => void }) {
  const { toast } = useUi()
  const [skipNumbered, setSkipNumbered] = useState(false)
  const numbered = items.filter((i) => NUMBERED_SUFFIX.test(stem(i.path))).length

  return (
    <Modal onClose={onClose}>
      <form
        className="dialog"
        onSubmit={(e) => {
          e.preventDefault()
          triggerDownload(datasetZipUrl(dataset, { skipNumbered }))
          toast('ZIP 을 만드는 중입니다. 데이터셋이 크면 다운로드가 시작될 때까지 조금 걸립니다.', 'info')
          onClose()
        }}
      >
        <h3>ZIP 으로 다운로드</h3>
        <ul className="plain small">
          <li>
            <b>{dataset}</b> 폴더 전체 (하위 폴더·캡션 포함, 숨김 파일 제외) → <code>{dataset}.zip</code>
          </li>
        </ul>
        <label className="check">
          <input type="checkbox" checked={skipNumbered} onChange={(e) => setSkipNumbered(e.target.checked)} />
          파일명 끝이 <code>_1</code> ~ <code>_9</code> 인 파일 제외 (예: <code>cat_2.png</code>, <code>cat_2.txt</code>)
        </label>
        <div className="muted small">
          {numbered ? `해당 항목 ${numbered}개 (캡션 파일도 같이 제외됨)` : '해당하는 항목이 없습니다.'}
        </div>
        <div className="row end">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="primary">
            ⬇ 다운로드
          </button>
        </div>
      </form>
    </Modal>
  )
}
