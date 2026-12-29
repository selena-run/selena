// 图标按钮那一族:模式弹层(谨慎/自动改代码/插件/计划/智能)、用量、语音、设置、通知铃、面板开合、预览设备切换。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { IconPanel, Multi, Svg } from '../ui-shared'

/**
 * 谨慎模式(每步先问过你)—— 举起的手掌。**三根手指各画一条**,不是一条闭合轮廓上凸三个包:
 * 在真应用里按 16px 摆了五版比出来的(临时探针,不进仓库)。凸包那版(以及"掌心 + 三条指缝")
 * 在 16px 上读成一只**手套/蜡烛**——指峰只有 1.1 的半径,缝一糊就只剩个圆头轮廓;
 * 手指分开画之后,三条竖线 + 掌心的弧一眼就是手。左下那条短弧是拇指(去掉就像叉子)。
 */
function IconHand() {
  return (
    <Svg glyph="hand" underlay>
      <path d="M5.5 8.5V5a1 1 0 0 1 2 0v3.5" />
      <path d="M7.5 8.5V3.5a1 1 0 0 1 2 0v5" />
      <path d="M9.5 8.5V4.5a1 1 0 0 1 2 0v6.2a3.7 3.7 0 0 1-3.7 3.8h-.6A3.7 3.7 0 0 1 3.5 11V8.5a1 1 0 0 1 2 0" />
    </Svg>
  )
}
function IconCode() {
  return (
    <Svg glyph="code-slash" underlay>
      <path d="M5.5 4.5 1.5 8l4 3.5" />
      <path d="M10.5 4.5 14.5 8l-4 3.5" />
      <path d="M9.4 2.8 6.6 13.2" />
    </Svg>
  )
}
/**
 * MCP —— composer 那颗 chip 的图标(设计文档 §5.2)。一截插头:
 * 两根针脚 + 一个方壳,读的是"接了外部工具/数据",和秘书面板里已经在用的隐喻(连接/插件)一致。
 */
function IconPlug() {
  return (
    <Svg glyph="plug" underlay>
      <path d="M6 1.5v3M10 1.5v3" />
      <path d="M4.5 4.5h7v3a3.5 3.5 0 0 1-3.5 3.5 3.5 3.5 0 0 1-3.5-3.5z" />
      <path d="M8 11v3.5" />
    </Svg>
  )
}
function IconPlan() {
  return (
    <Svg glyph="plan" underlay>
      <path d="M3.5 1.5h6l3 3v10h-9z" />
      <path d="M9.5 1.5v3h3" />
      <path d="M5.5 7.5h5M5.5 9.5h5M5.5 11.5h3" />
    </Svg>
  )
}
/** 智能模式 —— 闪电。**填充**而不是勾边:1px 的勾边在 16px 上撑不起这个形状(读成一根折线)。 */
function IconZap() {
  return (
    <Svg glyph="zap" underlay>
      <path fill="currentColor" stroke="none" d="M9.8 1.2 3.6 8.8h3.6l-1 6 6.2-7.6H8.8z" />
    </Svg>
  )
}
/**
 * token 用量 —— 切成三段的一条文本。
 *
 * 为什么是**填充**而不是勾边:它要在 13px 上用(状态栏字号 12,图标得比 16 再小一档),
 * 1px 描边在那个尺寸上三个小方块会糊成一团 —— 和 IconZap 同一条教训。
 * 为什么不画硬币/筹码(「token」的字面义):同一行紧跟着就是 `($0.004)`,
 * 一行里出现两个"钱"的符号只会互相抢。
 * 中间那块窄一点,是为了让"被切开"这件事在 13px 上还看得出来 —— 三块等宽会读成一根虚线。
 */
function IconTokens() {
  return (
    <svg data-glyph="tokens" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <Multi
        v={
          <g fill="currentColor">
            <rect x="1.5" y="5.5" width="4.2" height="5" rx="1.2" />
            <rect x="6.9" y="5.5" width="2.2" height="5" rx="1" />
            <rect x="10.3" y="5.5" width="4.2" height="5" rx="1" />
          </g>
        }
      />
    </svg>
  )
}
function IconDumbbell() {
  return (
    <Svg glyph="dumbbell" underlay>
      <path d="M2.5 6v4" />
      <path d="M4.5 4.5v7" />
      <path d="M4.5 8h7" />
      <path d="M11.5 4.5v7" />
      <path d="M13.5 6v4" />
    </Svg>
  )
}
function IconInfo() {
  return (
    <Svg glyph="info" underlay>
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 7.2v4.3" />
      <circle cx="8" cy="5" r=".75" fill="currentColor" stroke="none" />
    </Svg>
  )
}
/** 语音输入 —— 话筒。整枚以 8.5 为中心(话筒筒身要偶数宽、筒柄要居中),
 *  于是每条线都落在 .5 上、1 倍屏和 Retina 都满墨;代价是相对盒子偏右半像素。 */
function IconMic() {
  return (
    <Svg glyph="mic" underlay>
      <rect x="6.5" y="1.5" width="4" height="7" rx="2" />
      <path d="M4.5 7.5v.5a4 4 0 0 0 8 0v-.5" />
      <path d="M8.5 12.5v2" />
      <path d="M5.5 14.5h6" />
    </Svg>
  )
}
/**
 * 设置 —— 齿轮。这条路径是**算出来的**,不是手摆的:8 齿、齿顶 r=7、齿根 r=5.4、齿宽 26°、
 * 齿侧过渡 8°,齿顶与齿根之间都走圆弧(纯直线连接会读成八角星)。生成脚本在草稿里,
 * 要改齿数/齿深就重算一遍,别手动挪坐标 —— 挪一颗齿就不对称了,而不对称在 16px 上看得出来。
 */
function IconGear() {
  return (
    <Svg glyph="gear" underlay>
      <path d="M6.06 2.96L6.43 1.18A7 7 0 0 1 9.57 1.18L9.94 2.96A5.4 5.4 0 0 1 10.2 3.07L11.71 2.06A7 7 0 0 1 13.94 4.29L12.93 5.8A5.4 5.4 0 0 1 13.04 6.06L14.82 6.43A7 7 0 0 1 14.82 9.57L13.04 9.94A5.4 5.4 0 0 1 12.93 10.2L13.94 11.71A7 7 0 0 1 11.71 13.94L10.2 12.93A5.4 5.4 0 0 1 9.94 13.04L9.57 14.82A7 7 0 0 1 6.43 14.82L6.06 13.04A5.4 5.4 0 0 1 5.8 12.93L4.29 13.94A7 7 0 0 1 2.06 11.71L3.07 10.2A5.4 5.4 0 0 1 2.96 9.94L1.18 9.57A7 7 0 0 1 1.18 6.43L2.96 6.06A5.4 5.4 0 0 1 3.07 5.8L2.06 4.29A7 7 0 0 1 4.29 2.06L5.8 3.07A5.4 5.4 0 0 1 6.06 2.96Z" />
      <circle cx="8" cy="8" r="2.4" />
    </Svg>
  )
}
/** 通知铃 —— 标题栏那颗。铃身与底线都以 8.5 为中心(底线要偶数宽)。 */
function IconBell() {
  return (
    <Svg glyph="bell" underlay>
      <path d="M4.5 11.5V7a4 4 0 0 1 8 0v4.5" />
      <path d="M2.5 11.5h12" />
      <path d="M6.9 13a1.6 1.6 0 0 0 3.2 0" />
    </Svg>
  )
}
/** 待办 —— 标题栏那颗(2026-11-19 第二轮比稿选的 F「小票 / 清单纸」,比稿页
 *  比稿页):一张锯齿底的单子,两行字。
 *
 *  ⚠️ 换掉的是 11-11 的 ①「勾选清单」(勾 + 横线 / 空框 + 横线):描边皮里没毛病,但实块那两套
 *     皮里它是**四块互不相连的碎片**,夹在铃铛/齿轮这些整块剪影中间又轻又碎,琥珀点还正压在
 *     第一根横线的右端。第二轮里推荐过的 A「夹板 + 勾」被用户否了 —— 读作「剪贴板」(粘贴)。
 *  ⚠️ 锯齿底是唯一把它和「文档」图标分开的东西,别为了"更干净"把底边拉平。
 *  右上角刻意留空:标题栏的 `.titlebar__warn-dot` 压在那一角(styles.css 的 top 3 / right 5)。 */
function IconTasks() {
  return (
    <Svg glyph="tasks" underlay>
      <g strokeLinecap="round">
        <path d="M3.5 1.5h9v13l-1.5-1-1.5 1-1.5-1-1.5 1-1.5-1-1.5 1z" />
        <path d="M6 5.5h4M6 8.5h4" />
      </g>
    </Svg>
  )
}
/** 右侧面板 / 左侧栏的开合图标:关着时只有一道分隔线,开着时那一侧实心。
 *  几何在 ui-shared 的 `IconPanel` 里(与编辑器抽屉的底部面板同一套 16 网格,
 *  别在这儿另画一版 —— 理由见那边的注释)。 */
function IconPanelRight({ filled }: { filled: boolean }) {
  return <IconPanel side="right" filled={filled} />
}
function IconPanelLeft({ filled }: { filled: boolean }) {
  return <IconPanel side="left" filled={filled} />
}
// 预览的设备切换(桌面 / 平板 / 手机)—— 真 SVG,不是文字符号:'🖥▯▁' 当年渲染成
// 表情/空框/下划线三种不搭的东西("工具栏显示异常")。
function IconMonitor() {
  return (
    <Svg glyph="monitor" underlay>
      <rect x="1.5" y="2.5" width="13" height="9" rx="1" />
      {/* 2px 的短柄:居中就只能落整数,Retina 上满墨、1 倍屏略淡(见 Svg 注释的约定) */}
      <path d="M8 11.5v2" />
      <path d="M5.5 13.5h5" />
    </Svg>
  )
}
function IconTablet() {
  return (
    <Svg glyph="tablet" underlay>
      <rect x="3.5" y="1.5" width="9" height="13" rx="1.5" />
      <circle cx="8" cy="12.3" r=".6" fill="currentColor" stroke="none" />
    </Svg>
  )
}
function IconPhone() {
  return (
    <Svg glyph="phone" underlay>
      <rect x="4.5" y="1.5" width="7" height="13" rx="1.5" />
      <circle cx="8" cy="12.3" r=".6" fill="currentColor" stroke="none" />
    </Svg>
  )
}

/** 重置券 —— 礼盒(标题栏用量 pill 旁边那颗,2026-11-27 比稿 A2,
 *  比稿页)。
 *
 *  矢量版盒盖单独包一层 `.gift-lid`:到账时 styles.css 让它掀一下(`resetGiftLid`),
 *  实块的两套皮没有这层,只有整颗发光。
 *  实块两套的丝带是**留白**(中间 2 格的缝)而不是一条画出来的带子 —— 实块上再叠一条同色带子
 *  等于没画,挖出来才看得见。 */
function IconGift({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="gift"
      size={size} underlay>
      <g className="gift-lid">
        <rect x="2" y="5" width="12" height="3" rx=".8" />
        <path d="M8 5C6.8 2.4 4 2.4 4.4 4.1 4.7 5 8 5 8 5zM8 5c1.2-2.6 4-2.6 3.6-.9C11.3 5 8 5 8 5z" />
        <path d="M8 5v3" />
      </g>
      <rect x="3" y="8" width="10" height="6" rx=".8" />
      <path d="M8 8v6" />
    </Svg>
  )
}

export {
  IconHand, IconCode, IconPlug, IconPlan, IconZap, IconTokens, IconDumbbell, IconInfo, IconMic,
  IconGear, IconBell, IconTasks, IconPanelRight, IconPanelLeft, IconMonitor, IconTablet, IconPhone,
  IconGift
}
