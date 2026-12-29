// 手机上**发**一张图 —— 和 phone-image-probe 正好相反的方向(那份验的是"看得见")。
//
// 为什么这条必须是 e2e:上行横跨五层,每一层坏掉的表现都是"图没了"而不是报错 ——
//   ① `<input type=file>` 里那张相册照片 → canvas 归一成 JPEG + 缩到长边 1568;
//   ② `POST /img`(Bearer + 原始字节)→ 边车库里一个内容寻址的文件;
//   ③ 回来那枚 content-id → `chat.send` / `butler.send` 的 `imageIds`;
//   ④ 主进程按 id 把字节读回来、转 base64、走桌面**同一条** runTurn;
//   ⑤ `user` 事件带着 imageIds 广播出去 —— 电脑那块屏也得看得见手机发的图。
//
// 单测钉得住 ①(fitSize)和 ②(路由),但**钉不住"浏览器真的这么干了"**:canvas 在 jsdom
// 里根本不画,而 `input.files = dt.files` 这条路只有真 Chromium 认。第 ⑤ 层更是只有真跑
// 一遍才知道 —— 它跨了三个进程。
//
// ★ 这份探针最硬的一条是 PS4:去**磁盘上**读那个边车文件,解它的 JPEG 头。
//   "发出去了"和"发出去的是一张 1568 宽的 JPEG"是两件事,而后者错了没有任何症状 ——
//   模型收到一张 4000px 的 HEIC 只会安静地失败。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/phone-image-send-probe.mjs

import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const PORT = 47404
const ADDR = '127.0.0.1'

const M = await launchApp({ seed: defaultSeed() })

/** 边车库里此刻有哪些文件 —— 上传前后各数一次。 */
const sidecar = () => {
  try {
    return readdirSync(join(M.profile, 'images'))
  } catch {
    return []
  }
}

/**
 * JPEG 的宽高:扫到 SOF0/SOF2 那个段头里去读。
 *
 * 为什么不用现成的库:这份探针要回答的正是"落盘那个文件到底是什么",而引一个会自己
 * 猜格式的库,等于把判据交给别人 —— 这里连"它是不是 JPEG"都要自己认(前两个字节)。
 */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null // 不是 JPEG
  let i = 2
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i++
      continue
    }
    const marker = buf[i + 1]
    // SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11:真正带尺寸的那几个段
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
    }
    i += 2 + buf.readUInt16BE(i + 2)
  }
  return null
}

group('手机上发一张图')

const ran = await api(M.page, ({ addr, port }) => window.api.remote.setConfig({ address: addr, port, enabled: true }), {
  addr: ADDR,
  port: PORT
})
ok(ran && ran.state === 'running', `服务起来了(实际 ${JSON.stringify(ran)})`)

const offer = await api(M.page, () => window.api.remote.pair())
ok(offer && offer.url, '拿到配对地址')

// 假手机 —— 同 phone-image-probe 那份(三条缺一不可的理由写在那儿)。
const phone = await (async () => {
  await M.app.evaluate(({ app, BrowserWindow }, u) => {
    app.on('certificate-error', (e, _wc, _u, _err, _cert, cb) => {
      e.preventDefault()
      cb(true)
    })
    const w = new BrowserWindow({
      width: 390,
      height: 844,
      show: true,
      opacity: 0,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: 'persist:selena-e2e-phone-send'
      }
    })
    w.setIgnoreMouseEvents(true)
    globalThis.__phone = w
    return w.loadURL(u).then(
      () => 'loaded',
      (e) => 'ERR ' + e.message
    )
  }, offer.url)
  for (let i = 0; i < 60; i++) {
    const w = M.app.windows().find((x) => x.url().startsWith('https://'))
    if (w) return w
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('等不到手机端窗口')
})()

const errs = []
phone.on('console', (m) => {
  if (m.type() === 'error') errs.push(m.text())
})
phone.on('pageerror', (e) => errs.push('pageerror: ' + e.message))

await phone.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-conn') === 'open', null, {
  timeout: 15000
})

// 秘书屏:这条路不需要先有一段对话,而 `butler.send` 和 `chat.send` 在图这件事上走的是
// 同一个 `imagesFromIds`(remote-ops 里那两支)。
await phone.evaluate(() => document.querySelector('[data-tab="butler"]').click())

const before = sidecar().length
/** 那张 2000×1000 落盘之后的文件名 —— PS4 要去解它的 JPEG 头(PS2 里记下)。 */
let bigOne = ''

await check('PS1', '选一张图 → 待发条上出现它的缩略图', async () => {
  // ⚠️ **在页面里现画一张 2000×1000 的 PNG**,不塞一张事先备好的小图:
  //    这份探针要验的恰恰是"大图被缩到 1568",而一张 1×1 的图永远走不到那条分支。
  const added = await phone.evaluate(async () => {
    const c = document.createElement('canvas')
    c.width = 2000
    c.height = 1000
    const g = c.getContext('2d')
    g.fillStyle = '#4f46e5'
    g.fillRect(0, 0, 2000, 1000)
    g.fillStyle = '#fff'
    g.font = '120px sans-serif'
    g.fillText('SELENA', 60, 560)
    const blob = await new Promise((okc) => c.toBlob(okc, 'image/png'))
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }))
    const input = document.getElementById('file')
    input.files = dt.files
    input.dispatchEvent(new Event('change'))
    return { bytes: blob.size }
  })
  ok(added.bytes > 0, '页面里画出了一张真 PNG')
  // ⚠️ 等的是**缩略图出来**,不是"chip 出现" —— 那两件事差着一次压缩(几十到几百毫秒)。
  //    chip 会先以空占位的形式出现(attach.ts:"先占位再压",不然读作点了没反应),
  //    第一版在那一刻就断言 src,量到的当然是空串。
  await phone.waitForFunction(() => document.querySelectorAll('.attachbar .chip').length === 1, null, { timeout: 8000 })
  await phone.waitForFunction(() => !!document.querySelector('.attachbar .chip img'), null, { timeout: 8000 })
  const chip = await phone.evaluate(() => {
    const img = document.querySelector('.attachbar .chip img')
    return { src: img?.getAttribute('src') ?? '', nat: img?.naturalWidth ?? 0, barHidden: document.getElementById('attachbar')?.hidden }
  })
  // ★ 缩略图是本地那份压完的 blob(不走一趟网络回来)—— 选图那一下必须是即时的。
  ok(chip.src.startsWith('blob:'), `缩略图该是 blob(实际 ${chip.src.slice(0, 24)})`)
  ok(chip.nat > 0, '浏览器该真的解出这张缩略图')
  ok(chip.barHidden === false, '待发条该显示出来')
})

await check('PS2', '它自己传上去了:传完之前发不出、传完才算数', async () => {
  await until(
    async () => (await phone.evaluate(() => document.querySelectorAll('.attachbar .chip.is-wait').length)) === 0,
    { timeout: 15000, label: '这张图传完' }
  )
  const bad = await phone.evaluate(() => document.querySelectorAll('.attachbar .chip.is-bad').length)
  eq(bad, 0, `不该有传失败的(控制台=${JSON.stringify(errs.slice(0, 3))})`)
  // ★ 边车库里真的多了一个文件 —— "传上去了"必须在**磁盘上**成立,不是页面上写着"好了"。
  eq(sidecar().length, before + 1, '电脑上的边车库该多出一张图')
  // 记下是哪一个:PS4 要去解**这一张**的 JPEG 头(它是那张 2000×1000 的),
  // 而 PS3 之后库里还会有第二张(粘贴进来的 300×300,根本走不到缩放那条分支)。
  bigOne = sidecar()[0]
})

// ★ 粘贴这条路**只有真浏览器上验得了**:`ClipboardEvent` 的 `clipboardData` 是只读的,
//   jsdom 里造不出一个带 file 的 DataTransfer(单测钉的是判据那个纯函数,不是这一下)。
//   而这条路的两个坏法都很安静:图没进来(判据把 Safari 那个空 text/plain 当成了文字)、
//   或者字被吃掉(不该拦的时候拦了)。
await check('PS3', '粘贴板里是张图 → 当成选了它;有文字的那次不能吃掉字', async () => {
  const pasted = await phone.evaluate(async () => {
    const c = document.createElement('canvas')
    c.width = 300
    c.height = 300
    c.getContext('2d').fillRect(0, 0, 300, 300)
    const blob = await new Promise((okc) => c.toBlob(okc, 'image/png'))

    const say = document.getElementById('say')
    const fire = (text, withImage) => {
      const dt = new DataTransfer()
      if (text) dt.setData('text/plain', text)
      if (withImage) dt.items.add(new File([blob], 'paste.png', { type: 'image/png' }))
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      say.dispatchEvent(ev)
      return ev.defaultPrevented
    }

    // ① 只有图 —— 该被拦下来当成"选了一张图"
    const imageOnly = fire('', true)
    // ② 图 + 文字 —— **不该拦**(人想粘的是字);这里同时确认它一张都没加
    const before = document.querySelectorAll('.attachbar .chip').length
    const withText = fire('一段话', true)
    return { imageOnly, withText, before, after: document.querySelectorAll('.attachbar .chip').length }
  })
  ok(pasted.imageOnly === true, '只有图的那次该被拦下(preventDefault)')
  ok(pasted.withText === false, '同时有文字的那次该原样放行 —— 否则粘不进字')
  eq(pasted.after, pasted.before, '有文字的那次一张图都不该被加进来')
  // 两张 —— PS1 选的那张**还在条里**(选图和粘贴汇进同一条待发队列,一起发出去)。
  await phone.waitForFunction(() => document.querySelectorAll('.attachbar .chip').length === 2, null, { timeout: 8000 })
  await until(
    async () => (await phone.evaluate(() => document.querySelectorAll('.attachbar .chip.is-wait').length)) === 0,
    { timeout: 15000, label: '粘进来那张也传完了' }
  )
  // 粘进来的那张走的是**同一条**队列 → 同一条上传路 → 边车库里又多一个文件。
  eq(sidecar().length, before + 2, '粘贴那张也落到了电脑的边车库')
  // 这一份留给后面 PS5 一起发出去(两张:选的 + 粘的)。
})

await check('PS4', '落盘那份是 JPEG、长边缩到了 1568', async () => {
  ok(!!bigOne, '找得到那个边车文件')
  // ★ 文件名就是内容的 sha256 + 扩展名 —— 扩展名是 `.jpg` 说明**归一真的发生了**
  //   (进来那张是 PNG;相册里的 HEIC 走的是同一条路,而那种格式服务端根本不收)。
  ok(bigOne.endsWith('.jpg'), `该被归一成 JPEG(实际 ${bigOne})`)
  const size = jpegSize(readFileSync(join(M.profile, 'images', bigOne)))
  ok(!!size, '这个文件该真的是一张 JPEG(读得出 SOF 段)')
  eq(size.w, 1568, '长边该缩到 1568')
  eq(size.h, 784, '短边按比例(2000×1000 → 1568×784)')
})

await check('PS5', '发出去:电脑那块屏收得到这条带图的话', async () => {
  // 桌面渲染层装个探针收 `agent:event` —— 这一条才是"手机发的图别的屏幕也看得见"的判据。
  await M.page.evaluate(() => {
    window.__heard = []
    window.api.agent.onEvent((ev) => {
      if (ev.kind === 'user') window.__heard.push({ text: ev.text, images: ev.images ?? 0, ids: ev.imageIds ?? [] })
    })
  })
  const line = '看这张图'
  await phone.evaluate((t) => {
    const box = document.getElementById('say')
    box.value = t
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }, line)

  await until(async () => (await M.page.evaluate(() => window.__heard)).some((h) => h.text === line), {
    timeout: 15000,
    label: '桌面收到手机发的那句'
  })
  const got = (await M.page.evaluate(() => window.__heard)).find((h) => h.text === line)
  // 两张:PS1 选的那张 + PS3 粘的那张 —— **两条入口汇进同一条队列**,这里一起发出去。
  eq(got.images, 2, '这一句带了 2 张图(选的 + 粘的)')
  eq(got.ids.length, 2, '而且给出了 content-id(别的屏幕靠它取图)')
  // ★ **同一张图不会被存两份**:手机传上来那次和 runTurn 里 saveImages 那次都是内容寻址,
  //   算出的是同一个 id、写的是同一个文件。这条一旦破了,每发一张图就多一份副本。
  ok(
    got.ids.every((i) => sidecar().includes(i)),
    `id 指向的就是刚才那两个边车文件(${got.ids.join(', ')})`
  )
  eq(sidecar().length, before + 2, '边车库里仍然只有那两张(没有存两份)')
})

await check('PS6', '发完之后待发条清空,而且整行不再占地方', async () => {
  await until(async () => (await phone.evaluate(() => document.querySelectorAll('.attachbar .chip').length)) === 0, {
    timeout: 8000,
    label: '待发条清空'
  })
  const geom = await phone.evaluate(() => {
    const bar = document.getElementById('attachbar')
    const voice = document.querySelector('.voice')?.getBoundingClientRect()
    const tabs = document.querySelector('.tabs')?.getBoundingClientRect()
    return { hidden: bar?.hidden, h: Math.round(bar?.getBoundingClientRect().height ?? -1), voiceBottom: Math.round(voice?.bottom ?? 0), tabsTop: Math.round(tabs?.top ?? 0) }
  })
  ok(geom.hidden === true, '空了就该整行藏起来')
  eq(geom.h, 0, '藏起来的那一行该一个像素都不占')
  // ★ 输入排和底部导航仍然贴在一起 —— 新加的那一 grid 行不能在别处顶出一条缝。
  eq(geom.voiceBottom, geom.tabsTop, '输入排底边该正好接着底部导航')
})

// 出一张图给人看观感(断言看不出"读起来对不对":缩略图多大、「＋」和球是不是等高)。
await phone.evaluate(async () => {
  const c = document.createElement('canvas')
  c.width = 1200
  c.height = 800
  const g = c.getContext('2d')
  g.fillStyle = '#0ea5e9'
  g.fillRect(0, 0, 1200, 800)
  const blob = await new Promise((okc) => c.toBlob(okc, 'image/png'))
  const dt = new DataTransfer()
  dt.items.add(new File([blob], 'a.png', { type: 'image/png' }))
  dt.items.add(new File([blob], 'b.png', { type: 'image/png' }))
  const input = document.getElementById('file')
  input.files = dt.files
  input.dispatchEvent(new Event('change'))
})
await new Promise((r) => setTimeout(r, 1200))
// ⚠️ **不能用 `phone.screenshot()`** —— 假手机窗是 opacity:0 的,那条路在不可见窗口上不返回
//    (phone-image-probe 收尾处记着这条实测)。
const dataUrl = await M.app.evaluate(async () => (await globalThis.__phone.webContents.capturePage()).toDataURL())
const shotPath = process.env.PROBE_SHOT ?? join(M.profile, 'phone-attach.png')
writeFileSync(shotPath, Buffer.from(dataUrl.split(',')[1], 'base64'))
console.log('截图:', shotPath)

await api(M.page, () => window.api.remote.setConfig({ enabled: false }))
await M.app.close()
if (!process.env.PROBE_SHOT) rmSync(M.profile, { recursive: true, force: true })
process.exit(report() ? 0 : 1)
