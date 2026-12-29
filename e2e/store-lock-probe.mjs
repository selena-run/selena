// 「查盘 → 合并 → 写」的跨进程互斥(store-file.ts 的 withMergeLock)—— 多进程压测。
//
// 为什么不用 dual-instance-tasks-probe 来验这个:那条探针验的是**接线**(watch 通没通、合并
// 有没有接上),而它复现竞态靠的是"两个实例的去抖窗口恰好错开一两毫秒"—— 实测里加一行日志
// 就能让它由红转绿(2026-08-17:trace 那次多余的 statSync 多花 ~1ms,后写的那个就"恰好"看见了
// 对方的 rename)。**靠运气的探针既证不了有 bug、也证不了修好了。**
//
// 这里换成能稳定复现的形式:N 个进程 × M 轮「读整个数组 → 追加自己的一条 → 整份写回」。
// 没有互斥时丢更新是必然的(两个进程的读落在对方的写之前),丢多少只跟轮数有关;有互斥时
// 一条都不该丢。跑一次同时给出两组数,所以这份探针自带对照组 —— 不需要额外做变异验证。
//
// 用 esbuild 把 store-file.ts 单独打成一个 .mjs 给子进程 import:它只依赖 fs/path,不碰
// electron,所以这么打出来跑的是**真代码**,不是复刻。
//
// 跑:node e2e/store-lock-probe.mjs

import { execFileSync, execFile } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { promisify } from 'util'
import { tmpdir } from 'os'
import { join } from 'path'

const run = promisify(execFile)
const CACHE = join(process.cwd(), 'node_modules', '.cache', 'store-lock-probe')
const PROCS = 4
const ROUNDS = 40

const T = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  — ${extra}` : ''}`)
  if (!ok) process.exitCode = 1
}

mkdirSync(CACHE, { recursive: true })
const bundle = join(CACHE, 'store-file.mjs')
execFileSync(
  join(process.cwd(), 'node_modules', '.bin', 'esbuild'),
  ['src/main/store-file.ts', '--bundle', '--platform=node', '--format=esm', `--outfile=${bundle}`],
  { stdio: ['ignore', 'ignore', 'inherit'] }
)

// 子进程:读整个数组、追加一条、写回。`--no-lock` 走不加锁的对照组。
const child = join(CACHE, 'worker.mjs')
writeFileSync(
  child,
  `import { LOCK_BUSY, readJson, writeJsonAtomic, withMergeLock } from ${JSON.stringify(bundle)}
const [path, tag, rounds, mode] = process.argv.slice(2)
const coerce = (raw) => (Array.isArray(raw) ? raw : [])
const step = () => {
  const cur = readJson(path, coerce)
  cur.push(tag)
  // 读到写之间刻意留一点活儿(真实路径上这里是三方合并 + JSON.stringify 一份上百 KB 的快照)。
  // 不留的话窗口只有几十微秒,对照组也未必丢 —— 那就又变成一个靠运气的探针了。
  const t0 = Date.now()
  while (Date.now() - t0 < 2) {}
  writeJsonAtomic(path, cur)
}
// 拿不到锁就退开重来 —— 和 createWriter 的 writeNow 同一个形状(那边是排下一个去抖窗口,
// 这里是个空转的等待)。**不重排就不是在测锁,是在测"降级路径多久触发一次"。**
const commit = () => {
  for (let k = 0; k < 400; k++) {
    if (withMergeLock(path, step) !== LOCK_BUSY) return
    const t0 = Date.now()
    while (Date.now() - t0 < 5) {}
  }
  step() // 等够了:降级
}
for (let i = 0; i < Number(rounds); i++) {
  if (mode === 'lock') commit()
  else step()
}
`
)

async function stress(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'selena-lock-'))
  const path = join(dir, 'shared.json')
  writeFileSync(path, '[]')
  await Promise.all(
    Array.from({ length: PROCS }, (_, i) =>
      run(process.execPath, [child, path, `p${i}`, String(ROUNDS), mode])
    )
  )
  const got = JSON.parse(readFileSync(path, 'utf8')).length
  rmSync(dir, { recursive: true, force: true })
  return got
}

const want = PROCS * ROUNDS
try {
  const locked = await stress('lock')
  const bare = await stress('none')
  console.log(`${PROCS} 个进程 × ${ROUNDS} 轮,应有 ${want} 条`)
  console.log(`  加锁:   ${locked} 条`)
  console.log(`  对照组: ${bare} 条(不加锁 —— 丢的就是被对方整份盖掉的那些)`)
  T('withMergeLock 下一条更新都不丢', locked === want, locked === want ? '' : `只剩 ${locked}/${want}`)
  // 对照组必须真的丢 —— 不丢说明这份压测压根没造出竞态,上面那条绿灯就是假的。
  T('对照组确实丢更新(证明这份压测真造出了竞态)', bare < want, bare >= want ? `${bare}/${want},没丢` : `丢了 ${want - bare} 条`)
} finally {
  rmSync(CACHE, { recursive: true, force: true })
}
