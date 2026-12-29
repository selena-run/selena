// 标签条的拖拽排序手势 —— 从 ProjectTabs(App.tsx)抽出来的原生 HTML5 Drag & Drop 实现,
// 供项目标签 / 会话标签 / 预览标签三处共用。没用 @dnd-kit / react-beautiful-dnd:需要的只是
// "拖到某标签的左/右半边、松手插进去"这一个手势,不值得为此引入三方库。
//
// 这里只管手势,不管"排哪份数组" —— 那件事交给调用方的 `onDrop`(通常是拿 [[moveNextTo]]
// 算出新顺序,再喂回自己的 state/patchTab)。

import { useRef, useState, type DragEvent } from 'react'

interface DropAt {
  id: string
  after: boolean
}

/**
 * `onDrop(movedId, targetId, after)`:把 `movedId` 挪到 `targetId` 的前面(`after=false`)
 * 或后面(`after=true`)。只在一次成功的拖放(松手落在合法目标上)时调用一次。
 */
export function useDragReorder(onDrop: (movedId: string, targetId: string, after: boolean) => void): {
  /** 正在被拖的那个 id(给 className 用,画半透明)。 */
  dragId: string | null
  /** 当前的落点:落在哪个标签的左边还是右边(给 className 画一条插入线)。 */
  dropAt: DropAt | null
  /** 铺在每个可拖标签上的事件 props —— `{...dragHandlers(id)}`。 */
  dragHandlers: (id: string) => {
    draggable: true
    onDragStart: (e: DragEvent<HTMLElement>) => void
    onDragOver: (e: DragEvent<HTMLElement>) => void
    onDragLeave: () => void
    onDrop: (e: DragEvent<HTMLElement>) => void
    onDragEnd: () => void
  }
  /** 拼进 className:`is-dragging` / `is-drop-before` / `is-drop-after`。 */
  dragClass: (id: string) => string
  /** 容器级兜底用(右侧面板分隔符两侧的空白够不着任何具体标签时,见 App.tsx `.tabbar` 的
   *  onDragOver):不挂在某个具体元素上,直接把落点设成 `{id, after}`。调用方自己判断
   *  "这次 dragover 有没有被更具体的子元素接住"(通常是 `e.target` 有没有落在 `.tab`/
   *  `.tabbar__pin-sep-wrap` 里面),`preventDefault` 也是调用方自己的事——这条只管落点
   *  状态。 */
  setDropTo: (id: string, after: boolean) => void
  /** 容器级兜底的落点提交,等价于 `dragHandlers(id).onDrop`,但不需要真的挂在那个 id
   *  对应的元素上。 */
  commitDropTo: (id: string) => void
} {
  // ⚠️ 真值在 ref 里,state 只是拿来画样式的镜像 —— dragstart → dragover → drop 完全可能落在
  //  同一个 JS 任务里(e2e 手工派发时必然如此,真实拖动里快速甩一下也会),而 setState 是攒着
  //  的:dragover 里读 state 会拿到还没提交的 null,于是漏了 preventDefault,浏览器判定"这里
  //  不收",drop 一次都不来(e2e/project-order-probe.mjs 的 PO2 抓出来的,ProjectTabs 那份
  //  同款注释)。
  const dragRef = useRef<string | null>(null)
  const dropRef = useRef<DropAt | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<DropAt | null>(null)

  const dragStart = (id: string): void => {
    dragRef.current = id
    dropRef.current = null
    setDragId(id)
    setDropAt(null)
  }
  const dragEnd = (): void => {
    dragRef.current = null
    dropRef.current = null
    setDragId(null)
    setDropAt(null)
  }
  const dropOn = (targetId: string): void => {
    const moved = dragRef.current
    const at = dropRef.current
    dragEnd()
    if (!moved || !at || at.id !== targetId) return
    onDrop(moved, at.id, at.after)
  }
  /** 拖到标签的左半边 ⇒ 落在它前面,右半边 ⇒ 落在它后面。按**指针在标签里的位置**判,
   *  不是按拖动方向 —— 后者在慢速微调时会来回抖。 */
  const dragOverTab = (e: DragEvent<HTMLElement>, id: string): void => {
    const moved = dragRef.current
    if (!moved || moved === id) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const r = e.currentTarget.getBoundingClientRect()
    const after = e.clientX > r.left + r.width / 2
    dropRef.current = { id, after }
    setDropAt((cur) => (cur && cur.id === id && cur.after === after ? cur : { id, after }))
  }

  const dragHandlers = (id: string) => ({
    draggable: true as const,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      dragStart(id)
      e.dataTransfer.effectAllowed = 'move'
      // 必须写点东西进去:Firefox/部分 Chromium 版本下没有 data 的拖动会被直接取消。
      e.dataTransfer.setData('text/plain', id)
    },
    onDragOver: (e: DragEvent<HTMLElement>) => dragOverTab(e, id),
    onDragLeave: () => {
      // 只清自己那一条:换标签时的事件序是 dragenter(新) → dragleave(旧) → dragover(新),
      // 无条件清会把新目标刚落好的那个也抹掉。
      if (dropRef.current?.id === id) dropRef.current = null
      setDropAt((c) => (c?.id === id ? null : c))
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault()
      dropOn(id)
    },
    onDragEnd: dragEnd
  })

  const dragClass = (id: string): string =>
    (dragId === id ? ' is-dragging' : '') +
    (dropAt?.id === id ? (dropAt.after ? ' is-drop-after' : ' is-drop-before') : '')

  const setDropTo = (id: string, after: boolean): void => {
    if (!dragRef.current || dragRef.current === id) return
    dropRef.current = { id, after }
    setDropAt((cur) => (cur && cur.id === id && cur.after === after ? cur : { id, after }))
  }

  return { dragId, dropAt, dragHandlers, dragClass, setDropTo, commitDropTo: dropOn }
}
