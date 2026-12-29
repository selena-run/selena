// 工具详情弹窗(Bash / MCP 的 io 变体)· 「原文 / 渲染」+ IN/OUT 分开 —— 零 token。
//
// 比稿。判别规则与真实会话分布见 md-detect.ts。
//
// 种三张卡(都长到会出「展开全部」):
//   md   —— 用户报的那条:awk 读 .md、失败、OUT 是表格+粗体+列表 → strong,默认渲染
//   weak —— 跑脚本吐出标题+列表 → weak,有切换、默认原文
//   none —— ls -la → 没有切换,只有原文
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tool-detail-md-probe.mjs
import { rmSync } from 'node:fs'
import { launchApp, api, check, group, report, eq, ok, has, lacks, settleAnimations, sleep, shot } from './harness.mjs'
import { defaultSeed, skinNamed } from './seeds.mjs'

const MD_CMD =
  "cd /Users/x/Orbit; f=docs/ingestion/config-risk-notes.md; awk 'NR>=2549 && NR<=2700' $f | awk 'NR==1 || !/^### /{print; next} {exit}' | tail -40"
// ⚠️ 标题里那个是全角空格 U+3000(源码里写成 \u3000 转义 —— 字面字符会被 no-irregular-whitespace 拦):Monaco 的 invisibleCharacters 会把它框黄,TD3 钉它。
const MD = `## D\u3000数据与中间件

| 范围 | 数量 |
| --- | --- |
| 不同的阿里云 AK（\`LTAI…\`） | 5 个，涉及 kafka-admin、gateway |
| 不同的腾讯云 SecretId（\`AKID…\`） | 8 个，涉及 dify / langfuse、gateway |
| 含 secret 类关键字的文件 | 59 个；含 \`password=\` 的 34 个 |

**影响**：
- 能读这个仓库的人就拿到了这些 AK 能做的全部事；**从当前版本删掉不等于失效**。
- 13 个 AK 分散在监控、日志、链路等不同用途里。

〔未查〕各 AK 的 RAM / CAM 权限范围（是否是最小权限子账号）；这些 AK 有没有轮换过。`
const WEAK = `# 汇总\n\n${Array.from({ length: 16 }, (_, i) => `- 第 ${i + 1} 项`).join('\n')}`
const LS = ['total 64', ...Array.from({ length: 20 }, (_, i) => `-rw-r--r--  1 u u  ${100 + i} Nov 18 19:0${i % 10} file-${i}.txt`)].join('\n')

let n = 1
const tool = (brief, extra) => ({ id: n++, kind: 'tool', toolUseId: `tu-${brief}`, label: 'Bash', tool: 'Bash', done: true, brief, ...extra })
const log = [
  { id: n++, kind: 'user', text: '探针' },
  tool('md-card', { detail: MD_CMD, output: `Exit code 1\n\n${MD}`, isError: true }),
  tool('weak-card', { detail: './scripts/summary', output: WEAK }),
  tool('none-card', { detail: 'ls -la', output: LS })
]

const C = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      skinId: skinNamed('倒影') ?? 'selena',
      theme: 'dark',
      allowLocationWeather: false,
      tabs: [{ id: 't1', title: '探针', model: '', effort: 'high', mode: 'edit', sessionId: null, log }],
      activeTabId: 't1',
      uiMode: 'expert'
    }
  }
})
const page = C.page
await page.setViewportSize({ width: 1500, height: 1000 })
await page.waitForSelector('.toolbody__more', { timeout: 20_000 })
await settleAnimations(page)

const card = (brief) => page.locator('.toolitem', { hasText: brief })
async function open(brief) {
  await card(brief).locator('.toolbody__more').first().click()
  await page.waitForSelector('.tooldetail__panel', { timeout: 10_000 })
  await sleep(700)
}
async function close() {
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tooldetail', { state: 'detached', timeout: 5_000 })
  await sleep(200)
}
const state = () =>
  api(page, () => {
    const q = (s) => document.querySelector(s)
    const seg = [...document.querySelectorAll('.tooldetail__head .segmented__btn')]
    return {
      head: q('.tooldetail__head')?.innerText ?? '',
      seg: seg.map((b) => b.textContent),
      active: seg.find((b) => b.getAttribute('aria-checked') === 'true')?.textContent ?? null,
      inText: q('.tooldetail__in-code')?.innerText ?? null,
      inColored: !!q('.tooldetail__in-code span[class^="mtk"]'),
      tags: [...document.querySelectorAll('.tooldetail__tag')].map((t) => t.textContent),
      monaco: !!q('.tooldetail .monaco-editor'),
      monacoText: q('.tooldetail .monaco-editor .view-lines')?.innerText ?? '',
      unicodeHl: document.querySelectorAll('.tooldetail .unicode-highlight').length,
      mdTable: !!q('.tooldetail__md table'),
      mdText: q('.tooldetail__md')?.innerText ?? ''
    }
  })

group('工具详情弹窗 · 原文 / 渲染')

await check('TD1', 'md 卡:默认「渲染」,表格真渲染出来,Exit code 进了标题栏而不在正文', async () => {
  await open('md-card')
  const s = await state()
  eq(s.seg, ['原文', '渲染'], '切换按钮')
  eq(s.active, '渲染', 'strong 默认档')
  ok(s.mdTable, '渲染档里要有 <table>')
  has(s.head, '失败 · exit 1', '标题栏')
  has(s.head, 'md-card', '标题栏带 brief')
  lacks(s.mdText, 'Exit code', '正文')
  ok(!s.monaco, '渲染档不该挂 Monaco')
  await shot(page, 'tool-detail-md-render')
})

await check('TD2', 'md 卡:IN 单独一块、shell 着色;IN/OUT 两个标签', async () => {
  const s = await state()
  // ⚠️ 先钉 NBSP:colorize 原样输出的空格是 U+00A0,复制进终端命令就坏了(第一趟就红在这儿)。
  ok(!(s.inText ?? '').includes(' '), 'IN 块里不该有不换行空格(复制进终端会坏)')
  has(s.inText ?? '', "awk 'NR>=2549", 'IN 块正文')
  ok(s.inColored, 'IN 块应有 Monaco colorize 的 mtk* 着色 span')
  eq(s.tags, ['IN', 'OUT'], '标签')
})

await check('TD3', 'md 卡:切到「原文」→ Monaco,没有黄框,没有拼接用的横线', async () => {
  await page.locator('.tooldetail__head .segmented__btn', { hasText: '原文' }).click()
  await page.waitForSelector('.tooldetail .monaco-editor .view-lines', { timeout: 10_000 })
  await sleep(800)
  const s = await state()
  eq(s.active, '原文', '当前档')
  ok(s.monaco, '原文档是 Monaco')
  // 对照:这段 OUT 里有全角（）；(ambiguous)和全角空格 U+3000(invisible)—— 以前一屏能框出十几处。
  eq(s.unicodeHl, 0, '.unicode-highlight 个数')
  has(s.monacoText, '范围', 'Monaco 里是 OUT')
  lacks(s.monacoText, '──────────', 'Monaco 正文')
  lacks(s.monacoText, 'Exit code', 'Monaco 正文')
  await shot(page, 'tool-detail-md-raw')
})

await check('TD4', '同一张卡关了再开,保持上次选的「原文」(按卡记)', async () => {
  await close()
  await open('md-card')
  eq((await state()).active, '原文', '重开后的档')
  await close()
})

await check('TD5', 'weak 卡:有切换,但默认「原文」;记忆不串卡', async () => {
  await open('weak-card')
  const s = await state()
  eq(s.seg, ['原文', '渲染'], '切换按钮')
  eq(s.active, '原文', 'weak 默认档')
  ok(s.monaco, '原文档是 Monaco')
  await page.locator('.tooldetail__head .segmented__btn', { hasText: '渲染' }).click()
  await sleep(400)
  ok((await state()).mdText.includes('第 16 项'), '切到渲染后能看到列表')
  await close()
})

await check('TD6', 'none 卡(ls -la):没有切换按钮,只有原文;不是失败也不出 exit 标记', async () => {
  await open('none-card')
  const s = await state()
  eq(s.seg, [], '切换按钮')
  ok(s.monaco, 'Monaco')
  lacks(s.head, 'exit', '标题栏')
  lacks(s.head, '失败', '标题栏')
  await shot(page, 'tool-detail-none')
  await close()
})

await C.app.close().catch(() => {})
rmSync(C.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
