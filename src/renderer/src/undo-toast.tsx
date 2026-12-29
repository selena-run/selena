// 待办那条 8 秒撤销条。单独一个文件(2026-12-18 从 task-quickadd-fab.tsx 搬出来):
// `⌥M a a` 记完收回待办层之后,这条得由 App 画在外面(待办层 display:none 了,画在里面看不见)——
// App 直接 import 录入框那个模块的话,补全、拼音、解析器会一起被拖进主 chunk。
//
// 样式在 tasks-sched.css(`.tp-toast`;`is-app` = 画在 App 那层、fixed 定位)。App 只在待办面板
// 挂过之后才会画它,那时这份 CSS 已经随待办 chunk 加载了。

import { useEffect } from 'react'

/** 加入之后 / 看板上挪了一条之后那条 8 秒撤销条(没有 onUndo = 只是一句提示)。 */
export function UndoToast({
  text,
  onUndo,
  onDone,
  app = false
}: {
  text: string
  onUndo?: () => void
  onDone: () => void
  /** 画在 App 那层(待办层已收回时)。 */
  app?: boolean
}) {
  useEffect(() => {
    const id = setTimeout(onDone, 8000)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text])
  return (
    <div className={`tp-toast tp-glass${app ? ' is-app' : ''}`} role="status">
      {text}
      {onUndo && (
        <button
          type="button"
          // 光标留在原处:这颗钮点完就没了,撤销再叫出来的录入框要是把它记成来处,收起时就没地方可还。
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onUndo()
            onDone()
          }}
        >
          撤销
        </button>
      )}
    </div>
  )
}
