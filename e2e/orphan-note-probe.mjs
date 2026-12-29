// 「这段只有你看得见」—— 一轮断在半路时,留在屏幕上但**没进上下文**的那段正文。
//
// 用户 2026-09-18 报的:断网之后他已经读到的整段回答从屏幕上消失了。根因是 SDK 造的
// `<synthetic>` 报错占位消息走了 `assistant-text`,被 `finalizeStream` 当成"权威版本"把
// 流式气泡整段盖掉(agent-translate.ts 那段注释里有完整现场)。改走 notice 之后正文留住了,
// 但留住之后出现第二个问题:那段话**模型看不见**(它没进 jsonl,而下一轮的上下文是从 jsonl
// 重建的),用户会按错误的前提往下问。于是给它加一行灰字注脚。
//
// 这支验的就是那行注脚 —— 三种气泡摆在同一屏上,**全都扫一遍**:
//   ① 断流的      → 必须有注脚
//   ② 正常收尾的  → 必须没有(标错了和不标一样坏:她明明记得,却被说成不知道)
//   ③ 抢跑后权威版本才到的 → 必须没有(那个标此刻已经不成立,兜底该把它清掉)
//
// ⚠️ 扫的是**所有** `.msg--assistant`,不是"那一个" —— 只挑一个来验会连着几轮假绿
//    (probe-sampling-scope-trap 那条教训)。
//
// 事件是合成的(harness 的 pushAgentEvent,主进程本来就是这么推的),零 token、不碰网络。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/orphan-note-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, pushAgentEvent, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const SHOTS = join(process.cwd(), 'e2e', 'shots')
mkdirSync(SHOTS, { recursive: true })
const P = projects()
const RUN = 't1'

// 和 chat-views.tsx / mobile 的 chat-view.ts 里那句逐字相同(探针不 import 渲染层模块)。
const NOTE = '这段只有你看得见 —— 没进上下文,她不知道自己说过'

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

// ── ① 正常收尾的一段:delta 流完,权威版本按时到 ────────────────────────────────
await pushAgentEvent(app, { kind: 'user', runId: RUN, text: '常用键我希望继承 spacemacs 的' })
await pushAgentEvent(app, { kind: 'assistant-delta', runId: RUN, text: '底子查清了。' })
await pushAgentEvent(app, {
  kind: 'assistant-text',
  runId: RUN,
  text: '底子查清了。结论先说:照搬 30 条里 24 条是空转,因为 Selena 已经把 `p` 前缀才能做到的事变成了默认。'
})

// ── ② 抢跑:气泡被中途来的 notice 抢先封口(于是打了标),而权威版本随后还是到了 ──────
await pushAgentEvent(app, { kind: 'assistant-delta', runId: RUN, text: '再补一句:' })
await pushAgentEvent(app, { kind: 'notice', runId: RUN, level: 'warn', text: '服务正忙(过载)。正在自动重试(第 1/10 次,约 2 秒后)。' })
await pushAgentEvent(app, { kind: 'assistant-text', runId: RUN, text: '再补一句:`p l` 在 spacemacs 里是切项目,绑成"下一个"是把字母的意思拧了。' })

// ── ③ 断流:delta 流到一半,权威版本**永远不来**,只等到一条报错 notice ──────────────
// 这段刻意写成表格 + 列表 —— 最坏那张图:注脚要跟在一段有结构的正文后面,不能读成表格的一行。
await pushAgentEvent(app, { kind: 'user', runId: RUN, text: '再增加一个关闭项目的快捷键' })
await pushAgentEvent(app, {
  kind: 'assistant-delta',
  runId: RUN,
  text: '`SPC l` 是 Layouts Transient State,不是 `SPC p` —— 这点值得拎出来说。\n\n定下来的 `p` 组:\n\n| 键 | 动作 |\n|---|---|\n| `p p` | 切项目 |\n| `p d` | 关闭项目 |\n\n两个待你拍的:\n\n1. 上一个/下一个项目要不要 `p P` / `p N`\n2. `p R`(跨文件替换)先不做\n\n确认那一下,你是想'
})
await pushAgentEvent(app, {
  kind: 'notice',
  runId: RUN,
  level: 'error',
  text: '这一轮说到一半断了(服务端出错了)。上面是断掉之前收到的,可能不完整。说一声「继续」她就接着往下走。'
})

// ── ④ 插话:她还在流,用户先发了下一句 ────────────────────────────────────────
// 2026-09-21 用户在 一条长会话上撞见的(jsonl line 10402-10406):排队那句的气泡
// 插进了时间线,后面的 delta 于是接不上正在流的那条 —— 屏幕上同一段话两份,先那份还挂着
// 注脚,而那段话**进了 jsonl**(stop_reason=end_turn,一个字不缺)。**一句假话**。
await pushAgentEvent(app, { kind: 'user', runId: RUN, text: '那 rta 那几个死 target 呢' })
await pushAgentEvent(app, { kind: 'assistant-delta', runId: RUN, text: '两个 commit 都在本地分支,' })
await pushAgentEvent(app, { kind: 'user', runId: RUN, text: 'pre 那个也没有了' }) // ← 插话,她还在往下写
await pushAgentEvent(app, { kind: 'assistant-delta', runId: RUN, text: '都没 push。' })
await pushAgentEvent(app, { kind: 'assistant-text', runId: RUN, text: '两个 commit 都在本地分支,都没 push。' })
await sleep(900)

// ── 扫全部气泡 ──────────────────────────────────────────────────────────────
group('「只有你看得见」那行注脚')

const scan = await page.evaluate(() => {
  const bubbles = [...document.querySelectorAll('.msg--assistant')]
  return bubbles.map((b) => {
    const n = b.querySelector('.msg__orphan')
    const cs = n ? getComputedStyle(n) : null
    const body = getComputedStyle(b)
    return {
      head: (b.textContent || '').trim().slice(0, 18),
      // 正文全文(去掉注脚那行)—— 验"接上了"要看合起来的那句,只看开头 18 个字看不出断没断。
      text: [...b.childNodes].filter((c) => !(c.classList && (c.classList.contains('msg__orphan') || c.classList.contains('msg__copy')))).map((c) => c.textContent || '').join('').trim(),
      note: n ? (n.textContent || '').trim() : null,
      // 走的是不是 muted 那一档(而不是报错红)—— 连字号一起采。
      color: cs?.color ?? '',
      bodyColor: body.color,
      fontSize: cs ? Math.round(parseFloat(cs.fontSize) * 10) / 10 : 0,
      bodyFontSize: Math.round(parseFloat(body.fontSize) * 10) / 10,
      marginTop: cs ? Math.round(parseFloat(cs.marginTop)) : 0,
      // 注脚必须在正文**之后**(它是注脚,不是开场白)。
      isLastChild: n ? n === [...b.children].filter((c) => !c.classList.contains('msg__copy')).pop() : null
    }
  })
})

await check('O1', '★ 四个气泡,不多不少 —— 少一个后面全是假绿,多一个就是同一段话画了两遍', () => {
  console.log(`      \x1b[2m${scan.map((s, i) => `#${i + 1} ${s.head}… note=${s.note ? '有' : '无'}`).join('\n      ')}\x1b[0m`)
  eq(scan.length, 4, `扫到 ${scan.length} 个 .msg--assistant`)
})

await check('O2', '★ 断流那段有注脚,另外两段一个字都没有', () => {
  const withNote = scan.filter((s) => s.note)
  eq(withNote.length, 1, `有注脚的气泡有 ${withNote.length} 个(该只有断流那一段)`)
  ok(withNote[0].head.startsWith('SPC l'), `挂错气泡了:注脚长在「${withNote[0].head}…」上`)
  eq(withNote[0].note, NOTE, '注脚文案和渲染层对不上')
})

await check('O3', '注脚排在正文之后,且和正文留够间距', () => {
  const s = scan.find((x) => x.note)
  ok(s.isLastChild, '注脚不是气泡里最后一块 —— 它得跟在正文后面,不能插在中间')
  ok(s.marginTop >= 8, `上边距只有 ${s.marginTop}px —— 紧贴正文会被读成正文的最后一行`)
})

await check('O4', '★ 走 muted 那一档,不是报错色;字号比正文小', () => {
  const s = scan.find((x) => x.note)
  console.log(`      \x1b[2m注脚 ${s.color} ${s.fontSize}px · 正文 ${s.bodyColor} ${s.bodyFontSize}px\x1b[0m`)
  // 判据不是"是不是某个具体的值"(那会跟着皮肤走),是**关系**:比正文淡、比正文小。
  ok(s.fontSize < s.bodyFontSize, `注脚 ${s.fontSize}px 不比正文 ${s.bodyFontSize}px 小 —— 它是注脚,不该抢`)
  ok(s.color !== s.bodyColor, '注脚和正文同色 —— 那就分不出这是一句旁白')
  const rgb = (c) => (c.match(/\d+/g) || []).slice(0, 3).map(Number)
  const [r, g, b] = rgb(s.color)
  ok(!(r > 150 && r > g * 1.6 && r > b * 1.6), `注脚是红的(${s.color}) —— 它说的不是"出错了",错误另有 notice 在下面那条`)
})

await check('O5', '★ 插话那段:一条气泡、正文完整、没有注脚(它进了 jsonl)', () => {
  const mine = scan.filter((s) => s.head.startsWith('两个 commit'))
  eq(mine.length, 1, `「两个 commit…」画了 ${mine.length} 遍 —— 插话把流式气泡切断了`)
  eq(mine[0].note, null, '插话那段被标成「只有你看得见」—— 权威版本明明到了,这是一句假话')
  eq(mine[0].text, '两个 commit 都在本地分支,都没 push。', '正文不是权威版本那一整句')
})

// ── 放大图 ──────────────────────────────────────────────────────────────────
for (const theme of ['light', 'dark']) {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t)
    document.documentElement.setAttribute('data-platform', 'linux')
  }, theme)
  await sleep(250)
  const rect = await page.evaluate(() => {
    const r = document.querySelector('.chat__body').getBoundingClientRect()
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(Math.min(r.width, 760)),
      height: Math.round(Math.min(r.height, 700))
    }
  })
  const png = await app.evaluate(async ({ BrowserWindow }, r) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(r)
    return img.toPNG().toString('base64')
  }, rect)
  writeFileSync(join(SHOTS, `orphan-note-${theme}.png`), Buffer.from(png, 'base64'))
}
console.log(`\n放大图:${SHOTS}/orphan-note-{light,dark}.png`)

await app.close()
process.exit(report() ? 0 : 1)
