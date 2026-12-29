// mac 剪贴板 × electron 44 的新 clipboard 模块 —— 端到端。
//
// 为什么非有这一支:**electron 44 把 clipboard 模块整个换成了 W3C 异步模型**
// (`readImage`/`writeImage`/`readBuffer`/`availableFormats` 全删,没留同步逃生口),
// 而 [src/main/system-ipc.ts](../src/main/system-ipc.ts) 里挨着这刀的那两个 handler
// 守的是一条硬不变式:**从别的应用复制的东西,`⌃Y`(yank)也要粘得到。**
// 迁完之后 typecheck 绿、单测绿、`e2e:smoke` 绿 —— 但这三样**一条都没碰过真实剪贴板**。
//
// 迁的时候留了一处推断,它是这支探针存在的全部理由:
//   「W3C 模型下 Chromium 会把系统位图 flavor(mac 的 TIFF)转码成 `image/png` 再暴露,
//     所以先要 `image/png`,拿不到才退到任意 `image/*` 交给 `nativeImage.createFromBuffer`。」
// 而 `createFromBuffer` 的文档只承诺 "tries to decode as PNG or JPEG" —— **如果 mac 只给
// TIFF 而 Chromium 不转码,那条退路会解出空图,表现是「⌃Y 粘不出图」**(退回 2026-08-16
// 之前的老毛病:没有报错,人刚截的图凭空消失)。这个推断在 Linux 上**无法验证**,
// 所以 C3/C4 两条是本探针真正的靶心,其余几条是它们的对照与护栏。
//
// ⚠️ **它测的是真实路径,不是抄一份逻辑**:走 `window.api.clipboard.readImage()`
//    → preload → `ipcMain.handle('clipboard:read-image')`。在探针里重抄一遍挑 flavor
//    的代码就等于自欺:抄的那份绿了,线上那份还是可能错的。
//
// ⚠️ **故意不进 `e2e/probes.mjs` 的 PROBES 注册表**,所以 `run-all` 不会捡它:
//    它要一台真 mac(见 macOnly 的理由),在 colima VM / CI 的 Linux 上恒红。
//    手跑:`node e2e/mac-clipboard-probe.mjs`
//
// ⚠️ **状态(2026-09-03):这支在 mac 上从没跑出过结果,而它的靶心已经被另一支结掉了。**
//    · 第一次在用户的 mac 上跑,**12 分钟一个字节都没吐**,被掐掉;当时我把输出接到了
//      `| tail -50`(管道到 tail 会憋到进程退出),所以连它卡在哪一步都不知道 —— 这是我
//      写命令时的失误,不是这支探针的判据有问题。
//    · 上面那个「TIFF 会不会被转码成 image/png」的推断,已经由
//      [_mac-clipboard-flavors.cjs](./_mac-clipboard-flavors.cjs) 在真 NSPasteboard 上**验成立**了
//      (只用 electron 主进程、不起 app,20 秒跑完;读数在 设计文档)。
//      所以这支剩下的价值只有「IPC 接线也一起验」,优先级低。
//    · 要捡起来的话,第一步不是改判据,是**换跑法**:输出重定向到文件(别 `| tail`)
//      + 硬看门狗 + 卡住时 `sample <pid>` 抓栈。这套组合就是那次定位「electron 主进程
//      ESM 入口 + 顶层 await 死锁」的办法。
//
// ⚠️ **它会覆盖你当时的系统剪贴板**(跑完板上留的是最后一条用例的内容)。跑之前
//    先把手里正要粘的东西粘出去 —— 这条代价换不掉:剪贴板是单例的系统资源,
//    没有"临时剪贴板"可以隔离(和 harness 铁律 1 用临时 profile 隔离 userData 不同)。

import { execFileSync } from 'child_process'
import { writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { launchApp, api, group, check, report, ok, eq, sleep, macOnly } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('mac 剪贴板 × electron 44 的异步 clipboard')

// 两条理由,少一条都不够:
//  · 靶心是 **macOS 自己的 flavor 口径**(TIFF / `«class PNGf»` / ⇧⌘4 的截图),那是
//    NSPasteboard 的行为,Linux 的 X11 selection 压根没有对应物;
//  · 造多 flavor 的现场要 `osascript` 与 `screencapture`,两个都是 macOS 的。
macOnly('靶心是 NSPasteboard 的 flavor 口径(TIFF/PNGf/⇧⌘4),而造现场要 osascript + screencapture')

// 8×8 的纯色 PNG,自带在这儿而不是放素材文件:这支探针要能单独拷走跑,
// 而且"素材本身是不是合法 PNG"不该成为一个变量(C2 会断言解出来真是 8×8)。
const PNG8_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII='
const PNG_PATH = join(tmpdir(), 'selena-clip-probe.png')
const TIFF_PATH = join(tmpdir(), 'selena-clip-probe.tiff')
writeFileSync(PNG_PATH, Buffer.from(PNG8_B64, 'base64'))
// `sips` 是系统自带的,不引第三方:把同一张图转成 TIFF,好让 C3 用 mac 的位图口径上板。
execFileSync('sips', ['-s', 'format', 'tiff', PNG_PATH, '--out', TIFF_PATH], { stdio: 'ignore' })

const osa = (s) => execFileSync('osascript', ['-e', s], { encoding: 'utf8' }).trim()
const pbpaste = () => execFileSync('pbpaste', { encoding: 'utf8' })
const setText = (t) => execFileSync('pbcopy', { input: t })
/** `«class PNGf»` = NSPasteboard 的 PNG flavor;`TIFF picture` = 它的位图 flavor。 */
const setPngFlavor = () => osa(`set the clipboard to (read (POSIX file ${JSON.stringify(PNG_PATH)}) as «class PNGf»)`)
const setTiffFlavor = () => osa(`set the clipboard to (read (POSIX file ${JSON.stringify(TIFF_PATH)}) as TIFF picture)`)

const M = await launchApp({ seed: defaultSeed() })
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

/**
 * 剪贴板此刻**真正**摆出来的 MIME 清单 —— 这是本探针要留下的第一手事实。
 * 直接问主进程的 `clipboard.read()`,不经我们自己的挑选逻辑。
 */
const flavors = () =>
  M.app.evaluate(async ({ clipboard }) => (await clipboard.read()).map((i) => i.types))

/** 走**线上那条真实路径**:renderer → preload → `clipboard:read-image`。 */
const readImage = () => api(M.page, () => window.api.clipboard.readImage?.() ?? null)
const readText = () => api(M.page, () => window.api.clipboard.readText())

/** 主进程侧解一次,确认回传的 base64 真是一张能用的图(而不是"非 null 就算过")。 */
const decode = (b64) =>
  M.app.evaluate(({ nativeImage }, b) => {
    const img = nativeImage.createFromBuffer(Buffer.from(b, 'base64'))
    return { empty: img.isEmpty(), size: img.getSize() }
  }, b64)

await check('MC1', '纯文本在板上:读得到字,而且**不认图**', async () => {
  setText('yank-me-8f3a')
  await sleep(200)
  eq(await readText(), 'yank-me-8f3a', 'readText 拿到刚 pbcopy 进去的那段')
  eq(await readImage(), null, '板上只有文本时 read-image 必须回 null')
})

await check('MC2', 'PNG flavor:拿得到图,而且解出来真是那张 8×8', async () => {
  setPngFlavor()
  await sleep(200)
  console.log('  flavors(PNGf) =', JSON.stringify(await flavors()))
  const img = await readImage()
  ok(img !== null, 'read-image 回了东西(null = ⌃Y 粘不出图)')
  eq(img.mediaType, 'image/png', '下游只认 png/jpeg/gif/webp,这里必须已经归一成 png')
  const d = await decode(img.dataBase64)
  ok(!d.empty, '回传的字节解得开(空图 = 拿到了一段没人能用的 buffer)')
  eq(`${d.size.width}x${d.size.height}`, '8x8', '解出来就是上板的那张 8×8')
})

await check('MC3', '⭐ TIFF flavor(mac 的位图口径)—— 这条就是在 Linux 上验不了的那条', async () => {
  setTiffFlavor()
  await sleep(200)
  const fl = await flavors()
  console.log('  flavors(TIFF) =', JSON.stringify(fl))
  // 这行日志比断言值钱:它直接回答"Chromium 到底有没有替我们把 TIFF 转成 image/png"。
  // 有 → 走的是快路(直接用字节);没有 → 走 nativeImage 那条退路,而下面这条断言
  // 就是在问"那条退路到底顶不顶得住"。
  const hasPng = fl.some((types) => types.includes('image/png'))
  console.log(`  → Chromium ${hasPng ? '有' : '**没有**'}把 TIFF 转码成 image/png`)
  const img = await readImage()
  ok(img !== null, 'TIFF 上板时 ⌃Y 也要粘得到图(null = 退回 2026-08-16 之前的老毛病)')
  eq(img.mediaType, 'image/png', '归一成 png')
  const d = await decode(img.dataBase64)
  ok(
    !d.empty,
    hasPng
      ? '字节解得开(走的是 image/png 快路)'
      : '字节解得开 —— 注意这是 nativeImage.createFromBuffer 在解 TIFF,而它只承诺 PNG/JPEG:' +
          '这条要是红了,该上 electron 44 的 `electron application/osclipboard;format="public/tiff"` 逃生口'
  )
  eq(`${d.size.width}x${d.size.height}`, '8x8', '尺寸没在转码里走形')
})

await check('MC4', '⭐ 真截图(⇧⌘4 那条路的替身:screencapture -c)', async () => {
  // `-c` = 直接进剪贴板,和 ⇧⌘4 走的是同一条;`-x` 不播快门声;`-R` 固定一小块,
  // 免得把整屏(和屏幕上的东西)截进日志。
  setText('__sentinel__') // 先放一个哨兵:截图没成功时板上还是它,下面就判"前提不成立"
  await sleep(150)
  try {
    execFileSync('screencapture', ['-c', '-x', '-R0,0,32,32'], { stdio: 'ignore' })
  } catch {
    /* 权限没给时它非零退出 —— 交给下面的哨兵判定,别在这儿吞掉 */
  }
  await sleep(300)
  const still = await readText()
  // ⚠️ 这不是形式主义:**屏幕录制权限没给时 screencapture 什么都不放**,板上还是哨兵,
  //    此时"read-image 回 null"是完全正确的行为 —— 要是不设这道闸,这条会红得莫名其妙,
  //    而人会去查 electron 44,真因却是一个系统权限勾没打(同 notify-click-probe 的 NC1)。
  if (still === '__sentinel__') {
    console.log('  ⚠️ 前提不成立:screencapture 没往剪贴板放东西(多半是「屏幕录制」权限没给)')
    ok(false, '前提:screencapture -c 真的把截图放上了剪贴板(去 系统设置 → 隐私与安全性 → 屏幕录制 给权限)')
    return
  }
  console.log('  flavors(screencapture) =', JSON.stringify(await flavors()))
  const img = await readImage()
  ok(img !== null, '刚截的图,⌃Y 要粘得到')
  eq(img.mediaType, 'image/png', '归一成 png')
  const d = await decode(img.dataBase64)
  ok(!d.empty, '字节解得开')
  ok(d.size.width > 0 && d.size.height > 0, `截出来有实际尺寸(${d.size.width}x${d.size.height})`)
})

await check('MC5', '文本和图同时在板上:**一律不认图** —— ⌘V 与 ⌃Y 必须说同一句话', async () => {
  // 从网页拷一段带图的富文本时 macOS 会同时给出文本和 TIFF,而人要的是那段字。
  // ⌘V 那条路(Chromium 的 `clipboardData.files`)就是这么判的,两条路不一致是最难查的怪事。
  // 造这个现场用 electron 44 新的 `write([ClipboardItem])` —— 顺带把**写**那半边也验了。
  await M.app.evaluate(async ({ clipboard, ClipboardItem }, b64) => {
    const bytes = Buffer.from(b64, 'base64')
    await clipboard.write([
      new ClipboardItem({
        'text/plain': '要的是这段字',
        'image/png': new Blob([bytes], { type: 'image/png' })
      })
    ])
  }, PNG8_B64)
  await sleep(200)
  console.log('  flavors(文本+图) =', JSON.stringify(await flavors()))
  eq(await readText(), '要的是这段字', '文本读得到')
  eq(await readImage(), null, '有文本就一律不认图(否则 ⌘V 粘字而 ⌃Y 粘图)')
})

await check('MC6', '写那半边:electron 44 的 writeText 是异步的,真写进系统了吗', async () => {
  // 这条守的是迁移时那个**typecheck 静音**的坑:`writeText` 现在返回 Promise,而它挂在
  // 单向的 `ipcMain.on('clipboard:write')` 上、没人 await —— 类型上完全合法
  // (`Promise<void>` 赋给 `void`),错了也没人报。只有真去问一次系统才知道。
  setText('will-be-overwritten')
  await api(M.page, () => window.api.clipboard.writeText('wrote-from-renderer-6b2c'))
  await sleep(400) // send 是单向的,给主进程和系统一点时间
  eq(pbpaste(), 'wrote-from-renderer-6b2c', 'pbpaste 读到了渲染层写进去的那段')
})

rmSync(PNG_PATH, { force: true })
rmSync(TIFF_PATH, { force: true })
await M.app.close() // ← 少了这句就是"断言全绿、汇总打完、node 永不退出"(IV9 守的正是它)
report()
