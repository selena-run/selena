// 对话流的层级与几何 —— 把「比稿页上是这样」和「真实应用里是这样」放到同一把尺子下。
//
// 四组:
//   ① A3「展开全部」的让位:clip 高 214 + 外层 padding 26 = 卡片总高 240,而**最后一行完整**。
//      判据不是"数字对不对"(那 lint 已经管了),是**渲染出来的**:footer 那条渐变在 58% 处
//      就已经完全不透明 ⇒ 底部约 42% 是实心带,要量它压没压到字。
//   ② B3 节点分层:正文那颗 = --accent(实色),工具那颗 = --muted 35%(不再是绿)。
//   ③ 工具日志退档:说明/代码/IN-OUT 三层字色各退一档,而正文字色**一个像素都没动**。
//   ④「记忆」那枚标签和它旁边那根横条**垂直居中对齐**(用户报的第 4 条)。
//
// 事件是**合成**的(harness 的 pushAgentEvent,主进程本来就是这么推的),零 token、不碰网络。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-layer-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, pushAgentEvent, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const SHOTS = join(process.cwd(), 'e2e', 'shots')
const P = projects()
const RUN = 't1'

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: RUN, title: '对话 1', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: RUN,
    }
  },
  dpr: 2
})
await sleep(400)

// ── 造一段真实形状的时间线:工具卡(长输出,必被裁)→ 助手正文 → 工具卡 ──────────
const LONG = Array.from({ length: 40 }, (_, i) => `config/module-${String(i).padStart(2, '0')}.json:${i + 3}:  "token": "ghp_***"`).join('\n')

// ⚠️ 一个工具行要 **start + done 一对**:start 带 label/argSummary(表头那一行),done 带 output
//    (IN/OUT 那张卡)。只推 done 的话时间线上什么都不出现 —— 第一版就是这么白等了一轮。
//    正文那一支的 kind 是 **`assistant-text`**,不是 `text`。
const tool = async (toolUseId, tool, label, argSummary, output) => {
  await pushAgentEvent(app, { kind: 'tool', runId: RUN, toolUseId, tool, status: 'start', label, argSummary })
  await pushAgentEvent(app, { kind: 'tool', runId: RUN, toolUseId, tool, status: 'done', label, output })
}

await tool('probe-t1', 'Bash', 'Grep', '凭据关键字 · 全仓', LONG)
await pushAgentEvent(app, {
  kind: 'assistant-text',
  runId: RUN,
  text: '历史里只有 cfg.json 含真凭据,docs/setup.md 那两处是占位符。要清的是 14 和 21 两行,其余不用动。'
})
await tool('probe-t2', 'Read', 'Read', 'config/cfg.json', '{ "host": "10.0.3.11", "port": 5432 }')
await sleep(700)

const px = (v) => Math.round(parseFloat(v) * 100) / 100

// ── ① A3 ────────────────────────────────────────────────────────────────────
group('① A3 ·「展开全部」的让位(渲染出来的,不是算的)')

const clipGeom = await page.evaluate(() => {
  const body = document.querySelector('.toolbody.is-clipped')
  if (!body) return { missing: true }
  const clip = body.querySelector('.toolbody__clip')
  const line = clip.querySelector('pre, .diffcard__body')
  const cs = getComputedStyle(line)
  const lh = parseFloat(cs.lineHeight)
  const offset = line.getBoundingClientRect().top - clip.getBoundingClientRect().top + parseFloat(cs.paddingTop)
  const label = body.querySelector('.toolbody__more-label')
  const lb = label.getBoundingClientRect()
  return {
    bodyH: body.getBoundingClientRect().height,
    clipH: clip.getBoundingClientRect().height,
    pad: parseFloat(getComputedStyle(body).paddingBottom),
    clipPad: getComputedStyle(clip).paddingBottom,
    cssMax: 214, // CSS 里的兜底值;实际用的是 JS 吸附后的行内值
    lh,
    offset,
    labelH: lb.height,
    labelLines: label.getBoundingClientRect().height < 32 ? 1 : 2,
    solidTop: lb.bottom - lb.height * 0.42
  }
})

await check('C1', '★ clip 的下边缘落在**整数行**上 —— 不露半行', () => {
  ok(!clipGeom.missing, '没有被裁的工具卡 —— 合成的长输出没进时间线,后面几条会是假绿')
  const g = clipGeom
  const lines = (g.clipH - g.offset) / g.lh
  console.log(
    `      \x1b[2mclip ${px(g.clipH)} = 首行偏移 ${px(g.offset)} + ${px(lines)} × 行高 ${px(g.lh)}` +
      ` · 外层 ${px(g.bodyH)}(让位 ${px(g.pad)})\x1b[0m`
  )
  eq(g.clipPad, '0px', 'clip 自己**不许**有 padding-bottom(那是 no-op,裁剪边是 padding box)')
  // 这一条就是用户报的那件事:固定 214px 会在任意位置切断,最后一行露出上半截。
  // ASCII 没有下伸笔画时切在基线以下看不出来(比稿页那一列的最后一行也被切了 33%,只是看不见),
  // 而**汉字填满整个字身框**,同样的切法就是明明白白半个字 —— 这个应用的工具输出里中文很多。
  ok(
    Math.abs(lines - Math.round(lines)) <= 0.02,
    `clip 装了 ${px(lines)} 行 —— 小数部分就是露出来的那半行(应吸附到整数)`
  )
  // 吸附只许**往小**收,不许把卡片撑大。
  ok(g.clipH <= g.cssMax + 0.5, `吸附后的 clip ${px(g.clipH)} 超过了上限 ${g.cssMax}`)
  ok(g.clipH >= g.cssMax - g.lh, `吸附收得太多:${px(g.clipH)}(上限 ${g.cssMax},行高 ${px(g.lh)})`)
})

await check('C1b', '「展开全部」与箭头同一行、垂直对齐,且箭头是 SVG 不是字符', async () => {
  const g = clipGeom
  const a = await page.evaluate(() => {
    const t = document.querySelector('.toolbody__more-text').getBoundingClientRect()
    const c = document.querySelector('.toolbody__more-chevron')
    const cb = c.getBoundingClientRect()
    return {
      tag: c.tagName.toLowerCase(),
      viewBox: c.getAttribute('viewBox'),
      size: [c.getAttribute('width'), c.getAttribute('height')].join('×'),
      marginTop: getComputedStyle(c).marginTop,
      textMid: (t.top + t.bottom) / 2,
      chevMid: (cb.top + cb.bottom) / 2
    }
  })
  console.log(
    `      \x1b[2mfooter 高 ${px(g.labelH)} · 箭头 <${a.tag}> ${a.size} viewBox="${a.viewBox}"` +
      ` · 中心差 ${px(a.chevMid - a.textMid)}px\x1b[0m`
  )
  // 竖排那一版(chevron 单独占第二行 + 负 margin 拉回来)把 footer 从 29 顶到 34 ——
  // 那 5px 全是从内容那边挤出来的。比稿页量到 29.05。
  ok(g.labelH <= 31, `footer 高 ${px(g.labelH)} —— 超过 31 说明 chevron 又掉到第二行了`)
  // ⚠️ 必须是 **SVG**,不能退回 `⌄` 那个字符:文本字形的墨迹落在字身框哪儿由字体决定 ——
  //    实测 `⌄` 的墨迹比同行汉字低约 4.5px,而两者的**盒**中心只差 0.5px,所以 flex 的
  //    align-items: center 帮不上忙,只能靠一个 magic 负 margin 去掰,而那个数换字体栈就废。
  eq(a.tag, 'svg', '箭头退回文本字形了 —— 那样对齐就得靠 magic 负 margin,换字体即失效')
  eq(a.viewBox, '0 0 12 12', 'viewBox 必须等于渲染尺寸(≠ 就是坐标落分数、永远糊一层)')
  eq(a.marginTop, '0px', 'chevron 又被加上偏移了 —— SVG 几何居中即视觉居中,不需要任何补偿')
  ok(Math.abs(a.chevMid - a.textMid) <= 0.5, `箭头与文字的中心差 ${px(a.chevMid - a.textMid)}px`)
})

await check('C2', '★ footer 是**实底**(没有半透明渐隐),且不压到最后一行的字', async () => {
  const g = await page.evaluate(() => {
    const body = document.querySelector('.toolbody.is-clipped')
    const clip = body.querySelector('.toolbody__clip')
    const label = body.querySelector('.toolbody__more-label')
    const lb = label.getBoundingClientRect()
    const cs = getComputedStyle(label)
    const pre = [...clip.querySelectorAll('pre')].pop()
    const pcs = getComputedStyle(pre)
    const lineH = parseFloat(pcs.lineHeight)
    const fontSize = parseFloat(pcs.fontSize)
    const preTop = pre.getBoundingClientRect().top + parseFloat(pcs.paddingTop)
    const clipBottom = clip.getBoundingClientRect().bottom
    const nLines = Math.round((clipBottom - preTop) / lineH)
    const lastLineBottom = preTop + nLines * lineH
    return {
      labelH: lb.height,
      labelTop: lb.top,
      bg: cs.backgroundImage,
      bgColor: cs.backgroundColor,
      lastLineBottom,
      lineH,
      // 那一行的**墨迹**底缘 ≈ 行框底 − 行间距的一半(line-height 比字号多出来的那部分)
      lastInkBottom: lastLineBottom - (lineH - fontSize) / 2
    }
  })
  console.log(
    `      \x1b[2mfooter 高 ${px(g.labelH)} · 底色 ${g.bgColor} · footer 上沿 y=${px(g.labelTop)}` +
      ` · 最后一整行框底 y=${px(g.lastLineBottom)} / 墨迹底 y=${px(g.lastInkBottom)}\x1b[0m`
  )
  // ① 不许再有渐变。用户的原话:「去掉那个半透明效果 / 更清爽一些」——
  //    半透明层盖在文字上,读起来是"脏",不是"还有更多"。
  eq(g.bg, 'none', 'footer 又变成渐变了(应该是实底)')
  ok(g.bgColor !== 'rgba(0, 0, 0, 0)', `footer 没有实底色:${g.bgColor}`)
  // ② 实底之后判据变严:它**一个字都不许盖**。允许压住行框底部的行间距(那里没有墨)。
  ok(
    g.labelTop >= g.lastInkBottom,
    `footer 盖住了最后一行的墨迹 ${px(g.lastInkBottom - g.labelTop)}px`
  )
})

// ── ② B3 节点 ───────────────────────────────────────────────────────────────
group('② B3 · 时间线节点分层')

const nodes = await page.evaluate(() => {
  const pick = (sel) => {
    const el = document.querySelector(sel)
    return el ? getComputedStyle(el).backgroundColor : null
  }
  const probe = document.createElement('span')
  document.body.appendChild(probe)
  const tok = (v) => {
    probe.style.color = v
    return getComputedStyle(probe).color
  }
  const out = {
    prose: pick('.tl:not(.tl--tool):not(.tl--result):not(.tl--meta):not(.tl--thinking) > .tl__node'),
    tool: pick('.tl--tool > .tl__node'),
    accent: tok('var(--accent)'),
    ok: tok('var(--ok)')
  }
  probe.remove()
  return out
})

await check('C3', '正文那颗 = --accent 实色', () => {
  ok(nodes.prose, '找不到正文那颗节点')
  console.log(`      \x1b[2m正文 ${nodes.prose} · --accent ${nodes.accent}\x1b[0m`)
  eq(nodes.prose, nodes.accent, '正文节点色')
})

await check('C4', '工具那颗更淡,而且**不再是绿**', () => {
  ok(nodes.tool, '找不到工具那颗节点')
  console.log(`      \x1b[2m工具 ${nodes.tool} · --ok ${nodes.ok}\x1b[0m`)
  ok(nodes.tool !== nodes.ok, '工具节点还是满色的 --ok —— 那会比正文那颗更抢眼')
  // 半透明 ⇒ alpha < 1。⚠️ 别只认 `rgba(…)`:现代 Chromium 把 `color-mix()` 的计算值序列化成
  // `color(srgb 0.42 0.45 0.5 / 0.35)`(通道是 0–1)—— 只写 rgba 的正则会假红(踩过)。
  const alpha = /\/\s*([\d.]+)\s*\)$/.exec(nodes.tool)?.[1] ?? /rgba\([^)]*,\s*([\d.]+)\)$/.exec(nodes.tool)?.[1]
  ok(alpha !== undefined && Number(alpha) < 1, `工具节点不是半透明:${nodes.tool}`)
})

// ── ③ 工具日志退档 ──────────────────────────────────────────────────────────
group('③ 工具日志退一档,正文一个像素都没动')

await check('C5', '说明 / 代码 / IN-OUT 三层字色各退一档,正文仍是 --text', async () => {
  const c = await page.evaluate(() => {
    const g = (sel, p = 'color') => {
      const el = document.querySelector(sel)
      return el ? getComputedStyle(el)[p] : null
    }
    const probe = document.createElement('span')
    document.body.appendChild(probe)
    probe.style.color = 'var(--text)'
    const text = getComputedStyle(probe).color
    probe.style.color = 'var(--muted)'
    const muted = getComputedStyle(probe).color
    probe.remove()
    return {
      head: g('.toolitem__head'),
      pre: g('.toolio__pre'),
      tag: g('.toolio__tag'),
      prose: g('.tl .msg--assistant'),
      indent: g('.tl--tool > .tl__body', 'paddingLeft'),
      proseIndent: g('.tl:not(.tl--tool):not(.tl--result) > .tl__body', 'paddingLeft'),
      text,
      muted
    }
  })
  console.log(`      \x1b[2m说明 ${c.head} · 代码 ${c.pre} · IN/OUT ${c.tag}\x1b[0m`)
  console.log(`      \x1b[2m正文 ${c.prose}(--text ${c.text}) · 工具缩进 ${c.indent} / 正文缩进 ${c.proseIndent}\x1b[0m`)
  eq(c.head, c.muted, '工具说明字色')
  eq(c.pre, c.muted, '代码字色')
  ok(c.tag !== c.muted, 'IN/OUT 应该比 --muted 再退一档')
  eq(c.prose, c.text, '★ 正文字色必须仍是 --text —— 层级靠压配角拿,不是靠动主角')
  eq(c.indent, '12px', '工具行的缩进')
  eq(c.proseIndent, '0px', '★ 正文必须是全屏唯一齐左的那个')
})

// ── ④ 记忆标签的垂直对齐 ────────────────────────────────────────────────────
group('④「记忆」标签与横条垂直居中')

await check('C6', '标签比横条中心低 1px(刻意的光学补偿),百分比与横条齐', async () => {
  const g = await page.evaluate(() => {
    const one = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, mid: (r.top + r.bottom) / 2, h: r.height }
    }
    return { lbl: one('.ctxgauge__lbl'), bar: one('.ctxgauge__bar'), pct: one('.ctxgauge__pct') }
  })
  ok(g.lbl && g.bar, '找不到「记忆」标签或横条')
  console.log(
    `      \x1b[2m记忆 中心 ${px(g.lbl.mid)}(高 ${px(g.lbl.h)}) · 横条 中心 ${px(g.bar.mid)}(高 ${px(g.bar.h)})` +
      ` · 百分比 中心 ${px(g.pct.mid)}(高 ${px(g.pct.h)})\x1b[0m`
  )
  // ⚠️ 这里断言的是**意图**,不是"看起来齐":`align-items: center` 已经把两个盒子的中心对上了
  //    (改之前量到 771 / 771,分毫不差),而用户仍然看得出偏 —— 因为 8px 汉字在 line-height: 1
  //    下墨迹不落在内容盒正中。所以 CSS 里刻意加了 `top: 1px` 的光学补偿,这条就钉住那 1px:
  //    有人"顺手把这个奇怪的 1px 删掉",这条会红。
  //    ⚠️ 那 1px 是从 **12 倍放大图**上量的(下面会存一张 `ctxgauge-zoom.png`),不是算式推的。
  //       试过用像素扫描量"墨迹上下界":8px 的 --muted 汉字笔画太细、峰谷差太小,阈值取 20% 会
  //       把抗锯齿余晖算进去(量出 19.5px 高的墨迹,而标签只有 8px),取 50% 也没救回来。
  //       与其留一条自己都不信的数字断言,不如把补偿值写死 + 存一张放大图给人眼复核。
  ok(
    Math.abs(g.lbl.mid - g.bar.mid - 1) <= 0.3,
    `标签盒中心应比横条中心低 1px(光学补偿):实际差 ${px(g.lbl.mid - g.bar.mid)}px`
  )
  ok(Math.abs(g.pct.mid - g.bar.mid) <= 1.2, `百分比盒中心 ${px(g.pct.mid)} vs 横条盒中心 ${px(g.bar.mid)}`)
})

// 存一张 12 倍放大图,那 1px 的光学补偿靠它复核(见 C6 里那段说明)。
{
  const r = await page.evaluate(() => {
    const b = document.querySelector('.ctxgauge').getBoundingClientRect()
    return { x: Math.round(b.x) - 4, y: Math.round(b.y) - 4, width: Math.ceil(b.width) + 8, height: Math.ceil(b.height) + 8 }
  })
  const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(rect)
    return img.resize({ width: rect.width * 12, quality: 'best' }).toPNG().toString('base64')
  }, r)
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(SHOTS, 'ctxgauge-zoom.png'), Buffer.from(png, 'base64'))
}

// ── 存图 ────────────────────────────────────────────────────────────────────
mkdirSync(SHOTS, { recursive: true })
for (const theme of ['light', 'dark']) {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t)
    // 关毛玻璃:后台窗口背后没有桌面,vibrancy 会退化成一块中性灰(见 titlebar 探针那段注释)。
    document.documentElement.setAttribute('data-platform', 'linux')
  }, theme)
  await sleep(250)
  const rect = await page.evaluate(() => {
    const r = document.querySelector('.chat__body').getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(Math.min(r.width, 760)), height: Math.round(Math.min(r.height, 620)) }
  })
  const png = await app.evaluate(async ({ BrowserWindow }, r) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(r)
    return img.toPNG().toString('base64')
  }, rect)
  writeFileSync(join(SHOTS, `chat-layer-${theme}.png`), Buffer.from(png, 'base64'))
}
console.log(`\n放大图:${SHOTS}/chat-layer-{light,dark}.png`)

await app.close()
process.exit(report() ? 0 : 1)
