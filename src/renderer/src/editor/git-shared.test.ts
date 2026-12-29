import { readFileSync } from 'fs'
import { describe, it, expect } from 'vitest'
import { GIT_STATUS_LABEL, friendlyGitError, mergeRefBadges, refBadge, timeAgo } from './git-shared'

// 抽件这一步的验收标准是**行为完全不变**,所以这里钉的是那几条原本硬编码在 git.tsx 里的
// 判据。它们同时是两套界面(经典 / magit)共用的 —— 改一处就是改两处,那正是抽出来的理由。

describe('friendlyGitError', () => {
  // ⚠️ 判据是**英文子串**,这是 gitEnv() 把 LC_ALL 钉死在 C 的全部理由(main/git-run.ts)。
  // 中文 locale 下这五条一条都不匹配,而失效是静默的:面板上直接甩一段生的 git 输出。
  const CASES: [string, string][] = [
    ['*** Please tell me who you are.\n\nRun\n  git config --global user.email', '署名'],
    ["error: Your local changes to the following files would be overwritten by checkout:", '未提交的改动'],
    ["error: The branch 'x' is not fully merged.", '未合并'],
    ['nothing to commit, working tree clean', '没有可提交'],
    ["fatal: a branch named 'x' already exists", '同名分支']
  ]
  for (const [stderr, expected] of CASES) {
    it(`认得出:${expected}`, () => {
      expect(friendlyGitError(stderr)).toContain(expected)
    })
  }

  it('认不出来时原样带上(而不是吞成一句「操作失败」)', () => {
    expect(friendlyGitError('fatal: 完全没见过的一句话')).toContain('完全没见过的一句话')
  })

  it('太长的原文要截断 —— 一段几千字的 stderr 会把面板撑爆', () => {
    const long = 'x'.repeat(500)
    const out = friendlyGitError(long)
    expect(out.length).toBeLessThan(320)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('refBadge', () => {
  it('四种装饰各归各的', () => {
    expect(refBadge('tag: v1.0')).toEqual({ label: 'v1.0', kind: 'tag' })
    expect(refBadge('HEAD -> main')).toEqual({ label: 'main', kind: 'head' })
    expect(refBadge('HEAD')).toEqual({ label: 'HEAD', kind: 'head' })
    expect(refBadge('origin/main')).toEqual({ label: 'origin/main', kind: 'remote' })
    expect(refBadge('feature-x')).toEqual({ label: 'feature-x', kind: 'branch' })
  })
  // 判据是"含不含斜杠",所以带斜杠的**本地**分支会被认成远程 —— 已知的近似,记在这儿
  // 免得下次有人当 bug 去改:%D 里本地与远程分支长得一样,真要分清得另跑一条 for-each-ref。
  it('已知近似:带斜杠的本地分支会被当成远程', () => {
    expect(refBadge('feat/login').kind).toBe('remote')
  })
})

describe('mergeRefBadges', () => {
  it('当前分支和它的同名远程跟踪分支合并成一个 merged 徽章', () => {
    expect(mergeRefBadges(['HEAD -> online', 'origin/online'])).toEqual([
      { kind: 'merged', ns: 'origin/', name: 'online', nameKind: 'head' }
    ])
  })

  it('非当前的本地分支也一样合并,nameKind 是 branch', () => {
    expect(mergeRefBadges(['feature', 'origin/feature'])).toEqual([
      { kind: 'merged', ns: 'origin/', name: 'feature', nameKind: 'branch' }
    ])
  })

  it('名字对不上的不合并,各画各的', () => {
    expect(mergeRefBadges(['HEAD -> main', 'origin/release'])).toEqual([
      { kind: 'head', label: 'main' },
      { kind: 'remote', label: 'origin/release' }
    ])
  })

  it('标签永远单独一档,不参与合并', () => {
    expect(mergeRefBadges(['HEAD -> main', 'origin/main', 'tag: v1.0'])).toEqual([
      { kind: 'merged', ns: 'origin/', name: 'main', nameKind: 'head' },
      { kind: 'tag', label: 'v1.0' }
    ])
  })

  it('两个远程都跟着同一个本地分支:只合并第一个,第二个照画完整的远程 ref', () => {
    expect(mergeRefBadges(['main', 'origin/main', 'upstream/main'])).toEqual([
      { kind: 'merged', ns: 'origin/', name: 'main', nameKind: 'branch' },
      { kind: 'remote', label: 'upstream/main' }
    ])
  })

  it('空数组照旧', () => {
    expect(mergeRefBadges([])).toEqual([])
  })
})

describe('timeAgo', () => {
  const now = Math.floor(Date.now() / 1000)
  it('各档的说法', () => {
    expect(timeAgo(now)).toBe('刚刚')
    expect(timeAgo(now - 120)).toBe('2 分钟前')
    expect(timeAgo(now - 7200)).toBe('2 小时前')
    expect(timeAgo(now - 86400 * 3)).toBe('3 天前')
  })
  it('超过一个月退回绝对日期(相对时间到那儿就没意义了)', () => {
    expect(timeAgo(now - 86400 * 400)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
  it('未来的时间戳不给出负数(时钟偏了也不能显示「-3 分钟前」)', () => {
    expect(timeAgo(now + 3600)).toBe('刚刚')
  })
})

describe('GIT_STATUS_LABEL', () => {
  it('六种状态字都有中文名 —— 缺一个的话界面上会出现一个空白徽章', () => {
    for (const k of ['M', 'A', 'D', 'R', 'U', 'C'] as const) {
      expect(GIT_STATUS_LABEL[k]).toBeTruthy()
    }
  })
})

// ── 「这一下会发生什么」只许有一份 ────────────────────────────────────────────
//
// 「这一下会发生什么」的说辞(危险确认、指路文案)只有一处,界面不许自己再写一份,否则必然漂。
// magit 不在此列:它照搬原生 magit 的提问和措辞。
//
// 为什么用扫源码而不是"两边都调同一个函数"这种约定:约定不会报错。下一个人在 git.tsx 里
// 直接写一句 `丢掉 3 个文件的全部改动` 之后,两处从此说不一样的话,而**测试全绿**。
// 扫源码是唯一能在那一刻变红的东西。
describe('危险确认 / 退路的说辞:只在 git-shared 里有字面量', () => {
  /**
   * 读一个源文件,**整行注释先扔掉**。
   *
   * ⚠️ 这不是把尺子放松。要防的是**用户看得见的那句话**漂,而注释漂不进界面 —— 相反,
   * 「页脚打出 `git stash apply <sha>`」这类讲清机制的注释正是该留着的东西,把它们也判成
   * 违规只会逼下一个人去写更含糊的注释,或者干脆把这条测试删掉。
   * 只扔整行注释、不做通用的注释剥离:后者要正确处理字符串里的 `//`,而写歪了就是**静默**
   * 放过一处真的重复。行尾注释因此还会被扫到 —— 那是刻意留的一点严格。
   */
  const read = (p: string): string =>
    readFileSync(new URL(p, import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
      .join('\n')
  const SHARED = read('./git-shared.ts')
  // 界面的源码。扫的是**它**,不是 git-shared 自己(那儿正是唯一该有字面量的地方)。
  const SURFACES: [string, string][] = [
    ['git.tsx(经典面板)', read('./git.tsx')]
  ]
  /**
   * 每条取那句话里**最不可能被别的语境用到**的一小截。
   *
   * ⚠️ 取整句会漏:同一个意思重写一遍(「没提交的改动会丢」↔「没提交的东西会丢」)正是漂移
   * 本身,而整句匹配对它一无所知。取短片段则会把"提到这件事的注释"也判成违规 —— 那是
   * 刻意的:注释里复述一遍危险文案,下一次改动同样只会改一边。
   */
  const FRAGMENTS = [
    '之后只能强推',
    '个文件的全部改动',
    '没提交的东西会丢',
    '没提交的改动会被覆盖',
    '(不可逆)',
    '会覆盖远端上别人的提交',
    '已解掉的冲突全部作废',
    '文件**留在盘上**',
    'git stash apply ',
    '回得去:git reset --hard'
  ]
  for (const frag of FRAGMENTS) {
    it(`「${frag}」在 git-shared 里`, () => {
      expect(SHARED).toContain(frag)
    })
    for (const [name, src] of SURFACES) {
      it(`「${frag}」没有在 ${name} 里再写一遍`, () => {
        expect(src).not.toContain(frag)
      })
    }
  }
})
