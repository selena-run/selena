// 设置面板拆文件(P3-3,2026-09-05)之后的公共控件:被 9 个以上的面板复用的两颗手写控件
// (分段器 `Segmented` + 下拉 picker `SettingsPicker`),抽出来避免每个面板文件各自 import
// 一遍 `useSegIndicator`/`AnchoredPopover` 再各写一份外壳。见各自的头注。
import { Fragment, useEffect, useRef, useState } from 'react'
import { AnchoredPopover, type PopoverCloseReason } from './ui-shared'
import { useSegIndicator } from './motion'

/**
 * 设置里那一族分段控件的外壳(主题 / 标签条样式 / 权限档 / 吊法 / 配置来源 …)。
 *
 * 抽出来只为一件事:那块高亮要**滑**过去,而滑需要一个 ref + 一次量(`useSegIndicator`)。
 * hook 不能在 `.map` 里调,所以九处各写一遍的话就是九个 ref 散在九个组件里 —— 收成这一个
 * 外壳,以后再加一处分段控件也不用想起这件事。
 *
 * 里面那些按钮**一个字都不用改**:选中态由它们早就写着的 `aria-checked` 表达(它们都是
 * `role="radiogroup"`),而那正是 `motion.ts` 里 `SEG_ON` 认的第一条。
 *
 * ⚠️ `value` 传当前选中的那个值 —— 它变了才会重新量。传 `undefined` 就永远不重量。
 */
export function Segmented({
  label,
  value,
  children
}: {
  label: string
  value: unknown
  children: React.ReactNode
}): React.ReactElement {
  const seg = useSegIndicator<HTMLDivElement>(value)
  return (
    <div className="segmented seg-track" role="radiogroup" aria-label={label} ref={seg}>
      {children}
    </div>
  )
}

/** {@link SettingsPicker} 的一个选项。`group` 相同的连续项会被并成一节(带小标题)。 */
export interface SettingsPickerOption {
  id: string
  name: string
  desc?: string
  group?: string
}

/**
 * 手写 picker(设计文档 §5.1):设置页里代替原生 `<select>` 的那一颗。
 * 和 composer 的 `ModelPicker` 同一套 CSS 类名(`.picker` / `.picker__btn` / `.picker__menu` /
 * `.picker__opt`),这样"选账号/选模型"在会话里和设置页里长同一个样。
 *
 * ⚠️ **不能照抄 composer 那颗的定位**:composer 不在滚动容器里,`position: absolute` 就够;
 * 这里的 `.settings__panel` 是 `overflow-y: auto` 的滚动容器,绝对定位的弹层会被它裁掉。
 * 所以这颗改用 `position: fixed` + 打开那一刻量按钮坐标,不依赖任何滚动祖先。
 */
export function SettingsPicker(props: {
  /** 收起态按钮上显示的文字。 */
  buttonLabel: React.ReactNode
  buttonTitle?: string
  /** 虚线风格(§10.2:main 槽位那一格不是绑定,只是"在编辑哪个账号的默认")。 */
  dashed?: boolean
  menuTitle?: string
  options: SettingsPickerOption[]
  activeId?: string
  onPick: (id: string) => void
  /** 每次打开菜单时调(选项要现问的那种用它)。 */
  onOpen?: () => void
  /** 弹层从按钮的哪一侧对齐。模型格弹层更宽,右对齐才不会捅出设置面板右边。 */
  align?: 'left' | 'right'
  /** 列表下方追加的内容(比如"恢复跟随"那一行、或手填自定义值的输入框)。 */
  footer?: React.ReactNode
  disabled?: boolean
  /** 2026-08-30:「这一格还没配」——不是"跟随了某个默认",是压根没选,会导致发消息报错。 */
  warn?: boolean
}): React.JSX.Element {
  const { buttonLabel, buttonTitle, dashed, menuTitle, options, activeId, onPick, onOpen, align = 'left', footer, disabled, warn } = props
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  // 2026-08-31:选项一多(模型目录拉下来动辄几十个)纯靠眼睛翻就找不动了。
  // 门槛定在 10 —— 8 格账号 picker 那边选项数恒 ≤ 3,不会平白多出一个搜索框;
  // 模型目录一旦接了网关就很容易过 10。每次开关菜单清空,不带记忆。
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const showSearch = options.length > 10

  // 回焦的规矩同 PreviewThemeButton(editor/preview-theme.tsx):焦点已经被键盘带去别处
  // 才收的(`'focus-out'`)就别再把它拽回按钮(B7,2026-11-07);其余照旧还。
  const close = (reason?: PopoverCloseReason): void => {
    setOpen(false)
    setQuery('')
    if (reason !== 'focus-out') btnRef.current?.focus()
  }

  // 打开那一刻把光标交给搜索框(没有搜索框时这个 effect 什么也不做)。
  useEffect(() => {
    if (open && showSearch) searchRef.current?.focus()
  }, [open, showSearch])

  const filtered = query.trim()
    ? options.filter((o) => `${o.name} ${o.desc ?? ''} ${o.id}`.toLowerCase().includes(query.trim().toLowerCase()))
    : options

  // 按 group 分节(连续同 group 的项并成一节,带一行小标题)——和 composer 弹层里
  // "Claude 系 / 小模型" 那种分组同一个视觉,只是这里数据驱动。
  const groups: Array<{ label: string | null; items: SettingsPickerOption[] }> = []
  for (const o of filtered) {
    const label = o.group ?? null
    const last = groups[groups.length - 1]
    if (last && last.label === label) last.items.push(o)
    else groups.push({ label, items: [o] })
  }

  return (
    <div className="picker" style={{ position: 'relative' }}>
      <button
        ref={btnRef}
        type="button"
        className={`picker__btn${open ? ' is-open' : ''}${dashed ? ' ctxpick' : ''}${warn ? ' is-unset' : ''}`}
        style={{ width: '100%' }}
        title={buttonTitle}
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          if (!open) onOpen?.()
          setOpen(!open)
        }}
      >
        <span className="picker__btn-name">{buttonLabel}</span>
        <span className="picker__caret" style={{ marginLeft: 'auto' }} aria-hidden="true">
          ▾
        </span>
      </button>
      {/* 手写 fixed 定位(量按钮坐标、自己判要不要盖 .picker__menu 的 bottom)踩过一次真坑:
          设置卡的入场动画(styles.css 的 `modal-in`)只要还挂在 `.settings--split` 上,
          `getComputedStyle` 就恒回一个矩阵而不是字面量 `none`(哪怕数值上是恒等变换)——
          按 CSS 规范这就"建立了包含块",于是这颗菜单的 `position:fixed` 是相对**设置卡那个盒子**
          算的,不是真视口,实测量出来的坐标能整个偏出去半屏。`AnchoredPopover` 把浮层
          portal 到 `document.body`(ui-shared.tsx 的 `PopoverPortal`)才是真正的解法——
          同一类坑那边已经踩过三次(见它自己的文档注释),不用再自己发明第四版。 */}
      {open && btnRef.current && (
        <AnchoredPopover anchor={btnRef.current} onClose={close} className="picker__menu picker__menu--anchored" align={align}>
          {menuTitle && <div className="picker__menu-title">{menuTitle}</div>}
          {showSearch && (
            <input
              ref={searchRef}
              className="picker__search"
              type="text"
              spellCheck={false}
              placeholder={`搜索(共 ${options.length} 个)…`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                // Esc 先清搜索词、再关菜单 —— 和大多数带搜索的下拉一个手感。
                // 输入法组合中的 Esc 是"撤掉这段拼音",不是"清空整个搜索词"。
                if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
                  e.stopPropagation()
                  setQuery('')
                }
              }}
            />
          )}
          <div className="picker__list" role="listbox">
            {groups.map((g, gi) => (
              <Fragment key={gi}>
                {g.label && <div className="picker__menu-title">{g.label}</div>}
                {g.items.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    className={`picker__opt${o.id === activeId ? ' is-active' : ''}`}
                    onClick={() => {
                      onPick(o.id)
                      close()
                    }}
                  >
                    <span className="picker__opt-name">{o.name}</span>
                    {o.desc && <span className="picker__opt-desc">{o.desc}</span>}
                  </button>
                ))}
              </Fragment>
            ))}
            {showSearch && filtered.length === 0 && <div className="picker__opt-desc" style={{ padding: '6px 8px' }}>没有匹配的</div>}
          </div>
          {footer}
        </AnchoredPopover>
      )}
    </div>
  )
}
