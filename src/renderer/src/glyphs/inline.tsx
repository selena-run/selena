// 行内小字形 —— tab 图标、通知、待办行的元数据。16 网格、线宽 1、默认 16px(见本文件第一枚的注释)。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约(16 网格)也留在它的文件头。这里新加图标照那份规约画,
// 并在那边的 re-export 里登记;要让外观插件能换它,给 `Svg` 一个 `glyph` 名(`shared/glyph-slots.ts`)。

import { Multi, Svg } from '../ui-shared'


/**
 * 行内小字形(tab 图标、通知、待办行的元数据…)。**也在 16 网格上,线宽 1,默认 16px**
 * —— 2026-07-31 与图标按钮一起统一(此前是 24 网格渲染到 13/14px:那个组合的线是 1.06-1.17
 * CSS px 且坐标全落分数,永远糊一层)。清晰的唯一条件是 **viewBox = 渲染尺寸**,所以
 * `size` 只该取 16 的整数倍(32 用于预览空态那两枚大图);给它 12/13 就等于放弃对齐。
 *
 * ⚠️ 新壳没有 `stroke-linecap="round"`(round 端在 1px 上会把线头糊出半像素),所以
 * **别再用 `h.01` 那种"零长线段当圆点"的写法** —— 那依赖 round 端才画得出来,butt 端下它
 * 什么都不画。要点就画 `<circle r=".7" fill>`(见 IconWarnGlyph / IconInfo)。
 */
function IconSunGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="sun" size={size}>
      <Multi
        v={
          <>
            <circle cx="8" cy="8" r="2.5" />
            <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.2 1.2M11.4 11.4l1.2 1.2M3.4 12.6l1.2-1.2M11.4 4.6l1.2-1.2" />
          </>
        }
      />
    </Svg>
  )
}
/**
 * 「记忆」那一档的标签图标(2026-10-13)—— 一条**书签绶带**。
 *
 * ⚠️ 刻意**不画成一张纸**:`IconDocGlyph` / `IconPlan` / `IconFileGlyph` 已经是三张只靠
 *    "几条内容线"互相区分的页(见 IconDocGlyph 的注释),这一枚会和它们同屏(标签条上
 *    「代码」右边就是它,常驻区里常年挂着 file/doc 标签),再加第四张页等于加一枚谁也认不出
 *    的图标。绶带的底部缺口是整枚里唯一的凹角,16px 上一眼能认。
 */
function IconMemoryGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="memory" size={size}>
      <Multi
        v={
          // 一笔闭合:上沿 → 右 → 底部的 V → 左 → 收口。
          <path d="M4.5 2.5h7v11l-3.5-3-3.5 3z" />
        }
      />
    </Svg>
  )
}
function IconCodeGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="code" size={size}>
      <Multi
        v={
          // ⚠️ 2026-09-15:原来两条臂收在 y4.5~11.5(高 7)—— 单独当标签页图标看不出来,和「预览/源码」
          //    切换里其它几枚新图标(眼睛/对比改动/历史都是 9~11 高)并排才露怯。拉到
          //    y3.5~12.5(高 9)。
          <>
            <path d="M6 3.5 2.5 8 6 12.5" />
            <path d="M10 3.5 13.5 8 10 12.5" />
          </>
        }
      />
    </Svg>
  )
}
function IconDocGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="doc" size={size}>
      <Multi
        v={
          <>
            <path d="M3.5 1.5h6l3 3v10h-9z" />
            <path d="M9.5 1.5v3h3" />
            <path d="M5.5 8.5h5M5.5 11.5h5" />
          </>
        }
      />
    </Svg>
  )
}
function IconGlobeGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="globe" size={size}>
      <Multi
        v={
          <>
            <circle cx="8" cy="8" r="6.5" />
            <path d="M1.5 8h13" />
            <path d="M8 1.5c1.9 1.8 2.9 3.9 2.9 6.5S9.9 12.7 8 14.5C6.1 12.7 5.1 10.6 5.1 8S6.1 3.3 8 1.5z" />
          </>
        }
      />
    </Svg>
  )
}

function IconClockGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="clock" size={size}>
      <Multi
        v={
          <>
            <circle cx="8" cy="8" r="6.5" />
            <path d="M8 4.5V8l2.2 1.5" />
          </>
        }
      />
    </Svg>
  )
}
/**
 * 秒表 —— **正在计时**专用,与 `IconClockGlyph`(时钟)刻意分开两个组件。
 *
 * 时钟读作"某个时刻/历史"(它另外两处用途正是会话标签的时间与检查点),秒表读作"这会儿在跑表"。
 * 同一个形状表两件事,标题栏那枚药丸就会和检查点图标撞脸;所以宁可多一个 12 行的组件。
 *
 * 表冠横杠与表盘之间刻意留空(lucide timer 的画法):连起来会糊成一个"帽子",断开反而
 * 读得出是顶上那颗按钮。指针朝右上而不是朝正上 —— 正上会和表冠连成一条竖线。
 */
function IconStopwatchGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="stopwatch" size={size}>
      <Multi
        v={
          <>
            <path d="M6.5 1.5h3" />
            <circle cx="8" cy="9.5" r="5" />
            <path d="m8 9.5 1.9-1.9" />
          </>
        }
      />
    </Svg>
  )
}
/**
 * 待办上的**图章**(插件用 `ctx.tasks.mirrorTags.stamps` 声明哪枚标签画成它,见 shared/task-stamps.ts)——
 * 带底座的投影屏 + 屏上一个勾(2026-07-31 定稿,当时是为一枚会议状态图章画的,用户在 13px 真实尺寸的
 * 对比纸上从六个候选里选的;核心只有这一枚图形,插件只给字)。
 *
 * 投影屏是会议室里**唯一一眼认得出的东西** —— 桌椅在这个尺寸下太抽象、门到处都有。而
 * "宽屏 + 一只脚"的轮廓和完成键、和复选框都不撞。否决理由留着,别再走回头路:
 *  * **方框 + 框内勾**(它的前身) —— 就是一个 checkbox,而这一行左边**紧挨着**完成键,
 *    读者会当成"我是不是已经勾过了";
 *  * **圆 + 勾** —— 那正是"完成"的说法,而盖了这枚图章的会**没有**完成;
 *  * **人 + 勾** —— 读作"人到场了",可这枚图章说的是**房间**确认了,不是谁来了;
 *  * **会议桌 + 四个座位** —— 语义最贴,但五个部件在 13px 下糊成一小片灰(放大好看不算过关);
 *  * **门把手挂牌** —— 挂环直径只有 1.6 像素,缩下去是个脏点;
 *  * 勾冲出方框(想读成"盖了个章")在 13px 上糊成一团;二维码三角 + 勾像四个散点。
 *
 * 用的地方一律配 `--ok` 绿(2026-08-03 用户定;此前是 `--info` 蓝)。同一行左边的完成键也吃
 * `--ok`,但它是**空心圆**、又在标题左侧,和这枚"投影屏 + 勾"的图章分得开。
 *
 * ⚠️ 形状是用户在 13px 的比稿上从六个候选里挑的,**别改形状**;2026-07-31 只把它从 24 网格
 * 搬到 16 网格(尺寸 13→16,否则线永远对不齐像素,见本文件顶部那段)。它与 `IconMonitor`
 * 都是"屏 + 底座",靠**屏里那个勾**和 `--ok` 绿区分 —— 两者出现的地方也从不相邻。
 */
function IconStampGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="stamp" size={size}>
      <Multi
        v={
          <>
            <rect x="1.5" y="2.5" width="13" height="9" rx="1.5" />
            <path d="M8 11.5v2" />
            <path d="M5.5 13.5h5" />
            <path d="m5.7 6.7 1.7 1.7 3.2-3.2" />
          </>
        }
      />
    </Svg>
  )
}
function IconImageGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="image" size={size}>
      <Multi
        v={
          <>
            <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
            <circle cx="5.5" cy="6" r="1" />
            <path d="m14.5 10.5-3.5-3.5-5.5 5.5" />
          </>
        }
      />
    </Svg>
  )
}
function IconLayersGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="layers" size={size}>
      <Multi
        v={
          <>
            <path d="M8 1.5 1.5 5 8 8.5 14.5 5 8 1.5z" />
            <path d="m1.5 9.5 6.5 3.5 6.5-3.5" />
          </>
        }
      />
    </Svg>
  )
}
function IconKeyGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="key" size={size}>
      <Multi
        v={
          <>
            <circle cx="5" cy="11" r="3" />
            <path d="m7.2 8.8 5.3-5.3" />
            <path d="m11.2 2.5 2 2M9.6 4.1l2 2" />
          </>
        }
      />
    </Svg>
  )
}
function IconWarnGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="warn" size={size}>
      <Multi
        v={
          <>
            <path d="M6.9 2.2 1.2 12.4a1.2 1.2 0 0 0 1 1.9h11.6a1.2 1.2 0 0 0 1-1.9L9.1 2.2a1.2 1.2 0 0 0-2.2 0z" />
            <path d="M8 6v3.4" />
            {/* 感叹号那一点:必须是真圆点 —— `h.01` 只有 round 端才画得出来,新壳是 butt 端 */}
            <circle cx="8" cy="11.6" r=".7" fill="currentColor" stroke="none" />
          </>
        }
      />
    </Svg>
  )
}

/**
 * 发布(插件面板的标签图标,2026-12-29)—— 竖直升空的火箭。
 *
 * 斜飞的三版也画过:放大了更有动感,缩到 16px 时左下角的尾翼和尾焰挤成一团。竖着的机身和尾翼
 * 直边都落在 .5 上。整枚以 8.5 为中心,同 `IconBell`。
 */
function IconRocketGlyph({ size = 16 }: { size?: number }) {
  return (
    <Svg glyph="rocket" size={size}>
      <Multi
        v={
          <>
            <path d="M5.5 10.5v-4c0-2.2 1-4 3-5.3 2 1.3 3 3.1 3 5.3v4z" />
            <circle cx="8.5" cy="6" r="1.3" />
            <path d="M5.5 7.5l-2 2v3l2-2M11.5 7.5l2 2v3l-2-2" />
            <path d="M7.2 12.5c0 1 .5 1.7 1.3 2.5.8-.8 1.3-1.5 1.3-2.5" />
          </>
        }
      />
    </Svg>
  )
}

export {
  IconSunGlyph, IconMemoryGlyph, IconCodeGlyph, IconDocGlyph, IconGlobeGlyph, IconClockGlyph,
  IconStopwatchGlyph, IconStampGlyph, IconImageGlyph, IconLayersGlyph, IconKeyGlyph, IconWarnGlyph,
  IconRocketGlyph
}
