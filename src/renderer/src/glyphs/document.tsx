// 文件与文档预览:文件/文件夹/卡带(项目标签的备用图标)、预览/源码、弹出、对比、保存。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi, Svg } from '../ui-shared'

/** 文件(空白页)—— 与 `IconDocGlyph`(页 + 两行字)靠"有没有内容行"区分。 */
function IconFileGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="file" size={size}>
      <Multi
        v={
          <>
            <path d="M3.5 1.5h6l3 3v10h-9z" />
            <path d="M9.5 1.5v3h3" />
          </>
        }
      />
    </Svg>
  )
}

/**
 * 文件夹(树状视图里的目录行)。
 * ⚠️ 画成**空心**、1px 描边:这一枚渲染在 14px 上,而它左边紧挨着一枚 12px 的折叠小三角 ——
 *    实心块会把那一小段压成一团。颜色由 CSS 给(.gitdir__ico),不写死在路径里。
 */
function IconFolderGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="folder" size={size}>
      <Multi
        v={<path d="M1.8 12.5v-9h4l1.4 1.8h7v7.2z" />}
      />
    </Svg>
  )
}

/** 项目标签的备用图标 —— 卡带(切项目 = 换卡带)。核心样式里默认藏着(`.ptabs__ico-alt`),
 *  外观插件想把项目标签的文件夹图标换成它时自己亮出来;这颗组件本身不判断皮肤。
 *
 *  外壳左上角切一刀(防装反的缺角),和 IconFolderGlyph 同款空心描边、折线不用曲线。`open` 复用 ProjectKind 的语义:
 *  `opened`(用户指向一个已有文件夹)贴纸是实心的——像一盒已经玩过、贴了标签的卡带;
 *  `managed`(app 里新建的项目)贴纸是空的——像一盒还没写字的白卡带。 */
function IconCartridgeGlyph({
  size = 16,
  open,
  className
}: {
  size?: number
  open?: boolean
  className?: string
}) {
  return (
    <svg data-glyph="cartridge" data-glyph-variant={open ? 'open' : undefined}
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 2H13V14H3V4L5 2Z" />
      <rect x="5" y="5" width="6" height="4" fill={open ? 'currentColor' : 'none'} />
      <path d="M6 12v1M10 12v1" strokeLinecap="round" />
    </svg>
  )
}

/** 文档预览的「预览 / 源码」切换里,预览那一半的眼睛。矢量是描边轮廓 + 实心瞳孔
 *  (瞳孔单独 `fill="currentColor" stroke="none"`,不跟着外圈走描边)。 */
function IconEyeGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="eye" size={size}>
      <Multi
        v={
          <>
            <path d="M1.5 8C3 4.6 5.4 3.1 8 3.1s5 1.5 6.5 4.9C13 11.4 10.6 12.9 8 12.9S3 11.4 1.5 8Z" />
            <circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none" />
          </>
        }
      />
    </Svg>
  )
}

/** 把当前文档摊成右侧独立标签页那颗「弹出」。矢量是个左下角带缺口的方框 + 右上角折角箭头
 *  (仿真实「外部链接」图标的经典构图,不是我们自己发明的形状)。 */
function IconPopoutGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="popout" size={size}>
      <Multi
        v={
          <>
            <path d="M7 3H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9" />
            <path d="M9.5 3h3.5v3.5" />
            <path d="M13 3 7.5 8.5" />
          </>
        }
      />
    </Svg>
  )
}

/** 「对比改动」的分屏方框 —— 纯线稿,不填色,和工具条上其它线型图标同一观感。
 *  第一版右半格填色想读成"差异高亮",实测两半圆角对不齐,读成两个断开的胶囊,
 *  索性去掉填色只留中线。 */
function IconDiffGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="diff" size={size}>
      <Multi
        v={
          <>
            <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
            <path d="M8 2.5v11" />
          </>
        }
      />
    </Svg>
  )
}

/** 「保存」软盘 —— 外框 + 顶部快门 + 底部标签,三层挖空一条 evenodd。 */
function IconSaveGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="save" size={size}>
      <Multi
        v={
          <>
            <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
            <path d="M5.5 2.5h5v3h-5z" />
            <path d="M9 2.5v2" />
            <path d="M4.5 9h7v4.5h-7z" />
          </>
        }
      />
    </Svg>
  )
}

export {
  IconFileGlyph, IconFolderGlyph, IconCartridgeGlyph, IconEyeGlyph, IconPopoutGlyph, IconDiffGlyph,
  IconSaveGlyph
}
