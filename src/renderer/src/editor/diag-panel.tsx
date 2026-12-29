// 底部面板的「诊断」tab —— 此刻开着的每一份文件,各自有几条、在哪一行(方案 §18.3)。
//
// 判断力全在 `diag-status.ts` 的 `panelDocs`(纯函数,有单测):哪些文件、每份那行话、
// 哪些条目该列、被封顶截掉了几条。这里只管画和点。
//
// ⚠️ **只有开着的文件。** 推送模型下没打开过的文件根本没人分析(§18.1)。口径声明按用户
//    2026-10-26 的决定放在 tooltip 里(tab 的 `title`、顶栏那一枚的 `title`),不占面板。

//
// 文件按路径排,**不把当前文件顶到最前**(方案 §18.3 原写的是顶到最前,实现时改了):点一条就会
// 切到那份文件,当前文件一变整张表重排,下一条就不在鼠标底下了。

import { useState, useSyncExternalStore } from 'react'
import {
  DETAIL_CAP,
  diagDots,
  docStatusVersion,
  panelDocs,
  subscribeDocStatus,
  type PanelDoc
} from './diag-status'
import { DiagDots } from './diag-dots'
import { leavePanel } from '../focus-return'
import { menuNavKeyDown } from '../ui-shared'
import { useKeymap } from '../use-keymap'

const SEVERITY_KIND = { error: 'error', warning: 'warning', info: 'notice', hint: 'notice' } as const

export function DiagPanel({
  projectId,
  onJump
}: {
  projectId: string
  /** 点了一条:跳到那份文件的那一行。落点由 App 决定(同文件就地挪光标,见 App 那边的注释)。 */
  onJump: (path: string, line: number, column: number) => void
}): React.JSX.Element {
  useSyncExternalStore(subscribeDocStatus, docStatusVersion)
  const rows = panelDocs(projectId)
  // 折起来的那几份。**默认全展开** —— 默认折起来的话,一份文件里的 3 个错误要多点一下才看得见,
  // 而这块面板存在的全部理由就是"看得见"。
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set())
  const keymap = useKeymap('diag', {
    'quit-panel': () => leavePanel(document.activeElement?.closest('.diagpanel'))
  })

  if (!rows.length) {
    return (
      // 一条都没有也得让光标进得来:落不下来的话,⌥M e l 之后 ⌃X 0 收的是别的面板。
      <div
        className="diagpanel"
        data-layer="diag"
        data-focus-region="diag"
        tabIndex={-1}
        role="tabpanel"
        aria-label="诊断详情"
        onKeyDown={keymap.onKeyDown}
      >
        <p className="diagpanel__empty empty-state">此刻没有开着的、有语言服务在看的文件。</p>
      </div>
    )
  }

  const toggle = (path: string): void =>
    setFolded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const noItemShown = rows.every((r) => r.items.length === 0 || folded.has(r.path))
  return (
    <div
      className="diagpanel"
      data-layer="diag"
      role="tabpanel"
      aria-label="诊断详情"
      onKeyDown={(e) => {
        keymap.onKeyDown(e)
        if (e.defaultPrevented) return
        menuNavKeyDown(e, [{ sel: '.diagpanel__head, .diagpanel__item', axis: 'col' }], { trapTab: false })
      }}
    >
      {rows.map((r) => (
        <DiagFile
          key={r.path}
          row={r}
          open={!folded.has(r.path)}
          onToggle={() => toggle(r.path)}
          onJump={onJump}
          landHead={noItemShown}
        />
      ))}
    </div>
  )
}

function DiagFile({
  row,
  open,
  onToggle,
  onJump,
  landHead
}: {
  row: PanelDoc
  open: boolean
  onToggle: () => void
  onJump: (path: string, line: number, column: number) => void
  /** 一条诊断都没露着(没有,或者都折起来了)时,键盘进来(⌥M e l)就停在文件那一行上。 */
  landHead: boolean
}): React.JSX.Element {
  const hasItems = row.items.length > 0
  return (
    <section className="diagpanel__file">
      <button
        type="button"
        className="diagpanel__head"
        data-focus-region={landHead ? 'diag' : undefined}
        aria-expanded={hasItems ? open : undefined}
        title={row.line.title}
        onClick={hasItems ? onToggle : undefined}
      >
        <span className="diagpanel__caret" aria-hidden="true">
          {hasItems ? (open ? '▾' : '▸') : ''}
        </span>
        <span className="diagpanel__path">{row.path}</span>
        <DiagDots dots={diagDots(row.line)} />
        {/* 没有条目可列的那几档(关着 / 还没有结果 / 够不到 / 没有问题),那句话本身就是全部内容。 */}
        {!hasItems && <span className={`diagpanel__say diagpanel__say--${row.line.tone}`}>{row.line.text}</span>}
      </button>
      {hasItems && open && (
        <ul className="diagpanel__items">
          {row.items.map((d, i) => (
            <li key={`${d.serverId}:${d.line}:${d.column}:${i}`}>
              <button
                type="button"
                className="diagpanel__item"
                // 键盘进来(⌥M e l → focusRegion)落在头一条上,接着 ↑↓ 走、⏎ 跳过去。
                data-focus-region="diag"
                title={d.message}
                onClick={() => onJump(row.path, d.line, d.column)}
              >
                <span className={`diagdot diagdot--${SEVERITY_KIND[d.severity]}`} aria-label={d.severity}>
                  <i className="diagdot__pip" />
                </span>
                <span className="diagpanel__pos">
                  {d.line}:{d.column}
                </span>
                <span className="diagpanel__msg">{d.message}</span>
                <span className="diagpanel__src">
                  {d.source ?? d.serverId}
                  {d.code ? `(${d.code})` : ''}
                </span>
              </button>
            </li>
          ))}
          {/* 封顶截掉的**必须说出来**:默默少列几百条,读的人会以为只有这么多。 */}
          {row.hidden > 0 && <li className="diagpanel__more">还有 {row.hidden} 条没列出来(每个语言服务每份文件最多列 {DETAIL_CAP} 条)</li>}
        </ul>
      )}
    </section>
  )
}
