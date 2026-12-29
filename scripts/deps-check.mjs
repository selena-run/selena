// ─────────────────────────────────────────────────────────────────────────────
// deps-check —— 把「依赖旧了」这件事从「要人记得敲 npm outdated」变成会自己冒头的。
// ─────────────────────────────────────────────────────────────────────────────
//
//   npm run deps:check          # 分三档列出来,不阻塞、不改盘
//   npm run deps:check:age      # 额外查「现在装的这一版发布多久了」(慢,每个包一次网络调用)
//   node scripts/deps-check.mjs --strict     # 有落后大版本就 exit 1(留给 CI)
//   node scripts/deps-check.mjs --throttle 7 # 距上次跑不到 7 天就直接静默退出(给 hook 用)
//
// ── 为什么要有这支 ─────────────────────────────────────────────────────────────
//   2026-09-03 第一次跑 `npm outdated`,发现 electron 落后 **5 个大版本**。而查完账才知道
//   其中 **4 个是出生自带的**:建仓提交 12803cf(2026-07-16)写下 `electron: ^39.2.6`,可
//   39.2.6 是 **2025-12-05** 发布的 —— scaffold 那天 electron 的当前大版本已经是 43 了。
//   同一批 scaffold 依赖(vite 7.2.6 / react 19.2.1 / typescript 5.9.3 / electron-vite 5.0.0
//   / @types/node 22.19.1 / @vitejs/plugin-react 5.1.1)的发布日全扎在 2025-09~2025-12,
//   那是写这个骨架的模型的知识截止线,不是任何时刻的「最新」。唯一新鲜的是
//   `@anthropic-ai/claude-agent-sdk 0.3.211`(2026-07-15,提交前一天)—— 唯一一个写错了
//   app 就跑不起来、非查不可的包。
//
//   caret 只把小版本一路捡上来(^39.2.6 实装到了 39.8.10),大版本永远不动。所以**没人主动
//   查的话,这笔债只会一直挂着**,而且从 `package.json` 上完全看不出来 —— 那行写着 ^39,
//   看起来像是「我们选的」,其实是「模型记错的」。这支脚本就是为了让下一次不靠人想起来。
//
//   `--age` 那一档专治上面这个病:它报的不是「落后几个大版本」(那个看 latest 就知道),而是
//   **现在装的这一版发布于什么时候**。这个数才能一眼分出「我们刻意压着」和「一开始就写旧了」。
//
// ── 刻意不做的事 ───────────────────────────────────────────────────────────────
//   · **不阻塞**。默认 exit 0,即使一屏红。依赖旧不是正确性问题,拿它拦 push 只会让人养成
//     `--no-verify`(同 .githooks/pre-push 里那段理由),那比没有这支脚本更糟。
//   · **不自动升**。分档只给命令,升不升、怎么分组升,是人的判断 —— major 那一档往往要连着
//     改配置和重跑 e2e(electron 一动 node-pty 就要 @electron/rebuild)。
//   · **离线不算错**。`npm outdated` 要连注册表,断网时它会失败 —— 那时候本脚本打一行说明就
//     exit 0,不许把「在飞机上」变成「push 不出去」。

import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const valOf = (f) => {
  const i = argv.indexOf(f)
  return i >= 0 ? argv[i + 1] : undefined
}

const WANT_AGE = has('--age')
const STRICT = has('--strict')
const THROTTLE_DAYS = Number(valOf('--throttle') ?? NaN)

// ── npm 怎么调 ───────────────────────────────────────────────────────────────
// 经 npm script 跑进来时 `npm_execpath` 指向 npm-cli.js,拿当前这个 node 去跑它最稳
// (同 scripts/vite-build.mjs 的理由:`node_modules/.bin/*` 在 Windows 上是 .cmd,
//  要 shell 才跑得动,而 shell 一插进来引号转义就成了另一门学问)。
// 直接 `node scripts/deps-check.mjs` 时那个环境变量是空的,退回裸 `npm`。
function npm(args) {
  const cli = process.env.npm_execpath
  const r = cli
    ? spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
    : spawnSync('npm', args, {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 << 20,
        shell: process.platform === 'win32'
      })
  return r
}

// ── 节流 ─────────────────────────────────────────────────────────────────────
// 戳子放在 git 目录里:① 不进仓库(不用动 .gitignore);② `rm -rf node_modules` 之后还在
// (放 node_modules/.cache 的话每次重装依赖就等于重置节流,而重装依赖恰恰是最该报一次的时候
//  —— 但那一次应该由人自己敲 deps:check,不该由「戳子丢了」这种意外触发)。
function gitDir() {
  const r = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

function throttled(days) {
  if (!Number.isFinite(days) || days <= 0) return false
  const dir = gitDir()
  if (!dir) return false // 不在 git 仓库里(比如 tarball 解出来的)—— 不节流,照跑
  const stamp = join(dir, 'selena-deps-check-stamp')
  try {
    const last = Number(readFileSync(stamp, 'utf8').trim())
    if (Number.isFinite(last) && Date.now() - last < days * 864e5) return true
  } catch {
    /* 没有戳子 = 从没跑过,该跑 */
  }
  try {
    writeFileSync(stamp, String(Date.now()), 'utf8')
  } catch {
    /* 写不进去(只读挂载?)不影响这一次的结论,只是下次还会报 */
  }
  return false
}

// ── semver:只需要「差了几个不兼容档」这一个判断 ───────────────────────────────
// 0.x 的 minor 就是它的 major —— npm 的 caret 对 0.x.y 只放行 patch,上游也普遍拿 0.x 的
// minor 当 breaking(monaco-editor 0.55→0.56 就是活例)。所以这里按 caret 的口径算「档」,
// 不按字面的 major 位算,否则 monaco 会被错分到「小版本」那一档去。
function parts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** caret 兼容档的标识:1.x.y → "1",0.5.y → "0.5",0.0.z → "0.0.z"。同档才是 caret 放行的范围。 */
function caretTrack(v) {
  const p = parts(v)
  if (!p) return null
  const [maj, min, pat] = p
  if (maj > 0) return `${maj}`
  if (min > 0) return `0.${min}`
  return `0.0.${pat}`
}

/** 跨了几个兼容档(只在同一形态下算得准,算不了就返回 null,报文里就不提这个数)。 */
function trackGap(cur, latest) {
  const a = parts(cur)
  const b = parts(latest)
  if (!a || !b) return null
  if (a[0] > 0 && b[0] > 0) return b[0] - a[0]
  if (a[0] === 0 && b[0] === 0) return b[1] - a[1]
  return null // 0.x → 1.x 这种跨形态的,说「差 N 档」没意义
}

// 节流要**在网络调用之前**判 —— 放在报文之前判就白等了那 2~4 秒,而躲开这几秒正是 hook
// 里加节流的全部理由。
if (throttled(THROTTLE_DAYS)) process.exit(0)

// ── 拉 npm outdated ──────────────────────────────────────────────────────────
// ⚠️ 有落后包时 npm outdated **exit 1**,那是它的正常出口,不是失败 —— 所以不能拿 status
//    当成败判据。
// ⚠️ 但也**不能只看「解不解得出 JSON」**(第一版就栽在这儿):注册表连不上时 npm 把错误也
//    写成 JSON **发到 stdout**:`{"error":{"code":"ECONNREFUSED","summary":…}}`,exit 1。
//    照第一版的写法它会 JSON.parse 成功、`Object.entries` 只看到一个 `error` 键、于是打出
//    「✓ 全部是最新版」—— **假的全绿比假的告警糟得多**。所以下面显式认 `error` 键;另外
//    「空表 + status≠0」这种说不清的组合也一律当查不到,不许往「最新」那头猜。
const out = npm(['outdated', '--json'])
let table
try {
  table = JSON.parse(out.stdout || '{}')
} catch {
  table = null
}
const npmFailed =
  !table ||
  typeof table !== 'object' ||
  (table.error && (table.error.code || table.error.summary)) ||
  (Object.keys(table).length === 0 && out.status !== 0)
if (npmFailed) {
  const why = table?.error?.code || out.stderr?.trim().split('\n')[0] || `exit ${out.status}`
  console.log(`· deps-check:问不到注册表(${why}),这次跳过 —— 不当成失败。`)
  process.exit(0)
}
delete table.error

// ── 分档 ─────────────────────────────────────────────────────────────────────
const inRange = [] // current !== wanted:`npm update` 直接就能拿到
const blocked = [] // 同一兼容档内但被 package.json 的 range 挡住:要改那一行
const major = [] // 跨兼容档:要人决定,可能连带改配置

for (const [name, infoRaw] of Object.entries(table)) {
  // 同一个包被多个 dependent 依赖时 npm 会给数组,取第一条够用(这仓库只有 selena 一个 dependent)。
  const info = Array.isArray(infoRaw) ? infoRaw[0] : infoRaw
  const { current, wanted, latest } = info ?? {}
  if (!current || !latest) continue // "current": undefined = 压根没装,交给 npm i 报,不在这支的职责里
  const row = { name, current, wanted, latest, gap: trackGap(current, latest) }
  if (current !== wanted) inRange.push(row)
  else if (caretTrack(current) === caretTrack(latest)) blocked.push(row)
  else major.push(row)
}

// ── --age:现在装的这一版,是什么时候发布的 ───────────────────────────────────
// 每个包一次 `npm view <pkg> time --json`,并发发出去。任何一个失败就只是这一行没有日期,
// 不影响其它行 —— 这一档是锦上添花,不许让它把主报文拖挂。
async function ages(rows) {
  const today = Date.now()
  await Promise.all(
    rows.map(async (r) => {
      const v = npm(['view', r.name, 'time', '--json'])
      try {
        const t = JSON.parse(v.stdout)
        const cur = t[r.current]
        const lat = t[r.latest]
        if (cur) {
          r.publishedAt = cur.slice(0, 10)
          r.ageDays = Math.round((today - Date.parse(cur)) / 864e5)
        }
        if (lat) r.latestAt = lat.slice(0, 10)
      } catch {
        /* 查不到就不报日期 */
      }
    })
  )
}

if (WANT_AGE && major.length) await ages(major)

// ── 报文 ─────────────────────────────────────────────────────────────────────
const pad = (s, n) => String(s).padEnd(n, ' ')
function print(rows, title, hint) {
  if (!rows.length) return
  const w = Math.max(...rows.map((r) => r.name.length))
  console.log(`\n${title}`)
  for (const r of rows.sort((a, b) => (b.gap ?? 0) - (a.gap ?? 0) || a.name.localeCompare(b.name))) {
    let line = `  ${pad(r.name, w)}  ${pad(r.current, 9)} → ${pad(r.latest, 9)}`
    if (r.gap != null && r.gap > 0) line += `  (差 ${r.gap} 档)`
    if (r.publishedAt) line += `  ← 装着的这版发布于 ${r.publishedAt},已 ${r.ageDays} 天`
    console.log(line)
  }
  if (hint) console.log(`  ↳ ${hint}`)
}

if (!inRange.length && !blocked.length && !major.length) {
  console.log('✓ deps-check:全部是最新版。')
  process.exit(0)
}

console.log('▶ deps-check')
print(inRange, `① range 内就能拿到(${inRange.length} 个)`, '`npm update` —— package.json 不用动,风险最低')
print(blocked, `② 兼容档内但被 package.json 的 range 挡着(${blocked.length} 个)`, '要改 package.json 里那一行的 range')
print(
  major,
  `③ 跨了不兼容档,得人来定(${major.length} 个)`,
  WANT_AGE
    ? '两个数要一起读:天数 ≫ 项目年龄 = 当初就写旧了(如 typescript 5.9.3);\n' +
      '     天数小但档数大 = caret 把这条线内的补丁一直捡着,但这条线本身早就不是头了(如 electron)'
    : '`npm run deps:check:age` 能顺带告诉你这些版本各自有多老'
)

console.log('')
if (STRICT && major.length) process.exit(1)
process.exit(0)
