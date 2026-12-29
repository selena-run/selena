// 本对话文件 —— 会话区右下角那颗 `.sessfiles` 的浮层 + ⌥M f r 那块 helm + ⛁ 浮层底部的出口。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/session-files-probe.mjs`
//
// 守八件事:
//   S1 碰过文件的会话才有那颗钮;纯聊天的标签不画(不是 opacity 0 —— 根本不在 DOM 里)。
//   S2 钮的位置:正上方挨着「回到最新」,两颗不叠;`.jumplatest` 这个选择器仍然只抓到
//      「回到最新」那一颗(别的探针一直这么查,两颗共用一个类名的话它们会抓错人)。
//   S3 点钮开的是**贴着钮的浮层**,不是 helm(2026-11-01 用户拍板:鼠标、键盘两套交互语言
//      不串台):三档按「新建 / 改过 / 读过」的顺序、一个文件只在最高那档出现一次、档内最近
//      的在前、失败的 Read 不算。这几条逐字断言 —— 只验"浮层开了"的话,数据全错也是绿的。
//   S4 ⛁ 浮层底部「整个对话的文件 →」:⛁ 收掉、开的是右下角那块浮层,同样不开 helm。
//   S5 键盘那条 ⌥M f r 仍然开 helm —— 数据和浮层同源,判据照 S3 的 helm 版。
//   S6 浮层里光标停在一行上 ⇒ 浮层左侧出预览卡(2026-11-03 用户要的)。用**盘上真文件**:
//      文本给开头 36 行并照实报总行数、图片画出来且量得到原始像素、二进制和读不到各说各的话;
//      卡贴在浮层左边、和那一行齐平;停不够 250ms 不出;光标离开清单就收。
//      图片卡的宽度贴着图(2026-12-08 用户报:scratchpad 那种一长串目录把卡撑到半屏宽)——
//      图片放在一条很长的目录下,卡宽不能跟着目录走。
//      html 画渲染后的样子(2026-12-08):内联脚本跑了、相对路径的 css 生效了(进 iframe 里量),
//      顺带记一笔开销:出卡到 load 多久、渲染进程多了几个、卡收了之后回没回去。
//   S7 卡的位置按四周实际剩的地方挑(2026-11-03 用户问「是不是钉死在左边」):真改窗口尺寸、
//      真把右侧代码面板打开,每种布局都量 —— 卡整张在窗口里、不压浮层;被窗口高度夹住时
//      少画几行且卡底「前 N 行」和画出来的行数一致(不能切半行还报 36)。截图落 .selena-out/。
//   S8 浮层开着时键盘把人带去别处 ⇒ 浮层收掉(2026-11-03 用户报:点开清单后 ⌥M b s 开草稿纸,
//      清单还浮在草稿纸上面)。开草稿纸、开 helm 各一次 —— 两条都不经过 mousedown。
//   S9 会话跑着时预览卡不被会话区的吸底滚动收掉(2026-12-09 用户报:新回答一到卡就没了)。

import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { deflateSync } from 'zlib'
import { check, eq, launchApp, ok, pushAgentEvent, report, section, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const A = '/proj/src/alpha.ts'
const B = '/proj/src/beta.ts'
const NEW = '/proj/src/fresh.ts'
const GEN = '/proj/gen/out.json'
const BAD = '/proj/src/missing.ts'

let n = 1
const user = (text) => ({ id: n++, kind: 'user', text, rewindUuid: `sf-uuid-${n}` })
const say = (text) => ({ id: n++, kind: 'assistant', text })
const read = (filePath, extra = {}) => ({
  id: n,
  kind: 'tool',
  toolUseId: `sf-tu-${n++}`,
  label: 'Read',
  tool: 'Read',
  done: true,
  fileRef: { filePath },
  ...extra
})
const edit = (filePath, created = false) => ({
  id: n,
  kind: 'tool',
  toolUseId: `sf-tu-${n++}`,
  label: created ? 'Write' : 'Edit',
  tool: created ? 'Write' : 'Edit',
  done: true,
  change: { filePath, ...(created ? { created: true } : {}), hunks: [{ oldText: created ? '' : '旧', newText: '新' }] }
})

// 第 1 轮:读 alpha、读 beta、读一个不存在的(失败)。
// 第 2 轮:改 alpha、新建 fresh;检查点再报 alpha + 一个只有它知道的 out.json。
// 期望:新建 = [fresh];改过 = [out.json, alpha](alpha 先读后改 ⇒ 只在改过;检查点补的
//      out.json 最近);读过 = [beta];missing.ts 哪档都没有。
const LOG_FILES = [
  user('先看看'),
  read(A),
  read(B),
  read(BAD, { isError: true }),
  say('看完了。'),
  user('改吧'),
  edit(A),
  edit(NEW, true),
  { id: n++, kind: 'checkpoint', uuid: 'sf-ck-2', fileCount: 2, files: [A, GEN] },
  say('改好了。')
]
const LOG_CHAT = [user('随便聊聊'), say('好。')]

// S6 的真文件。放系统临时目录 —— 预览走的是绝对路径那支(项目外也读),和真会话里她 Read
// 一个 `~/…` 下的文件是同一条路。
const PEEK_DIR = mkdtempSync(join(tmpdir(), 'selena-peek-'))
const P_TEXT = join(PEEK_DIR, 'long.ts')
const P_PNG = join(PEEK_DIR, 'pic.png')
const P_BIN = join(PEEK_DIR, 'blob.dat')
const P_GONE = join(PEEK_DIR, 'gone.md')
const LONG_DIR = join(
  PEEK_DIR,
  'private-tmp-claude-501-Users-someone-workspace-Orbit',
  '26e38a49-40a3-401f-841b-a9a6a74711e0',
  'scratchpad'
)
mkdirSync(LONG_DIR, { recursive: true })
const P_PNG_LONG = join(LONG_DIR, 'shot.png')
const P_HTML = join(PEEK_DIR, 'mock.html')
writeFileSync(join(PEEK_DIR, 'mock.css'), 'body { margin: 0; background: rgb(12, 34, 56); }\n')
writeFileSync(
  P_HTML,
  '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./mock.css"></head>' +
    '<body><h1 id="t">static</h1><script>document.getElementById("t").textContent = "scripted"</script></body></html>\n'
)
writeFileSync(P_TEXT, Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
writeFileSync(P_BIN, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1, 2, 3]))
writeFileSync(P_PNG, png(40, 30))
writeFileSync(P_PNG_LONG, png(300, 200))
/** 一张 w×h 的纯色 PNG(RGB,无滤波)。量 naturalWidth/Height 用,内容无所谓。 */
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x5a)])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
const LOG_PEEK = [
  user('看看这几个'),
  read(P_HTML),
  read(P_PNG_LONG),
  read(P_GONE),
  read(P_BIN),
  read(P_PNG),
  read(P_TEXT),
  say('看完了。')
]

const tab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

await section('本对话文件 · 悬浮钮浮层 / ⛁ 出口 / ⌥M f r helm / 悬停预览 / 选位 / 焦点离开就收(S1-S8)', async () => {
  const L = await launchApp({
    noThrottle: true,
    // S5 要按 ⌥M:leader 根键按平台分叉(非 darwin 是 ⌃M),这支跑在 Linux xvfb 里,不开就按不出来。
    macKeys: true,
    seed: {
      ...defaultSeed(),
      'selena-state.json': {
        version: 1,
        tabs: [tab('sf-a', '碰过文件', LOG_FILES), tab('sf-b', '纯聊天', LOG_CHAT), tab('sf-c', '真文件', LOG_PEEK)],
        activeTabId: 'sf-a'
      }
    }
  })
  const { page } = L
  // leader 序列必须走 sendInputEvent(键位路由挂在 before-input-event 上),page.keyboard 到不了。
  const send = (ev) =>
    L.app.evaluate(({ BrowserWindow }, e) => {
      BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
    }, ev)
  const press = async (keyCode, code, modifiers = []) => {
    await send({ type: 'keyDown', keyCode, code, modifiers })
    await send({ type: 'keyUp', keyCode, code, modifiers })
  }
  /** 右下角那块浮层的实况:每档的档名 / 条数 / 行的文件名 / 右端轮次,外加浮层和钮的几何。 */
  const popNow = () =>
    page.evaluate(() => {
      const pop = document.querySelector('.sessfiles__pop')
      const rect = (el) => {
        const r = el.getBoundingClientRect()
        return { l: r.left, r: r.right, t: r.top, b: r.bottom }
      }
      return {
        tiers: pop
          ? [...pop.querySelectorAll('.sessfiles__tier')].map((t) => ({
              head: t.querySelector('.sessfiles__head')?.firstChild?.textContent?.trim() ?? '',
              n: t.querySelector('.sessfiles__n')?.textContent?.trim() ?? '',
              rows: [...t.querySelectorAll('.turnfiles__row .turnfiles__name')].map((m) => (m.textContent ?? '').trim()),
              turns: [...t.querySelectorAll('.turnfiles__row .sessfiles__turn')].map((m) => (m.textContent ?? '').trim())
            }))
          : [],
        box: pop ? rect(pop) : null,
        btn: rect(document.querySelector('.sessfiles'))
      }
    })
  await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })
  const gotoTab = async (i) => {
    await page.click(`.pane--chat .tabbar .tab >> nth=${i} >> .tab__title`)
    await page.waitForTimeout(400)
  }
  /** helm 的实况:每个源一组,组名 + 行的主文本(文件名)。 */
  const helmNow = () =>
    page.evaluate(() => ({
      open: Boolean(document.querySelector('.helm')),
      prompt: document.querySelector('.helm__prompt')?.textContent ?? '',
      groups: [...document.querySelectorAll('.helm__group')].map((g) => ({
        title: g.querySelector('.helm__src .nm')?.textContent ?? '',
        rows: [...g.querySelectorAll('.helm__row .helm__main')].map((m) => (m.textContent ?? '').trim()),
        // 「第 N 轮」走的是 fileSource 的 `when` ⇒ 画在右端 key 那一格,不是 meta(meta 是目录)。
        whens: [...g.querySelectorAll('.helm__row .helm__key')].map((m) => (m.textContent ?? '').trim())
      }))
    }))
  // 幂等:上一条用例中途红了没走到收尾,helm 还开着的话会挡住下一条的点击(连锁红)。
  // ⚠️ 等的是「有分组」而不是「有 .helm」:外壳先挂、源的行异步填 —— 只等外壳的话读到的是
  //    空分组,而且红不红看时序(第一趟侥幸全绿,第三趟原样代码红在这上面)。
  const closeHelm = async () => {
    if ((await page.locator('.helm').count()) === 0) return
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.helm').count()) === 0, { label: 'helm 收起' })
  }

  await check('S1', '碰过文件的会话才有那颗钮,纯聊天的标签整颗不在 DOM 里', async () => {
    eq(await page.locator('.sessfiles').count(), 1, '碰过文件的标签:钮在')
    const title = await page.locator('.sessfiles').getAttribute('title')
    ok(title.includes('新建 1') && title.includes('改过 2') && title.includes('读过 1'), `title 里的三档条数(现在是「${title}」)`)
    await gotoTab(1)
    try {
      eq(await page.locator('.sessfiles').count(), 0, '纯聊天的标签:钮不在')
    } finally {
      // 红在上面那句时也要切回来 —— 否则后面几条全停在纯聊天标签上连锁红(变异验证时踩过)。
      await gotoTab(0)
    }
    eq(await page.locator('.sessfiles').count(), 1, '切回来:钮又在')
  })

  await check('S2', '钮挨在「回到最新」正上方、两颗不叠;`.jumplatest` 只抓到「回到最新」', async () => {
    const g = await page.evaluate(() => {
      const j = document.querySelectorAll('.jumplatest')
      const s = document.querySelector('.sessfiles').getBoundingClientRect()
      const jr = j[0].getBoundingClientRect()
      return {
        jCount: j.length,
        jIsSess: j[0].classList.contains('sessfiles'),
        s: { l: s.left, r: s.right, t: s.top, b: s.bottom },
        j: { l: jr.left, r: jr.right, t: jr.top, b: jr.bottom }
      }
    })
    eq(g.jCount, 1, '`.jumplatest` 只有一个')
    ok(!g.jIsSess, '`.jumplatest` 抓到的不是文件钮')
    // 「回到最新」常态是隐着的(滚到底时),但它占的那块几何照样在 —— 拿它当参照。
    ok(Math.abs(g.s.l - g.j.l) < 1 && Math.abs(g.s.r - g.j.r) < 1, `左右对齐(文件钮 ${g.s.l}~${g.s.r},回到最新 ${g.j.l}~${g.j.r})`)
    ok(g.s.b <= g.j.t, `文件钮在上、不叠(文件钮底 ${g.s.b},回到最新顶 ${g.j.t})`)
    ok(g.j.t - g.s.b < 16, `挨着 —— 间隙 ${g.j.t - g.s.b}px`)
  })

  await check('S3', '点钮开**贴着钮的浮层**(不是 helm):三档顺序、一文件一档、档内最近在前、失败的 Read 不算', async () => {
    await closeHelm()
    await page.locator('.sessfiles').click()
    // 等的是 placed 而不是"有节点":AnchoredPopover 先画在屏外(-9999)量尺寸再落位,
    // 再多等一段让 0.12s 的入场位移播完 —— 不然几何读到的是半路上的位置。
    await until(async () => (await page.locator('.sessfiles__pop[data-anchored="placed"]').count()) === 1, { label: '浮层落位' })
    await sleep(300)
    const p = await popNow()
    eq(await page.locator('.helm').count(), 0, '鼠标点钮不开 helm(两套交互语言不串台)')
    eq(p.tiers.map((t) => t.head).join(','), '新建,改过,读过', '三档的顺序')
    eq(p.tiers.map((t) => t.n).join(','), '1,2,1', '档名旁的条数')
    eq(p.tiers[0].rows.join(','), 'fresh.ts', '新建')
    eq(p.tiers[1].rows.join(','), 'out.json,alpha.ts', '改过:检查点补的 out.json 最近;alpha 先读后改只在这一档')
    eq(p.tiers[2].rows.join(','), 'beta.ts', '读过:alpha 不重复出现,失败的 missing.ts 不出现')
    eq(p.tiers[2].turns.join(','), '第 1 轮', '读过那档标的是第 1 轮')
    eq(p.tiers[1].turns.join(','), '第 2 轮,第 2 轮', '改过那档都是第 2 轮(alpha 第 1 轮读过,但最后一次碰是第 2 轮)')
    // 贴着钮:钮在右下角 ⇒ 浮层往上、往左展开(align right),右缘与钮右缘对齐,底边在钮上方。
    ok(Math.abs(p.box.r - p.btn.r) < 1, `浮层右缘对齐钮右缘(浮层 ${p.box.r},钮 ${p.btn.r})`)
    ok(p.box.b <= p.btn.t && p.btn.t - p.box.b < 16, `浮层贴在钮正上方(浮层底 ${p.box.b},钮顶 ${p.btn.t})`)
    eq(await page.locator('.sessfiles').getAttribute('aria-expanded'), 'true', '钮报告展开')
    // 再点一下钮 = 收起(AnchoredPopover 豁免锚点,toggle 归钮自己)。
    await page.locator('.sessfiles').click()
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: '再点钮收起' })
    // Esc 也收(走取消链)。
    await page.locator('.sessfiles').click()
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 1, { label: '再开' })
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: 'Esc 收起' })
  })

  await check('S4', '⛁ 浮层底部「整个对话的文件 →」:⛁ 收掉、开的是右下角那块浮层(不是 helm)', async () => {
    // ⛁ 挂在会话导航条上,导航条只在提问滚出顶上之后才出现 —— 这段会话很短,先把滚动区撑高
    // 再滚到第 2 轮的提问上。
    await closeHelm()
    await page.evaluate(() => {
      const body = document.querySelector('.chat__body')
      const pad = document.createElement('div')
      pad.style.height = '3000px'
      pad.dataset.e2ePad = '1'
      body.querySelector('.chat__log[data-focus-region="chat"]').appendChild(pad)
      const secs = body.querySelectorAll('.chat__log[data-focus-region="chat"] > .chat__section')
      secs[secs.length - 1].scrollIntoView({ block: 'start' })
    })
    await until(async () => (await page.locator('.turnhud__files').count()) === 1, { label: '⛁ 出现' })
    await page.locator('.turnhud__files').click()
    await until(async () => (await page.locator('.turnhud__pop .turnfiles__all').count()) === 1, { label: '浮层里有出口' })
    eq((await page.locator('.turnhud__pop .turnfiles__all').textContent()).trim(), '整个对话的文件 →', '出口文案')
    await page.locator('.turnhud__pop .turnfiles__all').click()
    await until(async () => (await popNow()).tiers.length > 0, { label: '右下角浮层打开' })
    eq(await page.locator('.turnhud__pop').count(), 0, '⛁ 浮层收掉了')
    eq(await page.locator('.helm').count(), 0, '没开 helm')
    eq((await popNow()).tiers.map((t) => t.head).join(','), '新建,改过,读过', '同样三档')
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: 'Esc 收起' })
  })

  await check('S5', '键盘那条 ⌥M f r 仍开 helm(不开浮层)', async () => {
    await press('m', 'KeyM', ['alt'])
    await sleep(220)
    await press('f', 'KeyF')
    await sleep(150)
    await press('r', 'KeyR')
    await until(async () => (await helmNow()).groups.length > 0, { label: 'helm 打开且行已填进来' })
    const h = await helmNow()
    eq(h.prompt, '本对话文件', 'helm 的名字')
    eq(h.groups.map((g) => g.title).join(','), '新建,改过,读过', '三档')
    eq(h.groups[1].whens.join(','), '第 2 轮,第 2 轮', '「第 N 轮」画在 key 那一格')
    eq(await page.locator('.sessfiles__pop').count(), 0, '键盘那条不开浮层')
    await closeHelm()
  })

  await check('S6', '光标停在行上 ⇒ 浮层左侧出预览卡:文本 / 图片 / 二进制 / 读不到各一种', async () => {
    await closeHelm()
    await gotoTab(2)
    try {
      await page.locator('.sessfiles').click()
      await until(async () => (await page.locator('.sessfiles__pop[data-anchored="placed"]').count()) === 1, { label: '浮层落位' })
      await sleep(300)
      const row = (name) => page.locator('.sessfiles__pop .turnfiles__row', { hasText: name })
      /** 停在某一行上,等那一行的卡落位(left 不再是屏外的 -9999),读出卡的实况。 */
      const peekAt = async (name, path) => {
        await row(name).hover()
        await until(
          async () =>
            page.evaluate((p) => {
              const c = document.querySelector('.filepeek')
              return Boolean(c && c.dataset.peekPath === p && c.getBoundingClientRect().left > -1000 && !c.textContent.includes('读取中'))
            }, path),
          { label: `${name} 的卡落位且内容到货` }
        )
        return page.evaluate(() => {
          const c = document.querySelector('.filepeek')
          const r = c.getBoundingClientRect()
          const img = c.querySelector('.filepeek__img')
          return {
            name: c.querySelector('.filepeek__name')?.textContent ?? '',
            meta: c.querySelector('.filepeek__meta')?.textContent ?? '',
            lines: (c.querySelector('.filepeek__text')?.textContent ?? '').split('\n'),
            more: c.querySelector('.filepeek__more')?.textContent ?? '',
            note: c.querySelector('.filepeek__note')?.textContent ?? '',
            img: img ? { w: img.naturalWidth, h: img.naturalHeight, complete: img.complete } : null,
            box: { l: r.left, r: r.right, t: r.top, b: r.bottom }
          }
        })
      }

      // 停不够就不出:扫过清单时不该每行闪一张。
      await row('long.ts').hover()
      await sleep(60)
      eq(await page.locator('.filepeek').count(), 0, '停 60ms 还没有卡(延迟 250ms)')

      const t = await peekAt('long.ts', P_TEXT)
      eq(t.name, 'long.ts', '卡头文件名')
      eq(t.lines.length, 36, '文本给开头 36 行')
      eq(t.lines[0], 'line 1', '从第一行开始')
      eq(t.lines[35], 'line 36', '到第 36 行为止')
      eq(t.more.replace(/\s+/g, ' ').trim(), '前 36 行 · 共 50 行', '照实报总行数(末尾换行不算一行)')
      ok(/B$/.test(t.meta), `卡头右端是大小(现在是「${t.meta}」)`)
      const g = await page.evaluate(() => {
        const pop = document.querySelector('.sessfiles__pop').getBoundingClientRect()
        const rows = [...document.querySelectorAll('.sessfiles__pop .turnfiles__row')]
        const r = rows.find((x) => x.textContent.includes('long.ts')).getBoundingClientRect()
        return { popL: pop.left, rowT: r.top }
      })
      ok(t.box.r <= g.popL && g.popL - t.box.r < 16, `卡贴在浮层左边(卡右 ${t.box.r},浮层左 ${g.popL})`)
      ok(Math.abs(t.box.t - (g.rowT - 8)) < 2 || t.box.b >= (await page.evaluate(() => innerHeight)) - 8, `卡顶和那一行齐平,或被窗口底边顶上去(卡顶 ${t.box.t},行顶 ${g.rowT})`)

      const i = await peekAt('pic.png', P_PNG)
      await until(async () => (await page.evaluate(() => document.querySelector('.filepeek__img')?.naturalWidth ?? 0)) > 0, { label: '图片解码完' })
      const i2 = await page.evaluate(() => {
        const img = document.querySelector('.filepeek__img')
        return { w: img.naturalWidth, h: img.naturalHeight, meta: document.querySelector('.filepeek__meta').textContent }
      })
      eq(i.name, 'pic.png', '换行之后卡跟着换')
      eq(`${i2.w}x${i2.h}`, '40x30', '图片按原样画出来')
      ok(i2.meta.startsWith('40×30 · '), `卡头写像素和大小(现在是「${i2.meta}」)`)

      const b = await peekAt('blob.dat', P_BIN)
      ok(b.note.includes('二进制'), `二进制说二进制(现在是「${b.note}」)`)
      eq(b.lines.join(''), '', '二进制不吐内容')

      const m = await peekAt('gone.md', P_GONE)
      ok(m.note.startsWith('读不到'), `读不到说读不到(现在是「${m.note}」)`)

      // 图片卡贴着图:目录很长也不跟着变宽。图 300×200 不被缩(< 436 / 320),卡宽 = 图宽 + 左右内边距 + 边框。
      await peekAt('shot.png', P_PNG_LONG)
      await until(async () => (await page.evaluate(() => document.querySelector('.filepeek__img')?.naturalWidth ?? 0)) > 0, {
        label: '长目录那张图解码完'
      })
      await sleep(100)
      const fitImg = await page.evaluate(() => {
        const c = document.querySelector('.filepeek')
        const img = c.querySelector('.filepeek__img').getBoundingClientRect()
        const dir = c.querySelector('.filepeek__dir')
        return { card: c.getBoundingClientRect().width, img: img.width, dirClipped: dir.scrollWidth > dir.clientWidth }
      })
      eq(Math.round(fitImg.img), 300, '图按原尺寸画')
      ok(fitImg.card - fitImg.img <= 30, `卡宽贴着图(卡 ${fitImg.card},图 ${fitImg.img})`)
      ok(fitImg.dirClipped, '长目录被省略,而不是把卡撑宽')

      // html:画渲染后的样子。进 iframe 里量 —— 父窗口只看得到"有一枚 iframe",证明不了它画出了东西。
      const renderers = () =>
        L.app.evaluate(({ app }) =>
          app
            .getAppMetrics()
            .filter((x) => x.type === 'Tab' || x.type === 'Renderer')
            .map((x) => Math.round(x.memory.workingSetSize / 1024))
        )
      const before = await renderers()
      const t0 = Date.now()
      const h = await peekAt('mock.html', P_HTML)
      eq(h.note, '', 'html 不再说"不预览"')
      await until(
        async () => page.evaluate(() => document.querySelector('.filepeek__htmlframe')?.style.opacity === '1'),
        { label: 'html 缩略 iframe load 完' }
      )
      const loadMs = Date.now() - t0
      const frame = page.frames().find((f) => f.url().startsWith('selena-preview://'))
      ok(frame, `找得到预览 iframe(现有 frame:${page.frames().map((f) => f.url()).join(' | ')})`)
      const inner = await frame.evaluate(() => ({
        text: document.getElementById('t')?.textContent,
        bg: getComputedStyle(document.body).backgroundColor,
        vw: innerWidth
      }))
      eq(inner.text, 'scripted', '内联脚本跑了')
      eq(inner.bg, 'rgb(12, 34, 56)', '相对路径的 css 生效了')
      eq(inner.vw, 1024, '按 1024 宽的视口排版')
      const geo = await page.evaluate(() => {
        const box = document.querySelector('.filepeek__html').getBoundingClientRect()
        const f = document.querySelector('.filepeek__htmlframe').getBoundingClientRect()
        return { boxW: box.width, boxH: box.height, fW: f.width }
      })
      ok(Math.abs(geo.fW - geo.boxW) < 1.5, `缩放后正好占满框宽(iframe ${geo.fW},框 ${geo.boxW})`)
      ok(geo.boxH <= (geo.boxW * 3) / 4 + 1.5, `框是 4:3 或被卡高夹矮(${geo.boxW}×${geo.boxH})`)
      const during = await renderers()
      await page.screenshot({ path: '.selena-out/filepeek-html.png' })
      console.log(
        `    [开销] 停到 html 行 → 缩略 load 完 ${loadMs}ms(含出卡延迟);渲染进程 RSS(MB)[${before}] → [${during}]`
      )

      // 光标离开清单 ⇒ 卡收掉;浮层本身还在(只有点击才关它)。
      const pop = await page.locator('.sessfiles__pop').boundingBox()
      await page.mouse.move(pop.x - 200, pop.y - 40)
      await until(async () => (await page.locator('.filepeek').count()) === 0, { label: '离开清单卡就收' })
      eq(await page.locator('.sessfiles__pop').count(), 1, '浮层还开着')
      eq(page.frames().filter((f) => f.url().startsWith('selena-preview://')).length, 0, '卡收了,缩略 iframe 跟着拆掉')
      await sleep(1500)
      console.log(`    [开销] 卡收起 1.5s 后渲染进程 RSS(MB)[${await renderers()}]`)
      await page.keyboard.press('Escape')
      await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: 'Esc 收起' })
    } finally {
      await gotoTab(0)
    }
  })

  await check('S7', '卡按四周剩的地方挑位置:全宽 / 矮窗口 / 窄窗口 + 右侧面板,都整张在窗口里、不压浮层', async () => {
    await closeHelm()
    await gotoTab(2)
    const setSize = (w, h) =>
      L.app.evaluate(({ BrowserWindow }, [w, h]) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.setMinimumSize(200, 200)
        win.setSize(w, h)
      }, [w, h])
    const orig = await L.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
    const openPop = async () => {
      if ((await page.locator('.sessfiles__pop').count()) === 0) await page.locator('.sessfiles').click()
      await until(async () => (await page.locator('.sessfiles__pop[data-anchored="placed"]').count()) === 1, { label: '浮层落位' })
      await sleep(300)
    }
    /** 停在 long.ts 上,等卡落位并且「少画几行」那一轮收敛(两次读数一致),读几何。 */
    const measure = async (label) => {
      await page.mouse.move(2, 2)
      await until(async () => (await page.locator('.filepeek').count()) === 0, { label: '先把旧卡收掉' })
      await page.locator('.sessfiles__pop .turnfiles__row', { hasText: 'long.ts' }).hover()
      const read = () =>
        page.evaluate(() => {
          const c = document.querySelector('.filepeek')
          if (!c || c.getBoundingClientRect().left < -1000 || c.textContent.includes('读取中')) return null
          const r = c.getBoundingClientRect()
          const pop = document.querySelector('.sessfiles__pop').getBoundingClientRect()
          const pre = c.querySelector('.filepeek__text')
          const more = c.querySelector('.filepeek__more')
          return {
            side: c.dataset.peekSide,
            card: { l: r.left, r: r.right, t: r.top, b: r.bottom },
            pop: { l: pop.left, r: pop.right, t: pop.top, b: pop.bottom },
            view: { w: innerWidth, h: innerHeight },
            lines: pre ? pre.textContent.split('\n').length : 0,
            more: more ? more.textContent.replace(/\s+/g, ' ').trim() : '',
            moreB: more ? more.getBoundingClientRect().bottom : 0,
            clipped: pre ? pre.scrollHeight > pre.clientHeight + 1 : false
          }
        })
      let prev = null
      await until(
        async () => {
          const cur = await read()
          const same = cur && prev && JSON.stringify(cur) === JSON.stringify(prev)
          prev = cur
          return same
        },
        { label: `${label}:卡落位且行数收敛` }
      )
      await page.screenshot({ path: `.selena-out/filepeek-layout-${label}.png` })
      const g = prev
      const inView = g.card.l >= 0 && g.card.t >= 0 && g.card.r <= g.view.w && g.card.b <= g.view.h
      ok(inView, `${label}:卡整张在窗口里(卡 ${JSON.stringify(g.card)},窗口 ${g.view.w}×${g.view.h})`)
      const overlap = !(g.card.r <= g.pop.l || g.card.l >= g.pop.r || g.card.b <= g.pop.t || g.card.t >= g.pop.b)
      ok(!overlap || g.side === 'over', `${label}:不压浮层(side=${g.side},卡 ${JSON.stringify(g.card)},浮层 ${JSON.stringify(g.pop)})`)
      ok(!g.clipped, `${label}:正文没有被切半行(画了 ${g.lines} 行)`)
      if (g.lines < 50) eq(g.more, `前 ${g.lines} 行 · 共 50 行`, `${label}:卡底的行数和画出来的一致`)
      ok(g.moreB <= g.view.h, `${label}:卡底那行在窗口里`)
      return g
    }
    try {
      await setSize(1400, 900)
      await sleep(400)
      await openPop()
      const full = await measure('full')
      eq(full.side, 'left', '全宽:浮层贴右下,左边大 ⇒ 左侧')
      eq(full.lines, 36, '全宽、窗口够高:36 行全给')

      await page.keyboard.press('Escape')
      await setSize(1400, 520)
      await sleep(400)
      await openPop()
      const short = await measure('short')
      ok(short.lines < 36 && short.lines > 3, `矮窗口:少画几行(现在 ${short.lines} 行)`)

      // 窄窗口 + 右侧代码面板:点一行 = 在右边打开它,会话区被挤到左边。
      await page.keyboard.press('Escape')
      await setSize(900, 800)
      await sleep(400)
      await openPop()
      await page.locator('.sessfiles__pop .turnfiles__row', { hasText: 'long.ts' }).click()
      await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: '点开后浮层收掉' })
      await sleep(800)
      await openPop()
      const split = await measure('split-narrow')
      ok(['left', 'right', 'above', 'below'].includes(split.side), `窄窗口 + 右侧面板:挑了一个不压浮层的方向(side=${split.side})`)
    } finally {
      await page.keyboard.press('Escape')
      await setSize(orig[0], orig[1])
      await sleep(300)
      await gotoTab(0)
    }
  })

  await check('S8', '浮层开着时 ⌥M b s 开草稿纸 / ⌥M f r 开 helm ⇒ 浮层收掉,不盖在新开的东西上', async () => {
    await closeHelm()
    const openPop = async () => {
      await page.locator('.sessfiles').click()
      await until(async () => (await page.locator('.sessfiles__pop[data-anchored="placed"]').count()) === 1, { label: '浮层落位' })
      await sleep(200)
      eq(await page.locator('.sessfiles__pop').count(), 1, '点钮后浮层开着(焦点落在钮上不算"去了别处")')
    }

    await openPop()
    await press('m', 'KeyM', ['alt'])
    await sleep(220)
    await press('b', 'KeyB')
    await sleep(150)
    await press('s', 'KeyS')
    await until(async () => page.evaluate(() => !!document.activeElement?.closest('.scratch')), { label: '草稿纸拿到焦点' })
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: '开草稿纸 ⇒ 浮层收掉' })
    await page.keyboard.press('Escape')
    await until(async () => (await page.locator('.scratch:not(.is-leaving)').count()) === 0, { label: '草稿纸收起' })

    await openPop()
    await press('m', 'KeyM', ['alt'])
    await sleep(220)
    await press('f', 'KeyF')
    await sleep(150)
    await press('r', 'KeyR')
    await until(async () => (await helmNow()).groups.length > 0, { label: 'helm 打开' })
    await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: '开 helm ⇒ 浮层收掉' })
    await closeHelm()
  })

  await check('S9', '会话跑着、会话区吸底滚动时,停着的预览卡不收(只认包着那一行的滚动)', async () => {
    await closeHelm()
    await gotoTab(2)
    try {
      await page.locator('.sessfiles').click()
      await until(async () => (await page.locator('.sessfiles__pop[data-anchored="placed"]').count()) === 1, { label: '浮层落位' })
      await sleep(300)
      await page.locator('.sessfiles__pop .turnfiles__row', { hasText: 'long.ts' }).hover()
      await until(async () => (await page.locator('.filepeek[data-peek-side]').count()) === 1, { label: '卡落位' })
      // 数会话区滚了几下 —— 不滚的话「卡还在」什么也证明不了(修之前就是这一下把卡收掉的)。
      await page.evaluate(() => {
        window.__chatScrolls = 0
        document.querySelector('.chat__body').addEventListener('scroll', () => (window.__chatScrolls += 1))
      })
      for (let i = 0; i < 3; i += 1) {
        await pushAgentEvent(L.app, { kind: 'assistant-text', runId: 'sf-c', text: `新的第 ${i + 1} 段回答。`.repeat(40) })
        await sleep(400)
      }
      const scrolls = await page.evaluate(() => window.__chatScrolls)
      ok(scrolls > 0, `会话区确实滚了(${scrolls} 次)`)
      eq(await page.locator('.filepeek').count(), 1, '卡还在')
      eq(await page.locator('.filepeek').getAttribute('data-peek-path'), P_TEXT, '还是那一行的卡')
      await page.keyboard.press('Escape')
      await until(async () => (await page.locator('.sessfiles__pop').count()) === 0, { label: 'Esc 收起' })
    } finally {
      await gotoTab(0)
    }
  })

  ok(L.cspErrors.length === 0, `CSP 违规:${L.cspErrors.join(' | ')}`)
  await L.app.close()
})
report()
