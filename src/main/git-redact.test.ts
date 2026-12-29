import { describe, it, expect } from 'vitest'
import { redactArgv, redactSecrets } from './git-redact'

// 漏网是泄密;**误伤是让日志读不懂** —— 一个被打成 `***` 的分支名会让人以为自己看错了命令,
// 而 `$` 面板存在的全部意义就是"看到真正跑的是什么"。所以正例反例都要钉。

describe('redactSecrets 正例:凭据必须消失', () => {
  const CASES: [string, string][] = [
    // 最主要的一条:git 的报错会把带凭据的 URL 原样回显
    [
      "fatal: unable to access 'https://zhangsan:ghp_aaaaaaaaaaaaaaaaaaaa@github.com/o/r.git/': 403",
      'ghp_aaaaaaaaaaaaaaaaaaaa'
    ],
    ['remote: https://user:s3cr3t-p4ss@gitlab.example.com/a/b.git', 's3cr3t-p4ss'],
    ['token=ghp_bbbbbbbbbbbbbbbbbbbbbb in the log', 'ghp_bbbbbbbbbbbbbbbbbbbbbb'],
    ['github_pat_11ABCDEFG0aaaaaaaaaaaaaa', 'github_pat_11ABCDEFG0aaaaaaaaaaaaaa'],
    ['glpat-xxxxxxxxxxxxxxxxxxxx here', 'glpat-xxxxxxxxxxxxxxxxxxxx'],
    ['glrt-yyyyyyyyyyyyyyyyyyyy here', 'glrt-yyyyyyyyyyyyyyyyyyyy'],
    ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop']
  ]
  for (const [text, secret] of CASES) {
    it(`抹掉 ${secret.slice(0, 22)}…`, () => {
      const r = redactSecrets(text)
      expect(r.text).not.toContain(secret)
      expect(r.redacted).toBe(true)
    })
  }

  it('用户名保留、只抹密码 —— 否则报错读不出是谁的凭据出了问题', () => {
    const r = redactSecrets("unable to access 'https://zhangsan:pw123456@github.com/o/r.git/'")
    expect(r.text).toContain('zhangsan')
    expect(r.text).not.toContain('pw123456')
    expect(r.text).toContain(':***@')
  })
})

describe('redactSecrets 反例:这些一个字都不许动', () => {
  // ⚠️ 这一组比正例更容易写错。误伤的表现是日志读不懂,而那是另一种静默失效。
  const KEEP = [
    '/Users/zhangsan/workspace/selena',
    'git@github.com:o/r.git', // ssh 短语法,没有 :password@
    'ssh://git@github.com/o/r.git', // ssh URL,冒号后面是端口位不是密码
    'https://github.com/o/r.git', // 没有凭据的普通 URL
    'origin/feature@2',
    'zhangsan@example.com',
    'refs/remotes/origin/m1-agent-chat-ux',
    'commit 3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a',
    'fix(git-run): 缓冲溢出不要报成超时',
    '--force-with-lease',
    'HEAD~3^{commit}'
  ]
  for (const text of KEEP) {
    it(`原样保留 ${text.slice(0, 40)}`, () => {
      const r = redactSecrets(text)
      expect(r.text).toBe(text)
      expect(r.redacted).toBe(false)
    })
  }
})

describe('redactArgv', () => {
  it('任一元素被动过,整条就算 redacted', () => {
    const r = redactArgv(['push', 'https://u:pw123456@h/x.git', 'main'])
    expect(r.redacted).toBe(true)
    expect(r.argv[0]).toBe('push')
    expect(r.argv[2]).toBe('main')
    expect(r.argv[1]).not.toContain('pw123456')
  })

  it('干净的 argv 不置 redacted —— 「本来就没有」和「被抹了」必须分得开', () => {
    const r = redactArgv(['status', '--porcelain=v2', '--branch', '-z'])
    expect(r.redacted).toBe(false)
    expect(r.argv).toEqual(['status', '--porcelain=v2', '--branch', '-z'])
  })
})

describe('/g 正则的状态', () => {
  // 规则表里的 RegExp 是模块级复用的 —— 忘了重置 lastIndex 的话,第二次调用会从上次的
  // 位置接着找,表现是「同一段文本第一次抹了、第二次没抹」。这种 bug 只在连续调用时出现。
  it('连续调用同一条规则,结果一致', () => {
    const s = 'ghp_cccccccccccccccccccc'
    const a = redactSecrets(s)
    const b = redactSecrets(s)
    const c = redactSecrets(s)
    expect(a.text).toBe(b.text)
    expect(b.text).toBe(c.text)
    expect(c.redacted).toBe(true)
  })
})
