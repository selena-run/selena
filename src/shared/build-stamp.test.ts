// 形状校验 + 那句人话。产出侧的判据在 `scripts/build-stamp.test.mjs`(两边刻意分开:
// 那边跑在 node 脚本语境里,这边跑在 app 语境里,而**两边的 formatBuildStamp 必须说同一句话**
// —— 这条由本文件最后那组测试钉住)。

import { describe, it, expect } from 'vitest'
import { coerceBuildStamp, formatBuildStamp, type BuildStamp } from './build-stamp'
// @ts-expect-error -- 没有 .d.ts 的构建脚本。刻意 import 它:见文件末那组"两边说同一句话"。
import { formatBuildStamp as formatFromBuildScript } from '../../scripts/build-stamp.mjs'

const ok: BuildStamp = { srcHash: 'abc123def456', builtAt: '2026-10-09T00:00:00.000Z', git: null }

describe('coerceBuildStamp —— 盘上读来的 JSON 一律 UNTRUSTED', () => {
  it('完整的一份原样通过', () => {
    const raw = { srcHash: 'a1', builtAt: 'b', git: { sha: 'd', branch: 'main', dirty: false } }
    expect(coerceBuildStamp(raw)).toEqual(raw)
  })

  it.each([
    ['null', null],
    ['字符串', 'abc'],
    ['数组', []],
    ['缺 srcHash', { builtAt: 'b' }],
    ['srcHash 是空串', { srcHash: '', builtAt: 'b' }],
    ['srcHash 是数字', { srcHash: 1, builtAt: 'b' }],
    ['缺 builtAt', { srcHash: 'a' }]
  ])('认不出就 null:%s', (_name, raw) => {
    expect(coerceBuildStamp(raw)).toBeNull()
  })

  // ★ 少了「三个字段缺一就整个当没有 git」那一行会红。半份 git 信息(比如有 sha 没 dirty)
  //   会被格式化成一个看起来正常的 `deadbee@main` —— 而那正好是在工作区脏的时候谎报"干净"。
  it.each([
    ['缺 dirty', { sha: 'd', branch: 'main' }],
    ['缺 branch', { sha: 'd', dirty: false }],
    ['缺 sha', { branch: 'main', dirty: false }],
    ['dirty 是字符串', { sha: 'd', branch: 'main', dirty: 'false' }],
    ['git 是字符串', 'main']
  ])('★ git 不完整 → 整块丢掉当没有,不拼半份:%s', (_name, git) => {
    const r = coerceBuildStamp({ srcHash: 'a', builtAt: 'b', git })
    expect(r).not.toBeNull()
    expect(r?.git).toBeNull()
  })

  // 没有 git 字段本身是**正常状态**(验证镜像里没有 .git),不该因此把整个戳作废。
  it('完全没有 git 字段 → 戳仍然有效', () => {
    expect(coerceBuildStamp({ srcHash: 'a', builtAt: 'b' })).toEqual({ srcHash: 'a', builtAt: 'b', git: null })
  })
})

describe('formatBuildStamp', () => {
  // ★ 「没有戳」和「有戳但没 git」合并成一句的话,一个根本没经过 build 的产物会被读成
  //   "正常的、只是没 git 信息",而前者恰恰是唯一该停下来的那一档。
  it('★ 没有戳 ≠ 没有 git:两句话必须不同,且前者点明不是 build 打的', () => {
    const noStamp = formatBuildStamp(null)
    const noGit = formatBuildStamp(ok)
    expect(noStamp).toContain('不是 npm run build 打的')
    expect(noGit).not.toBe(noStamp)
    expect(noGit).toContain('无 git')
  })

  it('有戳时 srcHash 一定出现(它是主键,人就是拿它比对的)', () => {
    expect(formatBuildStamp(ok)).toContain('abc123def456')
  })

  // ★ 少了 dirty 标记会红。脏工作区下 sha 描述的是上一次提交,而你调的是未提交的改动 ——
  //   不标出来,这行字会把"我跑的就是这个 commit"这个错误结论画得很确定。
  it('★ 脏工作区要标出来', () => {
    const dirty = formatBuildStamp({ ...ok, git: { sha: 'deadbee', branch: 'main', dirty: true } })
    const clean = formatBuildStamp({ ...ok, git: { sha: 'deadbee', branch: 'main', dirty: false } })
    expect(dirty).toContain('+脏')
    expect(clean).not.toContain('脏')
  })
})

// ★ 这组钉的是**两份实现说同一句话**。那句话有两个副本是没办法的事:build 脚本是纯 node
//   `.mjs`(不进产物、不能 import ts),app 侧是 `.ts`。而这个戳的**全部用途**就是拿三处
//   打出来的字符串互相比对 —— 「build 收尾那行」「主进程启动那行」「关于页那行」。
//   两份实现只要漂移一个字,比对就从"一眼看出不一样"退化成"看起来不一样但不知道是不是
//   排版差异",而那正是它本该消灭的那种犹豫。
describe('两边说同一句话(scripts/*.mjs ↔ shared/*.ts)', () => {
  it.each<[string, BuildStamp | null]>([
    ['没有戳', null],
    ['没有 git', ok],
    ['干净', { ...ok, git: { sha: 'deadbee', branch: 'main', dirty: false } }],
    ['脏', { ...ok, git: { sha: 'deadbee', branch: 'feat/x', dirty: true } }]
  ])('★ %s', (_name, s) => {
    expect(formatFromBuildScript(s)).toBe(formatBuildStamp(s))
  })
})
