// 右侧面板标签**按种类分支**的地方。
//
// `RightTab` 是个联合类型,而"按 kind 分支"的代码散在标签条、内容区和五六条关闭路径上。
// 写成 `kind === 'site' ? … : 其余` 的话,加一个新种类时编译照过、画面上却是一颗地球图标
// 加一块空预览,或者关掉之后留一份没人收的资源。这里的函数都以 `never` 兜底:少写一支就
// 编译不过。
import type { ReactElement } from 'react'
import type { RightTab } from './chat-types'
import { isPanelGlyph, type PanelGlyph } from '../../shared/glyph-slots'
import {
  IconBranchGlyph, IconChatGlyph, IconClockGlyph, IconDocGlyph, IconFileGlyph, IconGlobeGlyph, IconImageGlyph,
  IconLayersGlyph, IconListGlyph, IconRocketGlyph, IconSearchGlyph
} from './glyphs'

const PANEL_ICON: Record<PanelGlyph, () => ReactElement> = {
  rocket: () => <IconRocketGlyph />,
  branch: () => <IconBranchGlyph />,
  chat: () => <IconChatGlyph />,
  clock: () => <IconClockGlyph />,
  image: () => <IconImageGlyph />,
  layers: () => <IconLayersGlyph />,
  list: () => <IconListGlyph />,
  search: () => <IconSearchGlyph />
}

/** 走到这儿说明 `RightTab` 多了一个种类而这一处没跟上 —— 正常情况下编译就拦住了。 */
export function unknownRightTab(rt: never): never {
  throw new Error(`没有处理的右侧标签种类:${JSON.stringify(rt)}`)
}

/** 标签条上标题前面那颗图标。 */
export function tabGlyph(rt: RightTab): ReactElement {
  switch (rt.kind) {
    case 'doc':
      return <IconDocGlyph />
    case 'file':
      return <IconFileGlyph />
    case 'site':
      return <IconGlobeGlyph />
    case 'plugin':
      if (isPanelGlyph(rt.glyph)) return PANEL_ICON[rt.glyph]()
      return (
        <span className="right-tab__glyph" aria-hidden>
          {rt.glyph}
        </span>
      )
    default:
      return unknownRightTab(rt)
  }
}

/**
 * 一枚标签要从界面上消失了,把它在主进程那边占着的东西收掉。**凡是丢掉 `RightTab` 的地方都要
 * 调它**:关标签(会话区 / 常驻区)、关对话、关项目、项目移出列表。
 *
 * 只收资源,不动 `rightTabs` / `pinnedTabs` 那几份状态 —— 各条路径对状态的处理本来就不一样。
 */
export function disposeRightTab(rt: RightTab): void {
  switch (rt.kind) {
    case 'site':
      // 原生 WebContentsView 归主进程,活得比标签久。
      window.api.preview.close(rt.id)
      return
    case 'doc': // 正文在 `tab.plan` 上
    case 'file': // 缓冲区跟着 FilePreviewPane 卸载
      return
    case 'plugin':
      // 插件收到 onClose,主进程释放那份日志。
      window.api.plugins.panelClose(rt.at)
      return
    default:
      unknownRightTab(rt)
  }
}
