// SW 探针的**自检** —— `npm run e2e:swprobe`
//
// 它**不回答**"iOS 上自签证书能不能注册 SW"(那个问题只有真机能回答,这就是探针页面存在的
// 理由)。它回答的是上一个问题:**那个探针本身是好的吗**。
//
// 为什么值得单独跑一遍:真机那趟的成本是"他得拿手机操作两遍(Safari 一遍、装到主屏一遍)"。
// 拿一个自己有 bug 的探针去跑,得到的读数是垃圾,而且**看起来像结论** —— 一个因为拼错了
// 文件名而 404 的 `register()` 报的是 `TypeError`,读起来跟"被证书拒了"很像。
//
// 做法:起一个本机 http 服务喂 `out/mobile`,用 Electron 开一个隐藏窗口去访问。
// `127.0.0.1` 在 Chromium 里算 **secure context**(不需要证书),所以这一趟走的正好是探针的
// **成功分支** —— 四行读数全绿就说明脚本、渲染、注册、注销这条链是通的。
//
// ⚠️ 这一趟绿**不代表** iOS 上会绿。两者的差别恰恰是这次要测的那个变量(自签证书)。

import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { _electron as electron } from 'playwright-core'

const ROOT = join(process.cwd(), 'out/mobile')
const MAIN = join(process.cwd(), 'e2e/sw-probe-main.cjs')

if (!existsSync(join(ROOT, 'sw-probe.html'))) {
  console.error(`✗ ${ROOT}/sw-probe.html 不在 —— 先 npm run build:mobile(或 npx vite build --config vite.mobile.config.ts)`)
  process.exit(1)
}

// MIME 要对。**`.js` 发错类型 SW 就注册不了**,而那个失败长得像"被拒了" ——
// 正是这个自检要挡的那种误判。
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.css': 'text/css; charset=utf-8' }

const server = createServer((req, res) => {
  const p = (req.url ?? '/').split('?')[0]
  const abs = join(ROOT, p === '/' ? '/index.html' : p)
  if (!abs.startsWith(ROOT) || !existsSync(abs)) {
    res.writeHead(404).end('')
    return
  }
  res.writeHead(200, { 'content-type': MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream' })
  res.end(readFileSync(abs))
})

await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
const port = server.address().port
const url = `http://127.0.0.1:${port}/sw-probe.html`
console.log(`· 喂 ${ROOT}`)
console.log(`· 开 ${url}`)

const app = await electron.launch({ args: [MAIN, url], cwd: process.cwd() })
let code = 0
try {
  const page = await app.firstWindow()
  // 探针里那次 register 是一趟真的网络往返 + SW 安装,给它一点时间;判据是**读数真的画出来了**
  // (`#raw` 有内容),不是一个写死的 sleep。
  await page.waitForFunction(() => document.getElementById('raw')?.value.includes('register()'), null, { timeout: 15_000 })
  const raw = await page.inputValue('#raw')
  console.log('\n──── 读数 ────')
  console.log(raw)
  console.log('──────────────\n')

  // 这四行是探针的骨架。任何一条不对,真机那趟的读数就不可信。
  const want = [
    [/^OK\s+isSecureContext: true$/m, 'isSecureContext 该是 true(127.0.0.1 算 secure context)'],
    [/^OK\s+'serviceWorker' in navigator: true$/m, "该有 navigator.serviceWorker"],
    [/^OK\s+register\(\): 成了 —— scope=.*sw-probe-scope\//m, 'register() 该成功,而且 scope 该被钉在 sw-probe-scope/ 下'],
    [/^OK\s+unregister\(\): 注销干净了$/m, 'unregister() 该把它清掉 —— 探针不许在设备上留下 SW']
  ]
  for (const [re, why] of want) {
    if (re.test(raw)) console.log(`✓ ${why}`)
    else {
      console.error(`✗ ${why}`)
      code = 1
    }
  }
  // 上下文那一行也要在:真机上区分"Safari 里"和"装到主屏"全靠它。
  if (/跑在哪儿:/.test(raw)) console.log('✓ 报了「跑在哪儿」(真机上区分 Safari / 主屏就靠这一行)')
  else {
    console.error('✗ 没报「跑在哪儿」—— 真机两趟的读数就分不出是哪一趟')
    code = 1
  }
} catch (e) {
  console.error(`✗ 探针页面没跑起来:${e.message}`)
  code = 1
} finally {
  await app.close()
  server.close()
}

console.log(code === 0 ? '\n✓ 探针本身是好的 —— 可以拿去真机跑了(Safari 一遍、装到主屏一遍)' : '\n✗ 先修探针,别拿它去真机')
process.exit(code)
