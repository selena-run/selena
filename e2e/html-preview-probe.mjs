// 编辑器里 selena-preview: 那条管道的专项验收 —— .html / .pdf / 音视频三种载荷。
//
// 为什么非要真跑 —— 这条功能的全部风险都在**单测碰不到的四处运行时**上,而且坏掉的
// 症状高度一致:一块白板,没有报错。
//   ① CSP。iframe 的 src 是自定义 scheme,`default-src 'self'` 会把它整个挡掉;而
//      **必须用打包产物测**(harness 会强制 out/ 新鲜):dev 那份 meta 是宽松的,
//      内联脚本在 dev 下照跑,只有生产的 `script-src 'self'` 才验得到"文档没有继承
//      嵌入方的策略"这件事 —— 而这正是当初不用 srcdoc、改注册一个真 scheme 的全部理由。
//      音视频走的是**另一条指令**(media-src,不是 frame-src),漏一条同样只在打包版才现形。
//   ② protocol.handle + `standard: true`。少了 standard,相对路径 `./style.css` 解析不出来。
//   ③ 闸门。allowedRoots 是在渲染层要 URL 的那一刻才登记的;登记漏了 = 主文档 403。
//   ④ PDF 那两个开关:`webPreferences.plugins` 和「iframe 不带 sandbox」。缺任一个,
//      Chromium 内建阅读器(PDFium)一声不响地什么都不画(P8/P9 就是钉这两个的)。
//
// 跑法:node e2e/html-preview-probe.mjs

import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, shot, skip, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

group('预览管道(selena-preview:):html / pdf / 音视频')

// ── 种一个只有三个文件的项目 ──────────────────────────────────────────────────
const base = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-htmlprev-')))
const dir = join(base, 'site')
mkdirSync(dir, { recursive: true })
mkdirSync(join(dir, 'assets'))
const PAGE = (marker) => `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8" /><link rel="stylesheet" href="./assets/style.css" /></head>
  <body>
    <h1 id="box">${marker}</h1>
    <p id="ran">脚本没跑</p>
    <script>
      document.getElementById('ran').textContent = 'SCRIPT-RAN'
    </script>
  </body>
</html>
`
writeFileSync(join(dir, 'page.html'), PAGE('MARKER-ONE'))
// 相对路径的样例。颜色挑一个没人会碰巧默认成的值。
writeFileSync(join(dir, 'assets', 'style.css'), '#box { color: rgb(0, 128, 0); }\n')
writeFileSync(join(dir, 'plain.txt'), 'not html\n')
// SVG:一个 40×40 的纯色方块。颜色挑一个不会碰巧撞上的值,用来分辨"真渲出来了"。
writeFileSync(
  join(dir, 'logo.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="rgb(12,34,200)"/></svg>\n'
)
// 项目**之外**的一个 html —— 闸门那条断言的靶子。
writeFileSync(join(base, 'outside.html'), '<b>OUTSIDE</b>\n')

// ── PDF 靶子:一份 offset/xref 都算对的最小 PDF ────────────────────────────────
// 不用 fixture 文件是因为这份得**结构正确**才有意义:PDFium 遇到坏 xref 会自己重建索引,
// 那样探针就变成在验"它会不会救我",而不是在验我们这条管道。300×300 的白纸 + 一行大字。
function writeMinimalPdf(file) {
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    null, // 4 = 内容流,下面单独拼
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
  ]
  const stream = 'BT /F1 36 Tf 20 150 Td (HELLO PDF) Tj ET\n'
  objs[3] = `<</Length ${stream.length}>>\nstream\n${stream}endstream`
  let body = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
  writeFileSync(file, body, 'latin1')
}
writeMinimalPdf(join(dir, 'doc.pdf'))

// ── 音频靶子:真的 AAC(m4a)────────────────────────────────────────────────────
// 用系统的 `say` 现生成,而不是往仓库里放二进制:判据是"Chromium 解得出时长",拿一份
// 手搓的假文件是验不到的。这台机器没有 ffmpeg,所以**视频那一路(.mp4)没有靶子** ——
// 它和音频共用同一条 media-src + MIME + key 的链路,差别只在标签名(见 P10 的注释)。
let audioReady = ''
try {
  execFileSync('say', ['-o', join(dir, 'clip.m4a'), '--data-format=aac', 'hello'], { stdio: 'ignore' })
} catch (e) {
  audioReady = String(e?.message ?? e)
}

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pH', name: '站点', kind: 'opened', dir }],
      currentProjectId: 'pH'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

// CSP 违规只在控制台露头 —— 页面本身只是白一块。harness 从启动那刻就在收(cspErrors)。
const violations = M.cspErrors

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pH'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)

// 右侧面板默认收起 —— 收起时整条 tab 栏(含「代码」)压根不渲染。
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pH"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pH"]'
// 2026-09-15 这颗切换按钮收成了图标(不再随状态换文案),查按钮因此改按 `title` 找 ——
// 两个方向共用同一句 title,点它前必须已经知道当前在哪一边(下面每处调用点都是)。
const HTML_TOGGLE_TITLE = '在内嵌浏览器里渲染这个页面 / 回到源码。切进预览前会先保存,所以看到的就是你刚改完的样子'
const previewBtn = () => page.locator(`${EDITOR} .pane__header-btn[title="${HTML_TOGGLE_TITLE}"]`).first()
const frame = () => page.frameLocator(`${EDITOR} .editor__htmlview`)

await check('H0', '闸门:纯文本 / 项目外的路径一律不给预览 URL', async () => {
  // 放行名单在 shared/file-kind.ts 的 needsPreviewTicket 里(html/svg/image/pdf/音视频),
  // .txt 这类只能走 fs.read 的走不到这条管道。
  eq(await api(page, () => window.api.fs.previewUrl('plain.txt', 'pH')), null, '.txt 不给')
  eq(await api(page, () => window.api.fs.previewUrl('../outside.html', 'pH')), null, '爬出项目不给')
  const good = await api(page, () => window.api.fs.previewUrl('page.html', 'pH'))
  ok(typeof good === 'string' && good.startsWith('selena-preview://'), `项目内的 html 给了 URL:${good}`)
})

await check('H1', '点开 .html → 直接就是预览(和 .md 一样),不用先点一下', async () => {
  const row = page.locator(`${EDITOR} .ftree__row`, { hasText: 'page.html' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${EDITOR} .editor__htmlview`, { timeout: 15_000 })
  eq(await page.locator(`${EDITOR} .monaco-editor`).count(), 0, '这时没有 Monaco')
  const src = await page.locator(`${EDITOR} .editor__htmlview`).getAttribute('src')
  ok(src?.startsWith('selena-preview://f/'), `iframe src = ${src}`)
})

await check('H2', '页面真的渲染出来了(CSP 没把 iframe 挡掉)', async () => {
  await until(async () => (await frame().locator('#box').count()) === 1, { label: '#box 出现在 frame 里' })
  eq(await frame().locator('#box').textContent(), 'MARKER-ONE', '正文')
  eq(violations.length, 0, `控制台没有 CSP 违规(收到:${violations.join(' | ')})`)
})

await check('H3', '★ 内联 <script> 跑了 —— 生产 CSP 下也跑', async () => {
  // 这条就是"为什么不用 srcdoc"。srcdoc/blob: 会继承应用那份 script-src 'self',
  // 这里会停在「脚本没跑」——而 dev 下因为 'unsafe-inline' 还开着,它看起来是好的。
  await until(async () => (await frame().locator('#ran').textContent()) === 'SCRIPT-RAN', {
    label: '内联脚本执行'
  })
})

await check('H4', '★ 相对路径的 ./assets/style.css 解析并生效', async () => {
  const color = await frame()
    .locator('#box')
    .evaluate((el) => getComputedStyle(el).color)
  eq(color, 'rgb(0, 128, 0)', '#box 的颜色来自那份外链 css')
})

await check('H5', 'sandbox 没给 allow-same-origin(页面读不到工作区里别的文件)', async () => {
  const sandbox = await page.locator(`${EDITOR} .editor__htmlview`).getAttribute('sandbox')
  // 2026-12-16 起多了 allow-popups(弹窗由主进程路由,见 main/web-surfaces.ts)。按词比,
  // 钉住的是"要哪几个、绝不能有哪两个",不是整串字面量。
  const toks = new Set(String(sandbox ?? '').split(/\s+/).filter(Boolean))
  eq([...toks].sort().join(' '), 'allow-popups allow-scripts', 'sandbox 的词')
  eq(toks.has('allow-same-origin') || toks.has('allow-popups-to-escape-sandbox'), false, '不透明源没被放开')
  // 不透明源 ⇒ 同 scheme 的 fetch 也是跨源,拿不回内容。
  const got = await frame()
    .locator('#box')
    .evaluate(async () => {
      try {
        const r = await fetch('./plain.txt')
        return 'READ:' + (await r.text()).trim()
      } catch (e) {
        return 'BLOCKED'
      }
    })
  eq(got, 'BLOCKED', 'fetch 同目录文件被拦')
})

await check('H6', '磁盘变了 + 点「刷新」→ 看到新内容(重载链路通,缓存没把它钉死)', async () => {
  writeFileSync(join(dir, 'page.html'), PAGE('MARKER-TWO'))
  await page.locator(`${EDITOR} .pane__header-btn[title*="重新加载"]`).first().click()
  await until(async () => (await frame().locator('#box').textContent()) === 'MARKER-TWO', {
    label: 'iframe 里换成了新内容'
  })
})

await check('H7', '「源码」↔「预览」来回切:各自拆干净,回来还能渲染', async () => {
  await page.locator(`${EDITOR} .pane__header-btn[title="${HTML_TOGGLE_TITLE}"]`).first().click()
  await page.waitForSelector(`${EDITOR} .monaco-editor`, { timeout: 20_000 })
  eq(await page.locator(`${EDITOR} .editor__htmlview`).count(), 0, 'iframe 没了')
  await previewBtn().click()
  await page.waitForSelector(`${EDITOR} .editor__htmlview`, { timeout: 15_000 })
  await until(async () => (await frame().locator('#ran').textContent()) === 'SCRIPT-RAN', {
    label: '切回来照样跑脚本'
  })
})

// ── SVG:用户 2026-08-19 提的那条 —— 点开就该是图,不是一屏 XML ────────────────
await check('P7', '.svg 点开即渲染(不用先点「预览」)', async () => {
  const row = page.locator(`${EDITOR} .ftree__row`, { hasText: 'logo.svg' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${EDITOR} .editor__imgview img`, { timeout: 15_000 })
  eq(await page.locator(`${EDITOR} .monaco-editor`).count(), 0, '这时没有 Monaco')
  const src = await page.locator(`${EDITOR} .editor__imgview img`).getAttribute('src')
  ok(src?.startsWith('data:image/svg+xml'), `<img> 走的是 data: URI(不占预览票):${src?.slice(0, 40)}`)
  // 源码还在旁边那颗按钮后面 —— 它是**编辑器**,这一点不能因为默认进预览就丢了。
  await page.locator(`${EDITOR} .pane__header-btn[title="SVG 渲染预览 / 代码编辑切换"]`).first().click()
  await page.waitForSelector(`${EDITOR} .monaco-editor`, { timeout: 20_000 })
})

// ── PDF:两个开关都在,才画得出来 ──────────────────────────────────────────────
/** 窗口截图取一点(DIP 坐标,和 getBoundingClientRect 同一个空间)→ [r,g,b]。 */
const pixel = (x, y) =>
  M.app.evaluate(async ({ BrowserWindow }, pt) => {
    const w = BrowserWindow.getAllWindows()[0]
    const img = await w.webContents.capturePage({ x: Math.round(pt.x), y: Math.round(pt.y), width: 2, height: 2 })
    const b = img.toBitmap() // BGRA
    return [b[2], b[1], b[0]]
  }, { x, y })

await check('P8', '.pdf 点开即渲染,而且 iframe **不带 sandbox**', async () => {
  const row = page.locator(`${EDITOR} .ftree__row`, { hasText: 'doc.pdf' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${EDITOR} .editor__htmlview`, { timeout: 15_000 })
  const src = await page.locator(`${EDITOR} .editor__htmlview`).getAttribute('src')
  ok(src?.startsWith('selena-preview://f/'), `iframe src = ${src}`)
  // ★ 这条是 2026-08-19 那轮实测的产物:带上 sandbox="allow-scripts" 的话 PDFium 一片空白,
  //   而**没有任何报错**。谁要是顺手把它和 .html 那枚统一了,只有这条断言会拦住。
  eq(await page.locator(`${EDITOR} .editor__htmlview`).getAttribute('sandbox'), null, 'sandbox 属性不存在')
  // 「对比改动」对二进制文件是死胡同,不该出现;「历史」照旧给。图标化之后按 title 找。
  eq(await page.locator(`${EDITOR} .pane__header-btn[title="对比自上次提交以来的改动(git)"]`).count(), 0, '没有「对比改动」')
  eq(await page.locator(`${EDITOR} .pane__header-btn[title="查看这个文件的提交历史(git log --follow)"]`).count(), 1, '有「历史」')
})

await check('P9', '★ PDFium 真的画了(阅读器底色出现在 iframe 里)', async () => {
  const box = await page.locator(`${EDITOR} .editor__htmlview`).boundingBox()
  ok(box && box.width > 100 && box.height > 100, `iframe 有尺寸:${JSON.stringify(box)}`)
  // 判据是**深灰**那一块:.editor__htmlview 自己的底色是白的,所以"中心是白的"在没渲染时
  // 也成立,只有阅读器的深灰底(实测 rgb(53,53,53))能区分"画了"和"一块白板"。
  let px = [255, 255, 255]
  await until(
    async () => {
      px = await pixel(box.x + 6, box.y + 6)
      return px[0] < 110 && px[1] < 110 && px[2] < 110
    },
    { timeout: 20_000, label: `iframe 左上角是阅读器底色(现在 rgb(${px.join(',')}))` }
  )
  eq(violations.length, 0, `控制台没有 CSP 违规(收到:${violations.join(' | ')})`)
})

// ── 音视频:走 media-src 那条指令 ──────────────────────────────────────────────
if (audioReady) {
  skip('P10', '.m4a 解得出时长(media-src 放行)', `没能用 say 生成 AAC 靶子:${audioReady}`)
} else {
  await check('P10', '★ .m4a 点开长出 <audio> 并解出时长(生产 CSP 的 media-src 放行了)', async () => {
    const row = page.locator(`${EDITOR} .ftree__row`, { hasText: 'clip.m4a' }).first()
    await row.waitFor({ timeout: 20_000 })
    await row.click()
    const audio = page.locator(`${EDITOR} audio.editor__mediaview`)
    await audio.waitFor({ timeout: 15_000 })
    ok((await audio.getAttribute('src'))?.startsWith('selena-preview://f/'), 'src 是预览票')
    // 时长解出来 = 三件事同时成立:CSP 的 media-src 放行、MIME 报的是 audio/mp4、解码器在。
    // 少 media-src 时这里是 error.code=4,和"文件坏了"长得一模一样。
    // ⚠️ 只读 metadata,**不 play()** —— 探针不该在谁的办公室里出声。
    let state = {}
    await until(
      async () => {
        state = await audio.evaluate((el) => ({ d: el.duration, ready: el.readyState, err: el.error?.code ?? null }))
        return Number.isFinite(state.d) && state.d > 0
      },
      { timeout: 20_000, label: `audio 解出时长(现在 ${JSON.stringify(state)})` }
    )
    eq(violations.length, 0, `控制台没有 CSP 违规(收到:${violations.join(' | ')})`)
  })
}

await shot(page, 'html-preview')
await M.app.close()
report()
