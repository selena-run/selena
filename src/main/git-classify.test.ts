import { describe, it, expect } from 'vitest'
import { classifyLocal, classifyNet } from './git-classify'
import { RUN_TIMEOUTS } from './git-run'

// 分类器的失效是**静默的**:分错了界面照样显示一句通顺的中文,只是那句话把人送去查完全
// 无关的方向(2026-08-10 为一句"网络慢"查了两轮 VPN,真正的原因是本地钩子跑了 93 秒)。
// 所以这里逐条钉判据 —— 表驱动,一条 stderr 对一个 kind。

describe('classifyLocal', () => {
  // 每条都是 git 真会吐的话(LC_ALL=C 下的英文原文)。
  const CASES: [string, string][] = [
    ["fatal: Unable to create '/x/.git/index.lock': File exists.", 'index-lock'],
    ['Another git process seems to be running in this repository', 'index-lock'],
    ['hint: Waiting for your editor to close the file... error: There was a problem with the editor. terminal is dumb', 'editor'],
    ['error: gpg failed to sign the data', 'gpg'],
    ['error: gpg: signing failed: Inappropriate ioctl for device', 'gpg'],
    ['error: pre-commit hook failed (add --no-verify to bypass)', 'hook'],
    ['error: Your local changes to the following files would be overwritten by checkout:', 'dirty'],
    ['error: Pulling is not possible because you have unmerged files.\nhint: needs merge', 'unmerged'],
    ['fatal: It seems that there is already a rebase-merge directory', 'in-progress'],
    ['error: cherry-pick is already in progress', 'in-progress'],
    ['fatal: your current branch does not have any commits yet', 'unborn'],
    ["fatal: You are not currently on any branch.", 'detached'],
    ["error: pathspec 'nope.txt' did not match any file(s) known to git", 'not-found'],
    ['fatal: bad revision: unknown revision or path not in the working tree', 'not-found'],
    ['nothing to commit, working tree clean', 'nothing-to-do'],
    ['fatal: 完全没见过的一句话', 'other']
  ]
  for (const [stderr, kind] of CASES) {
    it(`${kind} ← ${stderr.slice(0, 46)}…`, () => {
      const r = classifyLocal(stderr)
      expect(r.kind).toBe(kind)
      expect(r.error).not.toBe('') // 每一类都得**有话说**,空字符串等于没分类
    })
  }

  // ★ 顺序是判据的一部分:rebase 中途的失败常常同时带着 dirty / unmerged 的词,但那时候
  // 唯一有用的建议是「继续 / 跳过 / 放弃」,而不是"去暂存你的改动"。
  it('★ 更具体的规则先命中:rebase 中途 + 本地改动 → in-progress 而不是 dirty', () => {
    const both = 'error: It seems that there is already a rebase-merge directory, and your local changes would be overwritten'
    expect(classifyLocal(both).kind).toBe('in-progress')
  })

  // ★ index.lock 的含义是「**什么都没发生**」,所以重试是安全的 —— 这一条是重试逻辑的前提,
  // 分错了就会去重试一个真的做了一半的操作。
  it('★ index.lock 压过其它一切:它的 stderr 里常常还跟着别的词', () => {
    const noisy = "fatal: Unable to create '/x/.git/index.lock': File exists.\nAnother git process seems to be running; your local changes would be overwritten"
    expect(classifyLocal(noisy).kind).toBe('index-lock')
  })

  it('认不出来时把原话带上 —— 不许只剩一句「操作失败」', () => {
    const r = classifyLocal('fatal: 完全没见过的一句话')
    expect(r.kind).toBe('other')
    expect(r.error).toContain('完全没见过的一句话')
  })

  it('超时那一支报的是**这次真用的**上限', () => {
    expect(classifyLocal('', true, { ms: 300_000 }).error).toContain('300 秒')
    expect(classifyLocal('', true).error).toContain(`${RUN_TIMEOUTS.write / 1000} 秒`)
  })
})

describe('classifyNet 与 classifyLocal 的枚举不许混用', () => {
  // 两者刻意是两套 kind:同一段 stderr 在两种上下文里该说的话不一样。
  it('conflict 在联网侧说「解决冲突再继续」,在本地侧归 unmerged', () => {
    expect(classifyNet('CONFLICT (content): Merge conflict in a.txt', false).kind).toBe('conflict')
    expect(classifyLocal('error: you have unmerged files').kind).toBe('unmerged')
  })

  it('联网侧的 auth 不该出现在本地侧的枚举里', () => {
    expect(classifyNet('fatal: Authentication failed for https://example.com/', false).kind).toBe('auth')
  })
})
