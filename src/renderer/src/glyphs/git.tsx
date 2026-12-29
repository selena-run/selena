// git 面板与顶部条:联网三件套、原先用字体字形画的六枚、改动列表的「列表 / 树状」切换、文件历史。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi, Svg } from '../ui-shared'


/**
 * Git 联网三件套。**语义必须两两分得开** —— 用字符 `⇩ ⤓ ⇧` 那一版在 14px 上几乎认不出差别
 * (2026-08-05 截图实测),而这三个动作的后果差得很远(取回不动工作区 / 拉取会改你的文件 /
 * 推送别人马上看得到)。区分靠的是**箭头指向 + 它落在什么上面**:
 *   取回 = 下箭头落在一条**线**上(只到"远端记录"这条边界,不进来);
 *   拉取 = 下箭头进一个**盒子**(进到你的工作区);
 *   推送 = 上箭头从一条线**出去**。
 */
function IconFetchGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="fetch" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M8 2.5v6" />
            <path d="M5 6.5 8 9.5 11 6.5" />
            <path d="M3 12.5h10" />
          </>
        }
      />
    </svg>
  )
}

function IconPullGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="pull" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M8 1.5v5" />
            <path d="M5.5 4.5 8 7 10.5 4.5" />
            <rect x="2.5" y="9.5" width="11" height="4" />
          </>
        }
      />
    </svg>
  )
}

function IconPushGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="push" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M3 3.5h10" />
            <path d="M8 13.5v-6" />
            <path d="M5 10.5 8 7.5 11 10.5" />
          </>
        }
      />
    </svg>
  )
}

// ── git 那两处头部原来用**字体字形**画的六枚 ──────────────────────────────────
//
// `⎇ ▾ ⌨ ⋯ ↻ ↑↓` 全是文字字符,不是图标。它们和紧挨着的 IconFetch/Pull/Push(16 网格 / 1px
// 描边)同屏出现,而字形的粗细、基线、字宽由**字体**决定、这边一点都控制不了 —— 放大看得很
// 清楚:⎇ 比旁边的字细一档又高一点,⌨ 在 macOS 上被渲染成一个又宽又淡的键盘符号,和 ⋯ ↻
// 完全不成体系。这六枚就是把那一段收进同一套网格。

/** 分支叉 —— 主线 + 从上面岔出去的支线,三个节点。顶部条与 git 面板共用同一枚。 */
function IconBranchGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="branch" size={size}>
      <Multi
        v={
          <>
            <circle cx="4.5" cy="3.5" r="1.7" />
            <circle cx="4.5" cy="12.5" r="1.7" />
            <circle cx="11.5" cy="3.5" r="1.7" />
            <path d="M4.5 5.2v5.6" />
            <path d="M11.5 5.2v1.3a3 3 0 0 1-3 3H6.4" />
          </>
        }
      />
    </Svg>
  )
}

/**
 * 键盘(magit 那颗)。
 * ⚠️ 键位画成**有长度的短横**,不是 `h.01` 那种零长路径 —— 零长路径只有在 `stroke-linecap`
 *    是 round/square 时才画得出来,而这份文件里的 Svg 约定只设了 linejoin。写成 `h.01`
 *    在这儿等于一个字都不画(而且不报错)。
 */
function IconKeyboardGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="keyboard" size={size}>
      {/* ⚠️ 键位只画 3 + 1(三颗键 + 一条空格),不是"画满两排"。这枚**实际渲染在 14px**
          上 —— 8 条 1px 的短横挤在 8px 高的框里会糊成一团黑,比原来那个字体字形还脏
          (第一版就是这样,实机截图上是个墨块)。少画才看得见。 */}
      <Multi
        v={
          <>
            <rect x="1.5" y="4.5" width="13" height="7" rx="1.5" />
            <path d="M4 7.2h1.6M7.2 7.2h1.6M10.4 7.2h1.6" />
            <path d="M5.5 9.4h5" />
          </>
        }
      />
    </Svg>
  )
}

/** 更多(⋯)。**实心**三点:1px 描边的空心小圆在 14px 上只剩三个疙瘩。 */
function IconDotsGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="dots" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <Multi
        v={
          <>
            <circle cx="3.6" cy="8" r="1.1" />
            <circle cx="8" cy="8" r="1.1" />
            <circle cx="12.4" cy="8" r="1.1" />
          </>
        }
      />
    </svg>
  )
}

/** 刷新 —— 缺口的圆 + 收尾那个折角(箭头)。`className` 给调用方挂 `spin`(转圈中),
 *  沿用和 chat-views.tsx 那枚双箭头一样的机制:class 直接落在 `<svg>` 上,不另包一层。 */
function IconRefreshGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg data-glyph="refresh" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true" className={className}>
      <Multi
        v={
          <>
            <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7" />
            <path d="M13.4 2.4v3h-3" />
          </>
        }
      />
    </svg>
  )
}

/**
 * 双箭头刷新 —— chat-views 空白页「换一批灵感」那颗(2026-12-21 皮肤插件化第 3 期从 chat-views 的
 * 行内 JSX 原样搬到这儿,DOM 不变:导出脚本要能单独 SSR 它)。`className` 给调用方挂 `spin`。
 *
 * 16 网格 / 线宽 1(全应用的图标画法,见 ui-shared 的 `Svg` 注释)。
 * ⚠️ 这是手搓 `<svg>` 而不是走 `Svg` 壳(第 31 轮量过全部 43 枚手搓字形和壳的
 * 属性差异,这一枚属于"还差别的属性"那 21 枚、没法无条件收壳——见 ui-shared.tsx
 * `Multi` 头注)。矢量版是"两支箭头首尾相接组成一个环"(经典双箭头刷新图标)。
 */
function IconRefreshDoubleGlyph({ className }: { className?: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      data-glyph="refresh-double"
    >
      <Multi
        v={
          <>
            <path d="M2.5 2.5v4h4M13.5 13.5v-4h-4" />
            <path d="M13.4 6.5A5.6 5.6 0 0 0 3.2 5M2.6 9.5a5.6 5.6 0 0 0 10.2 1.5" />
          </>
        }
      />
    </svg>
  )
}

/** 展开/收起那个小尖角(替掉 ▾)。 */
function IconCaretDownGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="caret-down" size={size}>
      <Multi
        v={<path d="M4 6.5 8 10.5 12 6.5" />}
      />
    </Svg>
  )
}

/**
 * 领先 / 落后那两个箭头(替掉 ↑ ↓)。
 * ⚠️ 和 IconPush/IconFetch **刻意不同形**:那两枚是"箭头 + 一条线"(动作:推出去 / 取到边界),
 *    这两枚是**光杆箭头**(状态:欠了多少)。同屏挨着出现,一动一静必须分得开。
 */
function IconArrowUpGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="arrow-up" size={size}>
      <Multi
        v={
          <>
            <path d="M8 13V4.2" />
            <path d="M4.6 7.6 8 4.2l3.4 3.4" />
          </>
        }
      />
    </Svg>
  )
}

function IconArrowDownGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="arrow-down" size={size}>
      <Multi
        v={
          <>
            <path d="M8 3v8.8" />
            <path d="M4.6 8.4 8 11.8l3.4-3.4" />
          </>
        }
      />
    </Svg>
  )
}

// ── 改动列表的「列表 / 树状」那一颗切换键 ─────────────────────────────────────
//
// 分支行右边只放**一颗**,图标画的是**目标**视图(现在是列表就画树、反之画列表)——
// 两颗并排的话分支名从 100px 掉到 80px,`m1-agent-chat-ux` 当场少三个字符
// (比稿页的 3.3 自己量的)。
// 两枚的剪影刻意差得远:一叠横线 vs 一根竖干带三个分叉。

/** 列表视图 —— 三条等长横线(和"扁平的一列"同义)。 */
function IconListGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="list" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinecap="round" aria-hidden="true">
      <Multi
        v={<path d="M3 4h10M3 8h10M3 12h10" />}
      />
    </svg>
  )
}

/** 树状视图 —— 一根竖干 + 三根横枝(枝长不等,免得和 IconList 撞剪影)。 */
function IconTreeGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="tree" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinecap="round" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M3.5 2.5v10" />
            <path d="M3.5 4.5h4M3.5 8h6.5M3.5 11.5h5" />
          </>
        }
      />
    </svg>
  )
}

/** 「历史」(git 文件历史)—— 直接借 `IconRefreshGlyph` 那圈已经验过的缺口环 + 折角箭头,
 *  上面叠一根时钟指针,读成"倒转的时间"。第一版自己推了一条新的弧+箭头,弧的终点和箭头
 *  假设的位置差了 ~3.3 格,箭头飘在环外面,用户报的就是这个"箭头飘着"。换成复用
 *  `IconRefreshGlyph` 的环之后不再需要重新验证那圈本身。 */
function IconHistoryGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="history" size={size}>
      <Multi
        v={
          <>
            <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7" />
            <path d="M13.4 2.4v3h-3" />
            <path d="M8 5.3V8l1.8 1.1" />
          </>
        }
      />
    </Svg>
  )
}

export {
  IconFetchGlyph, IconPullGlyph, IconPushGlyph, IconBranchGlyph, IconKeyboardGlyph, IconDotsGlyph,
  IconRefreshGlyph, IconRefreshDoubleGlyph, IconCaretDownGlyph, IconArrowUpGlyph, IconArrowDownGlyph, IconListGlyph,
  IconTreeGlyph, IconHistoryGlyph
}
