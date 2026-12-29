// ─────────────────────────────────────────────────────────────────────────────
// typecheck-head —— 量的是「我提交出去的那棵树」,不是工作区。
// ─────────────────────────────────────────────────────────────────────────────
//
// 背景见 设计文档。这个仓库多个 session 共用同一份
// 工作区:一笔提交只捞走自己认得的那些文件,
// 跨文件的类型依赖如果切断处正好在**别人**还没提交的文件里,`npm run typecheck` 在工作区
// 里永远看不到——因为工作区里躺着的那一半正好把洞补上了。2026-09-20 就实测炸过一次:
// HEAD 单独摊开跑 tsc 有 13 条错,工作区 `npm run typecheck` 全绿。
//
// 这支脚本做的事:`git archive HEAD` 摊到一个临时目录,软链 node_modules,在那棵**干净**
// 的树上跑三份 tsc。跑完连临时目录一起清掉,不留痕迹,不碰工作区。
//
// ── 为什么不是 pre-push 钩子 ──────────────────────────────────────────────────
// 这个仓库不装 pre-push 钩子(推送不该被本机检查卡住)。落点是 `npm run verify` 的一步,
// 和/或手动 `npm run typecheck:head` 单独跑。
//
// ── 已知限制:软链风险 ────────────────────────────────────────────────────────
// archive 出来的树没有 node_modules,靠软链指回工作区那份。如果 tsconfig 里出现指到仓外
// 的绝对路径 / paths,tsc 可能会安静地把工作区里的文件当成「HEAD 树上的文件」来读,量法
// 会静默失真——报的是绿,但没真的检查 HEAD。为此这里加了一道合理性检查(见下面
// assertNoLeakage):对每份 tsconfig 都拿 `--listFiles` 的清单,断言里面属于本仓库源码的
// 文件全部落在临时目录之内,一条落在临时目录之外(而且不是 node_modules 里的依赖)就当
// 失真处理,直接报错——不能让「看起来绿」掩盖「其实没测到 HEAD」。
//
// ── 用法 ──────────────────────────────────────────────────────────────────────
//   npm run typecheck:head
// 失败时的文案会说清楚这是「HEAD 树」编译失败,不是本地改动的问题——因为最常见的触发
// 场景就是:你自己的工作区改动其实是绿的,红的是别人还没提交完的另一半。

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const CONFIGS = [
  { name: 'node', tsconfig: 'tsconfig.node.json' },
  { name: 'web', tsconfig: 'tsconfig.web.json' },
  { name: 'mobile', tsconfig: 'tsconfig.mobile.json' },
  // ios/web —— 内容层那张离线网页。和 typecheck-parallel 的那张表**必须一致**:
  // 少一条的话,HEAD 树上这份 tsconfig 坏了也不会有人说话。没有这份 tsconfig 时跳过。
  ...(existsSync('tsconfig.ios.json') ? [{ name: 'ios', tsconfig: 'tsconfig.ios.json' }] : [])
]

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, shell: process.platform === 'win32' })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => (out += d))
    child.stderr?.on('data', (d) => (err += d))
    child.on('close', (code) => resolve({ code: code ?? 1, out, err }))
    child.on('error', (e) => resolve({ code: 1, out, err: err + String(e) }))
  })
}

// headFail 只负责「组好消息、抛出去」,不在这里 process.exit —— 调用它的地方大多还在
// main() 的 try 块里,finally 里的临时目录清理还没跑;process.exit() 会立刻终止进程,
// 连自己所在的 try/finally 都不给机会跑完,那样每次红都会在仓库里留下一个 .typecheck-head-*
// 目录。改成 throw,让 main() 的 finally 先清理完,外层再统一决定退出码。
function headFail(message) {
  throw new Error(
    '\x1b[31m✗ typecheck:head 失败 —— 这是「提交出去的 HEAD 树」编译不过,\x1b[0m\n' +
      '\x1b[31m  不是你刚改的工作区代码。\x1b[0m\n' +
      '  常见原因:有人提交了引用某个符号的一半改动,定义那一半还留在别人的工作区里没提。\n' +
      '  排查思路见 设计文档。\n\n' +
      message
  )
}

// ── 找出 tsc 实际读取的「本仓库源码」文件是否漏到了临时目录之外 ──────────────
// tsc --listFiles 打出的是纯文件路径(一行一个),真正的诊断行长这样:
//   /path/file.ts(12,3): error TS2304: ...
// 用有没有「(行,列): error TS」这个特征来把两者分开,不依赖任何位置假设。
const DIAGNOSTIC_LINE = /\(\d+,\d+\): error TS\d+:/

function splitListFilesOutput(out) {
  const files = []
  const diagnosticLines = []
  for (const rawLine of out.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    if (DIAGNOSTIC_LINE.test(line) || line.startsWith('Found ')) {
      diagnosticLines.push(rawLine)
    } else {
      files.push(line)
    }
  }
  return { files, diagnosticLines }
}

/**
 * 合理性检查:files 里凡是长得像本仓库源码(不在 node_modules 里)的路径,必须落在
 * tmpDir 之内。如果它落在别处(最典型:直接指回原仓库的 src/),说明 tsconfig 的
 * baseUrl/paths 让 tsc 越过软链读了工作区本体,这次「HEAD 树」量法已经失真。
 */
function assertNoLeakage({ name, files, tmpDir, repoRoot }) {
  const leaked = files.filter((f) => {
    if (f.includes(`${path.sep}node_modules${path.sep}`)) return false
    if (f.startsWith(tmpDir + path.sep) || f === tmpDir) return false
    return true
  })
  if (leaked.length > 0) {
    headFail(
      `[${name}] 合理性检查失败:${leaked.length} 个源码文件不在临时目录 ${tmpDir} 之内,\n` +
        `  说明 tsc 越过 node_modules 软链读到了仓外/工作区本体,这次量法已经失真\n` +
        `  (repoRoot=${repoRoot})。前 5 个:\n` +
        leaked
          .slice(0, 5)
          .map((f) => '  - ' + f)
          .join('\n')
    )
  }
  // 极端情况:一个源码文件都没读到(比如 include 匹配全部落空),说明这次「检查」什么
  // 也没测,比报红更容易被忽略——同样要当失败处理。
  const ownSource = files.filter((f) => f.startsWith(tmpDir + path.sep) && !f.includes(`${path.sep}node_modules${path.sep}`))
  if (ownSource.length === 0) {
    headFail(`[${name}] 合理性检查失败:一个属于本仓库的源码文件都没读到,这次检查大概没跑起来。`)
  }
}

async function main() {
  const { code: rootCode, out: rootOut } = await run('git', ['rev-parse', '--show-toplevel'])
  if (rootCode !== 0) headFail('git rev-parse --show-toplevel 失败,不在 git 仓库里?\n' + rootOut)
  const repoRoot = rootOut.trim()

  // 临时目录开在仓库内部(而不是系统 tmpdir),这样 node_modules 软链可以用简单的相对/绝对
  // 路径都行——这里直接用绝对路径,不依赖临时目录的嵌套深度。
  const tmpDir = mkdtempSync(path.join(repoRoot, '.typecheck-head-'))

  try {
    // git archive HEAD | tar -x -C tmpDir —— 不经过 shell,自己接管道。
    const archiveProc = spawn('git', ['archive', 'HEAD'], { cwd: repoRoot })
    const tarProc = spawn('tar', ['-x', '-C', tmpDir], { stdio: ['pipe', 'inherit', 'inherit'] })
    archiveProc.stdout.pipe(tarProc.stdin)

    const [archiveResult, tarResult] = await Promise.all([
      new Promise((resolve) => {
        let err = ''
        archiveProc.stderr.on('data', (d) => (err += d))
        archiveProc.on('close', (c) => resolve({ code: c ?? 1, err }))
      }),
      new Promise((resolve) => {
        tarProc.on('close', (c) => resolve({ code: c ?? 1 }))
      })
    ])
    if (archiveResult.code !== 0) {
      headFail('git archive HEAD 失败:\n' + archiveResult.err)
    }
    if (tarResult.code !== 0) {
      headFail('tar 展开 HEAD 树失败(退出码 ' + tarResult.code + ')。')
    }

    // 摊出来的树没有 node_modules,软链指回工作区那份(见文件头注释的已知限制)。
    symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tmpDir, 'node_modules'), 'dir')

    // 摊平是否完整:tar 展开的文件数应该正好等于 HEAD 上 tracked 的文件数——不用等到
    // tsc 报错才发现「压根没展开几个文件」这种更基础的故障。
    const { code: countCode, out: countOut } = await run('git', ['ls-tree', '-r', 'HEAD', '--name-only'], {
      cwd: repoRoot
    })
    if (countCode === 0) {
      const trackedCount = countOut.split('\n').filter((l) => l.trim()).length
      // 符号链接也是 tracked 的一项(mode 120000),只数 `-type f`
      // 会少数它,每次都误报「没摊完整」。node_modules 本身就是上面造的软链,用 -path 排掉。
      const { out: findOut } = await run(
        'find',
        ['.', '(', '-type', 'f', '-o', '-type', 'l', ')', '-not', '-path', './node_modules', '-not', '-path', './node_modules/*'],
        { cwd: tmpDir }
      )
      const extractedCount = findOut.split('\n').filter((l) => l.trim()).length
      if (extractedCount !== trackedCount) {
        headFail(
          `合理性检查失败:HEAD 上 tracked ${trackedCount} 个文件,但摊出来的临时目录只有` +
            ` ${extractedCount} 个——git archive/tar 这一步没有摊完整,下面的 tsc 结果不可信。`
        )
      }
    }

    // ⚠️ HEAD 上还没有的那份 tsconfig **跳过,不算失败**。
    //    这件事会发生在"新加了一份 tsconfig、还没提交"的那一段时间里 —— 那时 HEAD 树上
    //    根本没有这个文件,tsc 会报 `error TS5058: 找不到指定的文件`,而那条红和这个脚本
    //    要查的东西(别人的半截提交)毫无关系,只会把真信号淹掉。
    const present = CONFIGS.filter(({ name, tsconfig }) => {
      if (existsSync(path.join(tmpDir, tsconfig))) return true
      console.log(`\x1b[33m· typecheck:head:${name} 跳过 —— ${tsconfig} 还没进 HEAD\x1b[0m`)
      return false
    })

    const results = await Promise.all(
      present.map(async ({ name, tsconfig }) => {
        const { code, out, err } = await run(
          'npx',
          ['tsc', '--noEmit', '-p', tsconfig, '--composite', 'false', '--listFiles'],
          { cwd: tmpDir }
        )
        const combined = out + err
        const { files, diagnosticLines } = splitListFilesOutput(combined)
        assertNoLeakage({ name, files, tmpDir, repoRoot })
        return { name, code, diagnosticLines }
      })
    )

    let anyFailed = false
    for (const { name, code, diagnosticLines } of results) {
      const ok = code === 0
      if (!ok) anyFailed = true
      const label = ok
        ? `\x1b[32m✓ typecheck:head:${name}\x1b[0m`
        : `\x1b[31m✗ typecheck:head:${name}\x1b[0m`
      console.log(label)
      if (diagnosticLines.length > 0) console.log(diagnosticLines.join('\n'))
    }

    if (anyFailed) {
      headFail(
        '上面标红的那份 tsconfig 在 HEAD 树上编译不过。这不是你工作区里的改动造成的——\n' +
          '  按 设计文档 的思路,大概率是某笔提交只捞走了\n' +
          '  自己认得的文件,跨文件的类型依赖被切断在了别人还没提交的那一半里。\n' +
          '  排查:找到最近改过相关符号的提交,看它的另一半是不是还在别人的工作区里。'
      )
    }
    console.log(`\x1b[32m✓ typecheck:head —— HEAD 树 ${present.length} 份 tsconfig 全绿\x1b[0m`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (err) {
  // 走到这里时 main() 的 finally 已经把临时目录清理掉了(见上面的说明)——现在才是
  // 打印错误、真正终止进程的地方。
  console.error('\n' + (err instanceof Error ? err.message : String(err)))
  process.exit(1)
}
