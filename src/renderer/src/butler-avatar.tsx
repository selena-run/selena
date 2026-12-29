// 秘书头像 —— 跨处复用的渲染组件(标题栏入口按钮 / 抽屉头 / 每条秘书消息 / 头像设置器)。
// 头像是可自定义的:内置预设(各画一个 SVG,fill:currentColor 随上下文着色)或用户上传的图
// (走 images.ts 内容寻址边车,经 selena-img://i/<id> 显示;位图和 SVG 都收)。上传的 SVG 只经
// `<img src>` 渲染 —— 这个上下文里脚本不跑、外部资源不拉,别改成 inline 进 DOM。
// 预设 id 白名单在 shared/butler.ts。

import type { ReactNode } from 'react'
import type { AvatarRef } from '../../shared/butler'
import { imageIdUrl } from './ui-shared'

/** 每个内置预设的 SVG 内容(viewBox 0 0 24 24,fill 继承 currentColor)。 */
const PRESET_GLYPHS: Record<string, ReactNode> = {
  // 月牙侍者:半身像 + 右上一枚小月牙徽(默认)。
  attendant: (
    <>
      <circle cx="11" cy="9" r="3.5" />
      <path d="M3.8 21c0-4.5 3.3-6.7 7.2-6.7s7.2 2.2 7.2 6.7z" />
      <g transform="translate(14.4 -0.4) scale(0.4)">
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
      </g>
    </>
  ),
  // 月牙侧影。
  crescent: <path d="M20 13.2A8.4 8.4 0 1 1 11.2 3.4 6.6 6.6 0 0 0 20 13.2z" />,
  // 花体 S 印。
  monogram: (
    <text
      x="12"
      y="12.6"
      textAnchor="middle"
      dominantBaseline="central"
      fontFamily="Georgia, 'Times New Roman', serif"
      fontStyle="italic"
      fontWeight={500}
      fontSize={18}
    >
      S
    </text>
  ),
  // 星火(旧品牌标记)。
  spark: <path d="M12 2C12.4 7 13.8 9.6 22 12 13.8 14.4 12.4 17 12 22 11.6 17 10.2 14.4 2 12 10.2 9.6 11.6 7 12 2Z" />,
  // 半身剪影。
  bust: (
    <>
      <circle cx="12" cy="8.4" r="3.7" />
      <path d="M4.6 20.8c0-4.6 3.4-6.9 7.4-6.9s7.4 2.3 7.4 6.9z" />
    </>
  )
}

/** 预设的中文标签(头像设置器用)。 */
export const AVATAR_PRESET_LABELS: Record<string, string> = {
  attendant: '月牙侍者',
  crescent: '月牙',
  monogram: '花体 S',
  spark: '星火',
  bust: '半身像'
}

/** Render one preset glyph inline (used by the picker's option tiles; fill = currentColor). */
export function AvatarPresetGlyph({ id, size = 24 }: { id: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {PRESET_GLYPHS[id] ?? PRESET_GLYPHS.attendant}
    </svg>
  )
}

/**
 * 这颗头像**画在哪儿**。落成 `data-slot-variant`,插件皮可以按落点画不同的图(比如标题栏那颗
 * 18px 的开合按钮画得简单些,面板里那颗画细节)。
 *
 * `'launcher'` = 标题栏那颗开合按钮(18px)。`'panel'`(缺省)= 秘书面板内部。
 * `'picker'` = 头像设置器里那排**候选磁贴**,唯一**不参与换皮**的落点:它画的是"这张图本身",
 * 不是"秘书现在长什么样",所以不带 `data-slot`。皮要是强制替换头像,这排磁贴照样显真身,不然
 * 用户传了五张图也只能看见五个一模一样的格子,挑不动。
 */
export type AvatarSite = 'panel' | 'launcher' | 'picker'

/**
 * The secretary's avatar. Preset → inline SVG (inherits color from `currentColor`);
 * image → the uploaded picture over selena-img://. `size` is the pixel box.
 *
 * 主图带 `data-slot="butler-avatar"` + `data-slot-variant=<落点>`,插件皮按它换图
 * (预设是 svg:藏子元素、画背景/mask;上传的是 img:`content` 换图源)。
 */
export function Avatar({
  avatar,
  size = 24,
  className,
  site = 'panel'
}: {
  avatar: AvatarRef
  size?: number
  className?: string
  site?: AvatarSite
}) {
  const raw = site === 'picker'
  const cls = `${className ? `${className} ` : ''}${raw ? 'avatar--raw' : 'avatar--selena'}`
  // 图形槽位(shared/glyph-slots.ts):插件皮按它换头像;落点写进 data-slot-variant(标题栏那颗和面板里那颗
  // 可以画不同的图,见 `AvatarSite`)。磁贴画的是"这张图本身",不进槽位。
  const slot = raw ? undefined : 'butler-avatar'
  const slotVariant = raw ? undefined : site
  let normal: ReactNode
  if (avatar.kind === 'image') {
    const src = imageIdUrl(avatar.id)
    if (src) {
      // 照片裁成圆(cover);SVG 通常是个图标/徽标,裁掉边缘就毁了 —— 整张缩进去(contain)。
      const isSvg = avatar.id.endsWith('.svg')
      normal = (
        <img
          className={cls}
          data-slot={slot}
          data-slot-variant={slotVariant}
          src={src}
          alt=""
          width={size}
          height={size}
          style={{
            width: size,
            height: size,
            borderRadius: '50%',
            objectFit: isSvg ? 'contain' : 'cover'
            // display 别写在这儿:内联 style 的优先级高于任何外部样式表选择器,皮的 CSS 改不动它
            // (2026-09-01 真机撞过)。写在 styles.css 的 `img.avatar--selena` 里。
          }}
        />
      )
    }
  }
  if (!normal) {
    const id = avatar.kind === 'preset' ? avatar.id : 'attendant'
    normal = (
      <svg className={cls} data-slot={slot} data-slot-variant={slotVariant} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        {PRESET_GLYPHS[id] ?? PRESET_GLYPHS.attendant}
      </svg>
    )
  }
  return <>{normal}</>
}
