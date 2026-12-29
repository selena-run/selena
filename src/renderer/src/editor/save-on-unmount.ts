import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { message } from '../echo'
import type { SaveTarget } from './save-report'

/**
 * 编辑器被卸掉的路很多:收起右侧、换布局、关掉最后一条对话、从别处打开项目文件……
 * 走到哪条都把没存的字存掉再走。存不上就在底栏说出来 —— 那时已经没有横幅可挂。
 *
 * `commitRef` = md 预览里开着的改块框怎么收(md-block-edit.tsx)。得赶在它跟着卸掉之前先收,
 * 所以在 layout effect 的清理里 —— 那时框还在,下面那次存盘也还没跑。
 */
export function useSaveOnUnmount(save: SaveTarget, commitRef: RefObject<(() => void) | null>): void {
  useLayoutEffect(() => () => commitRef.current?.(), [commitRef])
  const latest = useRef(save)
  useEffect(() => {
    latest.current = save
  })
  useEffect(
    () => () => {
      latest.current().then(
        (r) => {
          if (r?.result === 'failed') message(`没存上 ${r.path},刚才改的字没留住`)
        },
        () => message('刚收起的那个文件没存上,改的字没留住')
      )
    },
    []
  )
}
