// 源码卫生 —— 一条约定单测,守的是"文件还看得见吗"。
//
// 起因(2026-08-03):`src/shared/remote.ts` 里有个字符类为了省事贴了**字面**控制字符,
// 其中包含一个真的 NUL。功能完全正常,但 git 和 grep 从此把整个文件当**二进制**:
// `git diff --stat` 只显示 `Bin 10362 -> 11808 bytes`,`grep` 一行都搜不到。
// 症状不像 bug,像"这个文件怎么搜不着了" —— 而正在改它的人会直接被卡住。
//
// 所以规矩是:控制字符一律写 `\u` 转义。这条本身可以是纪律,但纪律会忘,而代价是隐形的,
// 所以做成机制。

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const EXT = /\.(ts|tsx|mjs|js|css|sh|json|md)$/
const DIRS = ['src', 'e2e', 'scripts']

/**
 * 没有 git 时的口径:自己走目录。
 *
 * ⚠️ 这不是"降级到猜",而是**没有 git 时唯一可能的口径** —— 下面那句"忽略规则只有 git
 *    说了算"的前提是有一个 git 仓库,树里没有 `.git` 的时候那句话无从谈起。
 *    代价是会看到 git 忽略的文件;但这两条判据(裸 NUL、CSS 选择器里的中文)对**任何**
 *    源码文件都成立,多看几个只会更严,不会误判。
 */
function walkSources(root: string): string[] {
  const found: string[] = []
  const rec = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      // `.` 开头的一律不进(.git/.vite/.cache),node_modules 更不用说 —— 走进去要几十秒。
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) rec(p)
      else if (EXT.test(e.name)) found.push(p)
    }
  }
  for (const d of DIRS) {
    try {
      rec(join(root, d))
    } catch {
      // 这一棵不在就算了(比如只解出了 src 的精简树)
    }
  }
  return found
}

/**
 * 仓库里的源码。用 git ls-files 而不是自己走目录:忽略规则只有 git 说了算。
 *
 * ⚠️ **`--others --exclude-standard` 不能省**(2026-09-04 踩到,是新加的 safeStorage 那条把它
 *    照出来的):光 `ls-files` 只列**已跟踪**的,于是**还没提交的新文件完全不受这几条规矩管**
 *    —— 而那恰恰是它们最该管的时候(实测那一刻:11 个文件在射程外,包括刚写的
 *    `src/main/secret-box.ts` 本身)。顺带还有个更阴的后果:下面那条回落是自己走目录、**什么
 *    都扫**,于是同一份代码在仓库里和在验证镜像里扫的文件集不一样,一条规矩可能只在其中一边
 *    红。`--exclude-standard` 保住了"忽略规则归 git 管"这一条,out/、dist/ 照旧不进来。
 *
 * ⚠️ 但**不能假定跑在 git 仓库里**(2026-09-04 踩到):自举重装那条流(设计文档
 *    §11)在宿主的**验证镜像**里跑 `npm test`,而那份镜像是 rsync 过去的裸树,**没有 `.git`**
 *    —— 于是这两条无条件红,把重装闸死死拦住,而代码本身一点问题都没有。
 *    git 跑不起来就退回自己走目录(见 `walkSources` 上那段)。
 */
function trackedSources(): string[] {
  const root = join(__dirname, '..', '..')
  let out: string
  try {
    // stderr 丢掉:不是 git 仓库时 git 会往 stderr 喊一句,而那属于**预期内**的一条路,
    // 不该混进测试输出里让人以为出事了。
    out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', ...DIRS], {
      encoding: 'utf8',
      maxBuffer: 8 << 20,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return walkSources(root)
  }
  return out
    .split('\0')
    .filter((p) => EXT.test(p))
    .map((p) => join(root, p))
}

describe('源码卫生', () => {
  // ★ 这条守的是**上面那两条别空转**。它们的断言都是 `expect(bad).toEqual([])` ——
  //   `trackedSources()` 要是回了空数组,一样绿,而且绿得毫无察觉。以前只有 git 一条路时
  //   这个洞还算小;2026-09-04 加了目录遍历回落之后**变成两条路都可能悄悄回空**,必须钉住。
  //   口径参考(2026-09-04 实测,`--others` 那条修完之后):git 1034 个 / 遍历 1035 个,css 都是 4 个。
  //   两条路只差 1 个,而修之前差 11 个 —— 这个差就是"新文件在提交前不受管"的大小。
  it('★ 列得出源码文件 —— 一个都列不出的话下面两条是空转的', () => {
    const all = trackedSources()
    expect(all.length).toBeGreaterThan(500)
    // css 单独钉:下面那条 CSS 判据先 `.filter(p => p.endsWith('.css'))`,
    // 一个 css 都没有的话它照样绿,而那正是它要守的东西。
    expect(all.filter((p) => p.endsWith('.css')).length).toBeGreaterThan(0)
  })

  it('没有任何源码文件含裸 NUL(有的话 git/grep 会把它当二进制)', () => {
    const bad = trackedSources().filter((p) => {
      // ⚠️ 已登记但盘上没有的要跳过,不能让它把这条测试变红:并行会话删掉一个文件、
      // 还没提交时,`git ls-files` 里它仍在,而这条测试跟那件事一点关系都没有。
      try {
        return readFileSync(p).includes(0)
      } catch {
        return false
      }
    })
    // 报路径而不是只报个数 —— 这条红了的时候,人要的就是"哪个文件"。
    expect(bad).toEqual([])
  })

  // ── CSS 选择器里的游离中文 ────────────────────────────────────────────────
  //
  // 起因(2026-08-10):`style.css` 里一条注释前面粘进了两个字 ——
  //
  //     打开/* 关掉 iOS 的文字自动放大 */
  //     html { -webkit-text-size-adjust: 100%; }
  //
  // CSS 不会为此报任何错:游离的 `打开` 被当成选择器的开头,注释跳过,紧跟着的 `html`
  // 被吞进**同一个选择器**里,编译产物是 `打开 html{...}` —— 一个永远匹配不到东西的
  // 后代选择器。表现是"这条规则改了完全没反应",而 build、lint、单测全绿。
  // 那次是用户连报两轮"字体怎么又变大了"才查出来的。
  //
  // 判据只看**选择器**:注释里、`content:"…"` 里的中文都是正常的(这份代码库的注释全是
  // 中文),所以先把注释和字符串字面量剥掉,再看每个 `{` 前面那一段。
  // 码位写成转义:这个区间要覆盖全角空格 U+3000,而它作为字面量会被 eslint 的
  // no-irregular-whitespace 判成 error(那条规则默认也管正则里的空白)。
  const CJK = /[\u{3400}-\u{9FFF}\u{3000}-\u{303F}\u{FF00}-\u{FFEF}]/u

  /** 剥掉注释和字符串字面量 —— 中文在这两处合法,只有落到选择器上才是错的。 */
  function stripCommentsAndStrings(css: string): string {
    return css
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/'(?:[^'\\]|\\.)*'/g, "''")
  }

  /** 每个 `{` 之前那一段就是它的选择器(上一个 `}` 之后到这儿)。 */
  function selectorsOf(css: string): string[] {
    return stripCommentsAndStrings(css)
      .split('{')
      .map((seg) => seg.slice(seg.lastIndexOf('}') + 1).trim())
      .filter(Boolean)
  }

  it('★ CSS 选择器里没有游离的中文(有的话整条规则静默失效,还不报错)', () => {
    const bad: string[] = []
    for (const p of trackedSources().filter((p) => p.endsWith('.css'))) {
      let css: string
      try {
        css = readFileSync(p, 'utf8')
      } catch {
        continue // 同上:并行会话删掉、还没提交的文件跟这条测试无关
      }
      for (const sel of selectorsOf(css)) {
        // 一条选择器通常很短;截一段报出来,够人一眼定位。
        if (CJK.test(sel)) bad.push(`${p.split('/').slice(-2).join('/')}: ${sel.slice(0, 60)}`)
      }
    }
    expect(bad).toEqual([])
  })

  // ── 谁可以 import electron 的 safeStorage ──────────────────────────────────
  //
  // 起因(2026-09-04):换掉 safeStorage 那一轮(理由见 `src/main/secret-box.ts` 头注 ——
  // 一句话:它会让每次重装后首启弹一次钥匙串授权框,而 `harness-secrets.ts` 锁着的正是执行
  // 节点的令牌,不输密码就连不回 VM)改了五个密钥面,**漏了第六处**:`phone-ipc.ts` 里一个
  // 没有任何调用方的 `remoteSecureStorageAvailable()`。
  //
  // 它当时没造成症状,纯属运气 —— 因为没人调。但它是颗踩上就复发的雷:签名看着人畜无害
  // ("就问一句能不能用"),而 macOS 上 `safeStorage.isEncryptionAvailable()` **不是探测** ——
  // 底下是 `OSCrypt::IsEncryptionAvailable()` → `GetEncryptionKey()` →
  // `KeychainPassword::GetPassword()` → `SecItemCopyMatching`,问一句就弹框。
  //
  // 所以规矩是:**全仓只有 `src/main/secret-box.ts` 能碰它**,别处一律走 `secretBox`。
  // 这条本身可以是纪律,但上面那次证明了纪律会漏一处,而漏掉的代价(弹框回来、自举重装断在
  // 连不回 VM 上)跟"改对了"之间没有任何中间状态。所以做成机制。
  //
  // 2026-09-04 后记:`secret-box.ts` 里那套"双读旧密文回落给 safeStorage"的过渡逻辑也删了
  // (单用户单机应用,迁移只会发生一次,已经在这台唯一的机器上完成并验证过 —— 详见
  // `secret-box.ts` 头注)。也就是说**全仓现在没有任何一处该 import 它**——判据从"恰好是
  // 白名单里那两个文件"收紧成"一个都不该有"。
  //
  // ★ 地板内建在断言里:判据是「恰好等于空数组」。检测逻辑要是写坏了、把所有文件都判成
  //   "没 import",光靠这条测不出来 —— 靠上面那条"列得出源码文件"顶住(它会先红)。
  it('★ 全仓没有任何一处 import electron 的 safeStorage(碰它 = 钥匙串弹框回来)', () => {
    const root = join(__dirname, '..', '..')
    // 只看 import 语句,不看注释 —— 这个仓库里到处都在注释里提 safeStorage(讲的正是
    // "为什么不用它"),按裸词搜的话这条会被自己的文档淹掉。
    const IMPORTS_IT = /^\s*import\s[^\n]*\bsafeStorage\b[^\n]*\sfrom\s+['"]electron['"]/m
    const importers = trackedSources()
      .filter((p) => /\.tsx?$/.test(p))
      .filter((p) => {
        try {
          return IMPORTS_IT.test(readFileSync(p, 'utf8'))
        } catch {
          return false // 同上:并行会话删掉、还没提交的文件跟这条测试无关
        }
      })
      .map((p) => p.slice(root.length + 1))
      .sort()
    expect(importers).toEqual([])
  })
})
