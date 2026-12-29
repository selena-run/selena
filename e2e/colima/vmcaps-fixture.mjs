#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// vmcaps-fixture —— 给 设计文档 §1.1 里 5.1 / 5.2 那两条人眼验收
// **种一份判据明确的靶子**,种在 VM 里的那个远程项目下面。跑在 mac 上。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要这个脚本,而不是"随便点开一个 html":
//   5.1 的原文是「图和样式都出来」。用手边随便一个页面看,**看不出是哪一跳断了** ——
//   底色不对可能是 css 没取到、也可能是 css 取到了但里面写的就是白;图没出来可能是
//   `<img>` 那一跳断了、也可能那张图本身就坏。这份靶子把每一跳做成**一句自我描述的判据**:
//   页面上写着"底色该是深的、方块该是蓝的、这行字该是绿的",三句话对得上才算过。
//   5.2 的 pdf 同理:画面里写着 "VMCAPS 5.2 PDF OK" + 一个蓝色矩形。
//
// 为什么种在 VM 里而不是 mac 上:
//   这两条验的就是**远端字节经节点 `/file` 到预览**这条路(P4)。种在 mac 上会走本机那条
//   完全不同的分支(`html-preview.ts` 的 local 支),测了个别的东西。
//
// 为什么不落 mac 盘:
//   所有字节都在内存里生成,经 `ssh 'cat > 文件'` 的 stdin 进 VM。mac 上不留副本 ——
//   不是因为这几个靶子有什么秘密(它们是诱饵),而是别给 `colima-preview-probe` 的
//   PV-10(退出后 grep 整份 userData)引入一个自己制造的假命中源。
//
// git 干净度:
//   靶子目录会写进 `.git/info/exclude`(不是 .gitignore —— 那会让工作区多一个改动,
//   而前置 0.3 要求 `git status --porcelain` 干净,回退那一组靠它)。测完 `--rm` 删掉。
//
// 用法:
//   node e2e/colima/vmcaps-fixture.mjs <VM 里那个项目的绝对路径>
//   node e2e/colima/vmcaps-fixture.mjs <同上> --mp4 ~/Movies/某个.mp4    # 5.2 的音视频那半
//   node e2e/colima/vmcaps-fixture.mjs <同上> --rm                       # 收尾
//
// mp4 为什么要你自己给一个:
//   我不给你现编一个 mp4 —— 手搓的容器就算能打开,也可能"能播不能 seek",那时候 5.2
//   的失败到底算产品的还是算这份靶子的分不出来。没有现成的就用 ffmpeg 生成一个 20 秒的
//   (太短拖不动进度条):
//     ffmpeg -f lavfi -i testsrc=size=320x240:rate=15 -t 20 -pix_fmt yuv420p /tmp/t.mp4

import { spawn } from 'node:child_process'
import { deflateSync, crc32 } from 'node:zlib'
import { readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'

const SSH_CONFIG = `${homedir()}/.colima/_lima/colima/ssh.config`
const HOST = 'lima-colima'
const DIR = 'vmcaps-fixture'

const args = process.argv.slice(2)
const rm = args.includes('--rm')
// `--local`:已经**在那台 VM 里**了(比如就在这个项目的开发 shell 里),直接落盘,不绕 ssh。
// 路径给的是"那个项目的目录",靶子照样种进它下面的 vmcaps-fixture/。
const local = args.includes('--local')
const mp4i = args.indexOf('--mp4')
const mp4 = mp4i >= 0 ? (args[mp4i + 1] ?? null) : null
// 位置参数 = 既不是开关、也不是 `--mp4` 的那个值(否则给了 --mp4 就会把它当项目路径)。
// ⚠️ `mp4i + 1` 只在真给了 --mp4 时才是要跳的下标 —— 没给的话 indexOf 回 -1,
//    `-1 + 1 === 0` 会把**第一个位置参数**吃掉(第一版就是这个 bug,用法提示当场报出来了)。
const proj = args.find((a, i) => !a.startsWith('--') && (mp4i < 0 || i !== mp4i + 1))

if (!proj && !args.includes('--selftest')) {
  console.error(`用法:node e2e/colima/vmcaps-fixture.mjs <VM 里项目的绝对路径> [--mp4 <本机 mp4>] [--rm]

那个绝对路径怎么拿(就是手测单 0.5 那一步):
  ssh -F ${SSH_CONFIG} ${HOST} 'ls -d ~/*/'`)
  process.exit(2)
}

/** 在 VM 里跑一条 shell;`stdin` 给了就当那条命令的标准输入喂进去。 */
function sh(cmd, stdin = null) {
  return new Promise((resolve, reject) => {
    const p = spawn('ssh', ['-F', SSH_CONFIG, HOST, cmd], {
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    let out = '',
      err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('error', reject)
    p.on('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`ssh 退 ${code}:${err.trim() || out.trim()}`))
    )
    if (stdin) p.stdin.end(stdin)
  })
}

/** 纯色 PNG。手搓是为了不依赖 VM 或 mac 上有没有 ImageMagick/python。 */
function png(w, h, [r, g, b]) {
  const stride = w * 3 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0 // filter: none
    for (let x = 0; x < w; x++) {
      const o = y * stride + 1 + x * 3
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const tb = Buffer.from(type, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tb, data])))
    return Buffer.concat([len, tb, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolor
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** 一页 PDF:一行字 + 一个蓝矩形。xref 偏移是算出来的,不是抄的。 */
function pdf() {
  const content = `BT /F1 20 Tf 28 150 Td (VMCAPS 5.2 PDF OK) Tj ET
0 0.6 1 rg 28 40 160 70 re f
`
  const objs = [
    `<</Type/Catalog/Pages 2 0 R>>`,
    `<</Type/Pages/Kids[3 0 R]/Count 1>>`,
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 220]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>`,
    `<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`,
    `<</Length ${Buffer.byteLength(content)}>>\nstream\n${content}endstream`
  ]
  let body = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body))
    body += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const startxref = Buffer.byteLength(body)
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${startxref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

const CSS = `body { margin:0; padding:28px; background:#0d1117; color:#e6edf3;
  font:16px/1.7 -apple-system, "PingFang SC", sans-serif }
h1 { margin:0 0 12px; color:#0099ff; font-size:22px }
.card { border:2px solid #0099ff; border-radius:12px; padding:16px 20px; max-width:560px }
li { margin:4px 0 }
`

const DEEP_CSS = `#deep { color:#31c48d; font-weight:700 }\n`

const HTML = `<!doctype html>
<meta charset="utf-8">
<title>VMCAPS 5.1</title>
<link rel="stylesheet" href="style.css">
<link rel="stylesheet" href="sub/deep.css">
<h1>5.1 的判据都写在这儿了</h1>
<div class="card">
  <ol>
    <li>这一页底色是<b>深灰</b>、上面那行标题是<b>蓝色</b> ⇒ 同级目录的外链 CSS 取到了</li>
    <li>下面那个方块是 <b>120×120 的蓝色</b>(不是碎图图标)⇒ 相对路径 <code>&lt;img&gt;</code> 取到了</li>
    <li>最后那行 <span id="deep">这行字该是绿的</span> ⇒ <b>子目录</b>里的第二层相对路径也取到了</li>
  </ol>
  <img src="block.png" width="120" height="120" alt="这里该是一个蓝方块">
  <p><img src="sub/dot.png" width="14" height="14"> <span id="deep">这行字该是绿的</span></p>
</div>
`

const README = `这一份是 设计文档 的 5.1 / 5.2 靶子,由 e2e/colima/vmcaps-fixture.mjs 种下。
测完删:node e2e/colima/vmcaps-fixture.mjs <这个项目的绝对路径> --rm
`

// ── --selftest:不碰 VM,只验"我生成的这两个二进制自己是不是合法的" ───────────────
// 有这一档是因为**靶子坏了和产品坏了在屏幕上长得一模一样**:5.1 看到碎图、5.2 看到
// "无法打开文档",第一反应会去查 P4 那条路,而真凶可能是这里的 CRC 或 xref 算错了。
if (args.includes('--selftest')) {
  const fail = (m) => {
    console.error(`✗ ${m}`)
    process.exitCode = 1
  }
  // PNG:签名 + 逐块 CRC + IDAT 解压后的长度和首像素
  const p = png(120, 120, [0, 153, 255])
  if (p.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('PNG 签名不对')
  let off = 8
  const seen = []
  while (off < p.length) {
    const len = p.readUInt32BE(off)
    const type = p.subarray(off + 4, off + 8).toString('latin1')
    const data = p.subarray(off + 8, off + 8 + len)
    if (p.readUInt32BE(off + 8 + len) !== crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])))
      fail(`PNG ${type} 块 CRC 不对`)
    seen.push(type)
    if (type === 'IDAT') {
      const { inflateSync } = await import('node:zlib')
      const raw = inflateSync(data)
      if (raw.length !== (120 * 3 + 1) * 120) fail(`PNG 像素数不对(${raw.length})`)
      if (raw[1] !== 0 || raw[2] !== 153 || raw[3] !== 255) fail(`PNG 首像素不是 #0099ff`)
    }
    off += 12 + len
  }
  if (seen.join(',') !== 'IHDR,IDAT,IEND') fail(`PNG 块序列不对:${seen}`)

  // PDF:xref 里每一条偏移都必须**正好**落在 "N 0 obj" 上,startxref 必须落在 "xref"
  const d = pdf().toString('latin1')
  const sx = Number(d.slice(d.lastIndexOf('startxref') + 9).trim().split('\n')[0])
  if (!d.startsWith('%PDF-1.4')) fail('PDF 头不对')
  if (d.slice(sx, sx + 4) !== 'xref') fail(`startxref(${sx})没指到 xref`)
  // xref 段的行序:0="xref" 1="0 6" 2=那条 `0000000000 65535 f`(对象 0,永远空闲)
  // 3.. 才是对象 1..5 —— 从 2 起数会整体错一位(第一版就是这么写的,自检当场抓住了)。
  const rows = d.slice(sx).split('\n').slice(3, 3 + 5)
  rows.forEach((r, i) => {
    const at = Number(r.slice(0, 10))
    if (!d.startsWith(`${i + 1} 0 obj`, at)) fail(`PDF 对象 ${i + 1} 的偏移 ${at} 没落在 "${i + 1} 0 obj" 上`)
  })
  if (!d.includes('VMCAPS 5.2 PDF OK')) fail('PDF 里没有那句判据文字')
  console.log(process.exitCode ? '✗ selftest 有问题(见上)' : `✓ selftest 通过:PNG ${p.length}B / PDF ${d.length}B`)
  process.exit(process.exitCode ?? 0)
}

if (!proj.startsWith('/')) {
  console.error(`那个路径要给**VM 里的绝对路径**(以 / 开头),你给的是「${proj}」`)
  process.exit(2)
}

const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`
const base = `${proj}/${DIR}`

if (rm) {
  if (local) {
    rmSync(base, { recursive: true, force: true })
    const f = `${proj}/.git/info/exclude`
    if (existsSync(f)) {
      const kept = readFileSync(f, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== `/${DIR}/`)
        .join('\n')
      writeFileSync(f, kept)
    }
  } else {
    await sh(`rm -rf ${q(base)}`)
    // exclude 里那行也撤掉(用 grep -v 重写,没有就当无事发生)
    await sh(
      `f=${q(`${proj}/.git/info/exclude`)}; [ -f "$f" ] && grep -v ${q(`/${DIR}/`)} "$f" > "$f.t" && mv "$f.t" "$f"; true`
    )
  }
  console.log(`✓ 删了 ${base},并把 .git/info/exclude 里那行撤了`)
  console.log(
    local ? `  确认一下:git -C ${proj} status --porcelain` : `  确认一下:ssh -F ${SSH_CONFIG} ${HOST} 'cd ${proj} && git status --porcelain'`
  )
  process.exit(0)
}

if (local) {
  if (!existsSync(proj)) {
    console.error(`本机没有这个目录:${proj}`)
    process.exit(1)
  }
  mkdirSync(`${base}/sub`, { recursive: true })
} else {
  await sh(`test -d ${q(proj)} || { echo "VM 里没有这个目录"; exit 1; }`)
  await sh(`mkdir -p ${q(`${base}/sub`)}`)
}

const files = [
  ['page.html', Buffer.from(HTML, 'utf8')],
  ['style.css', Buffer.from(CSS, 'utf8')],
  ['sub/deep.css', Buffer.from(DEEP_CSS, 'utf8')],
  ['block.png', png(120, 120, [0, 153, 255])],
  ['sub/dot.png', png(14, 14, [49, 196, 141])],
  ['spec.pdf', pdf()],
  ['README.txt', Buffer.from(README, 'utf8')]
]
if (mp4) files.push(['clip.mp4', readFileSync(mp4)])

for (const [name, buf] of files) {
  if (local) writeFileSync(`${base}/${name}`, buf)
  else await sh(`cat > ${q(`${base}/${name}`)}`, buf)
  console.log(`  ↑ ${name} ${buf.length}B`)
}

// git 干净度:写 .git/info/exclude(不是 .gitignore —— 那本身就是一个改动)
const EXCL = `/${DIR}/`
let dirty
if (local) {
  const f = `${proj}/.git/info/exclude`
  if (existsSync(`${proj}/.git/info`)) {
    const cur = existsSync(f) ? readFileSync(f, 'utf8') : ''
    if (!cur.includes(EXCL)) writeFileSync(f, `${cur}${cur.endsWith('\n') || !cur ? '' : '\n'}${EXCL}\n`)
  }
  dirty = await new Promise((res) => {
    const p = spawn('git', ['-C', proj, 'status', '--porcelain'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let o = ''
    p.stdout.on('data', (d) => (o += d))
    // 只看**这份靶子目录**有没有把工作区弄脏 —— 项目本来有多少改动不是这个脚本该管的事。
    // porcelain 的格式是 `XY <路径>`,所以从第 3 个字符起比;用 includes(DIR) 会把
    // `e2e/colima/vmcaps-fixture.mjs`(脚本自己)也算进来。
    p.on('close', () => res(o.split('\n').filter((l) => l.slice(3).startsWith(`${DIR}/`)).join('\n')))
    p.on('error', () => res(''))
  })
} else {
  await sh(
    `d=${q(`${proj}/.git/info`)}; if [ -d "$d" ]; then grep -qF ${q(EXCL)} "$d/exclude" 2>/dev/null || echo ${q(EXCL)} >> "$d/exclude"; fi`
  )
  dirty = await sh(`cd ${q(proj)} && git status --porcelain 2>/dev/null |  grep -E ${q(`^.. ${DIR}/`)} | head -5 || true`)
}

console.log(`
✓ 种好了:${base}
  git status --porcelain ⇒ ${dirty ? `⚠️ 还有改动:\n${dirty}` : '干净(靶子已被 .git/info/exclude 挡住)'}

接下来在 Selena 里(这份靶子在文件树的 ${DIR}/ 下):
  5.1  双击 page.html ⇒ 页面上那三句判据自己对一遍(底色深 / 蓝方块 / 绿字)
  5.2  双击 spec.pdf  ⇒ 画面里该有 "VMCAPS 5.2 PDF OK" 和一个蓝矩形${mp4 ? '\n       双击 clip.mp4  ⇒ 能播、而且**拖得动进度条**(这一条才是 Range 的真判据)' : '\n       (没给 --mp4,音视频那半没种)'}
  2.4  把 page.html 从文件树**拖到右边标签条** ⇒ 摊成 file 标签,右上角有一颗写着「源码」的按钮
  5.8  手机上进这个项目、点开同一个 ${DIR}/page.html ⇒ 蓝方块也该出来

收尾:node e2e/colima/vmcaps-fixture.mjs ${proj} --rm${local ? ' --local' : ''}`)
