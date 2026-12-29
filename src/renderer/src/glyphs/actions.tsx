// 「需要你关注」那一行上的动作按钮字形,外加播放/停止/对勾/× 这几枚通用动作。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi } from '../ui-shared'


/**
 * 「需要你关注」那一行上动作按钮的字形(2026-08-05 用户要求:"有操作的按钮都加图标")。
 *
 * 都照本文件上面那条纪律:**16 网格、线宽 1、渲染 16px**,不用 `h.01` 当圆点。
 * ⚠️ 语义**刻意两两不撞**,否则图标就不再是信息:
 *   放大镜=去查原因 / 摄像头=进会议 / 气泡=去看消息 / 铅笔=起草回复 /
 *   秒表=计时(复用 IconStopwatchGlyph) / 右箭头=推到明天 / 时钟=稍后再提醒 /
 *   对勾=完成(复用 IconCheck) / ×=知道了(别用对勾 —— 那和"完成"撞,而"知道了"并没有把事办掉)
 */
function IconSearchGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="search" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <circle cx="6.5" cy="6.5" r="4" />
            <path d="M9.5 9.5 13.5 13.5" />
          </>
        }
      />
    </svg>
  )
}

/**
 * 「放大」—— 镜片里带 + 的放大镜(macOS 的 zoom-in 光标那一枚)。和 `IconSearchGlyph` 的区别只有
 * 镜片里那个十字:搜索是"找",这个是"看大"。给 mermaid 看大图的悬停按钮用(mermaid-viewer.tsx)。
 *
 * 镜片 r=4 圆心 (6.5,6.5)、十字臂长各 2:边都落在 .5 上(1 倍屏满墨),十字离镜圈内沿留 1.5。
 */
function IconZoomInGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="zoom-in" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <circle cx="6.5" cy="6.5" r="4" />
            <path d="M4.5 6.5h4M6.5 4.5v4" />
            <path d="M9.5 9.5 13.5 13.5" />
          </>
        }
      />
    </svg>
  )
}

function IconVideoGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="video" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <rect x="1.5" y="4.5" width="9" height="7" />
            <path d="M10.5 7.5 14.5 5.5v5l-4-2z" />
          </>
        }
      />
    </svg>
  )
}

function IconChatGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="chat" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />}
      />
    </svg>
  )
}

function IconPencilGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="pencil" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M2.5 13.5v-2.5l8-8 2.5 2.5-8 8z" />
            <path d="M8.5 5.5 10.5 7.5" />
          </>
        }
      />
    </svg>
  )
}

/**
 * 编辑模式(2026-09-30):单击光标箭头,配一面小旗子 —— 常见的"鼠标指针/单击"读法
 * (Feather 的 mouse-pointer 就是这个四点风筝形,这里照比例挪到 16 格里),不是又画一支
 * 铅笔:和 `IconPencilGlyph`(「在编辑器中打开」)摆在同一条工具条上,画成同类图形容易
 * 被当成同一颗按钮,箭头指针在语义上也更贴"单击就能改"这件事,而不是"另开一个编辑器"。
 */
const EDIT_MODE_D = 'M3 2 7.4 12.5 8.9 7.9 13.5 6.4Z'
function IconEditModeGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="edit-mode" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <Multi
        v={<path d={EDIT_MODE_D} />}
      />
    </svg>
  )
}

/**
 * ▶ / ■ —— 开始、停止计时。**填充**图形,所以直边落在**整数**上才不发虚(描边那些走 .5,
 * 见 ui-shared 的 `Svg` 注释)。
 *
 * 这两枚原来只长在 task-row.tsx 里,而抽屉「今天」那一行做同样两件事却用的是 `▶开始`/`■停止`
 * 两个**字符** —— 同一个动作两种画法,而字符三角在 11.5px 上比 SVG 糊得多。2026-08-05 收进
 * 这里由两处共用:三处各画一版必然长出细微差别,读者就会以为是三件不同的事。
 */
function IconPlayGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="play" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <Multi
        v={<path d="M5 3.5 12.5 8 5 12.5z" />}
      />
    </svg>
  )
}
function IconStopGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="stop" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <Multi
        v={<rect x="4" y="4" width="8" height="8" rx="1.5" />}
      />
    </svg>
  )
}
function IconArrowRightGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="arrow-right" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M2.5 8.5h10" />
            <path d="M9.5 5.5 12.5 8.5 9.5 11.5" />
          </>
        }
      />
    </svg>
  )
}

/* 与 `IconXGlyph` 成对:秘书卡片上「接受 / 记下」配它,「忽略 / 不用」配 ×。
   ⚠️ 和 ui-shared 的 `IconCheck` 是两枚:那枚走 `<Svg>`,尺寸写死 16(给复制按钮那种独立图标键
   用的);这里的药丸只有 18px 高,必须能收到 13 —— 见 `.butler__cardact` 那条注释。 */
function IconCheckGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="check" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={<path d="M3 8.5 6.5 12 13 4.5" />}
      />
    </svg>
  )
}

function IconXGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg data-glyph="x" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
      <Multi
        v={
          <>
            <path d="M4.5 4.5 11.5 11.5" />
            <path d="M11.5 4.5 4.5 11.5" />
          </>
        }
      />
    </svg>
  )
}

export {
  IconSearchGlyph, IconZoomInGlyph, IconVideoGlyph, IconChatGlyph, IconPencilGlyph, IconEditModeGlyph,
  IconPlayGlyph, IconStopGlyph, IconArrowRightGlyph, IconCheckGlyph, IconXGlyph
}
