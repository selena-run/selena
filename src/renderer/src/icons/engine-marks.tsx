import type { Harness } from '../../../shared/api'

// 引擎标记图标：区分"本机"和"远程"两种执行节点,不再按 transport 种类(colima/ssh…)细分 ——
// 之前 colima 用官方位图、其余 transport 退占位字形 ⬡ 这套拆分,是位图时代的将就
// (只有 colima 官方给了图,ssh 没有);换成自己画的矢量后,"远程"作为一个概念用同一个
// 立方体图标就够了,不用再关心节点具体是哪种 transport。
//
// 两颗都是单色描边 svg(stroke:currentColor,不填色),同一套 stroke-width/线帽参数,
// 画在 24×24 网格里、包围盒尽量顶格(笔记本 x:1→23 y:1.5→22.6,立方体 x:2→22 y:1→22)——
// 这个顶格比例是量着这里原来用的 Apple 标志实测包围盒(81%×100%,几乎不留白)对齐的:
// 药丸 14px / 浮层 22px 这两个渲染尺寸是布局钉死的、改不了,图形在 24 格画布里占得越少,
// 分到的物理像素就越少,在非 Retina 的 1x 外接屏上直接表现成"看着比别的图标小一圈"
// (比稿时量出来的问题,不是描边宽度)。

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const
}

export function LocalMark(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...STROKE}>
      <rect x="2.5" y="1.5" width="19" height="14.5" rx="2" />
      <path d="M1 22.6h22" />
    </svg>
  )
}

export function RemoteMark(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...STROKE}>
      <path d="M2 6 L12 1 L22 6 L12 11 Z M2 6 L2 17 L12 22 L22 17 L22 6 M12 11 L12 22" />
    </svg>
  )
}

export function EngineMark({ here }: { here: Harness | null | undefined }): React.JSX.Element {
  const remote = here?.location === 'remote'
  if (remote) {
    return (
      <span className="engine-mark engine-mark--remote">
        <RemoteMark />
      </span>
    )
  }
  return (
    <span className="engine-mark engine-mark--local">
      <LocalMark />
    </span>
  )
}
