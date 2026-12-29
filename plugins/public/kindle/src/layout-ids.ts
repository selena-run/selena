// 版式原型的名字和说明。单独一个文件:插件宿主那一侧(index.ts 的设置页)只要这些,
// 不该因此把排版代码拽进来(排版在 layouts.ts,只在渲染子进程里求值)。

export type LayoutId = 'classic' | 'calendar' | 'timeline' | 'focus'

export const LAYOUT_IDS: readonly LayoutId[] = ['classic', 'calendar', 'timeline', 'focus']

export const LAYOUT_LABEL: Record<LayoutId, string> = {
  classic: '经典',
  calendar: '日历页',
  timeline: '时间轴',
  focus: '专注'
}

export const LAYOUT_HINT: Record<LayoutId, string> = {
  classic: '从上到下:日期、天气、待办、日程、额度。信息最全。',
  calendar: '左上角一个大日期,像撕页日历;额度收成两行。横放时日期和天气单独一栏。',
  timeline: '日程画在按钟点排的竖轴上,一眼看出空档和冲突;待办在旁边一栏。',
  focus: '最上面大字写「现在 / 下一个」日程,待办用大一号的字,适合离得远看。'
}

export const isLayoutId = (v: unknown): v is LayoutId => typeof v === 'string' && (LAYOUT_IDS as readonly string[]).includes(v)
