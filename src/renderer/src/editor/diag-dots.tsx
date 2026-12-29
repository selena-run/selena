// 「点 + 数」—— 顶栏那一枚和底部「诊断」tab 的标签共用的同一个画法(方案 §18)。
//
// 用户 2026-10-26 定:错误 / 警告 / 提示三类,**都是一个点 + 一个数,只有颜色不同**。
// 判断力全在 `diag-status.ts` 的 `diagDots`(纯函数,有单测),这里只管画。
//
// ⚠️ 两处必须是**同一个组件**:同一件事在顶栏是红的、在底部是黄的,读的人没法知道哪个是对的。

import type { DiagDot } from './diag-status'

const KIND_LABEL: Record<DiagDot['kind'], string> = {
  error: '错误',
  warning: '警告',
  notice: '提示',
  ok: '没有问题',
  off: '已关',
  wait: '还没有结果',
  bad: '够不到'
}

/** 读屏用的那句话:「2 个错误,1 个警告」。点本身是 `aria-hidden` 的。 */
export function dotsLabel(dots: readonly DiagDot[]): string {
  return dots.map((d) => (d.n === null ? KIND_LABEL[d.kind] : `${d.n} 个${KIND_LABEL[d.kind]}`)).join(',')
}

export function DiagDots({ dots }: { dots: readonly DiagDot[] }): React.JSX.Element {
  return (
    <span className="diagdots" aria-hidden="true">
      {dots.map((d) => (
        <span key={d.kind} className={`diagdot diagdot--${d.kind}`} data-kind={d.kind}>
          <i className="diagdot__pip" />
          {d.n !== null && <span className="diagdot__n">{d.n}</span>}
        </span>
      ))}
    </span>
  )
}
