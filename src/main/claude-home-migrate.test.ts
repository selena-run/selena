// 把系统 `~/.claude` 的会话数据接进 `claude-home` —— `claude-home-migrate.ts` 的账。
//
// 这一组盯的不是「函数跑通了没有」,而是**五条只要破一次就会安静地毁掉东西**的界线:
//   1. **只搬三项**(`projects/` / `file-history/` / `history.jsonl`)。多搬一项的后果不是
//      "多搬了点东西",而是**把他的终端 CLI 弄坏**:`settings*.json`(那台机器上有 7 个变体)、
//      `CLAUDE.md`、`hooks/`、`commands/` 是他终端的配置,而 Selena 恒 `settingSources: []`
//      压根不读它们 —— 搬走纯亏。所以「配置类逐字节不动」是这一组里最硬的一条。
//   2. **同名一律不覆盖**。目标侧的同名文件只可能是"新根里已经产生过的那一份"(比如他刚建的
//      那段对话),覆盖 = 拿旧的盖掉新的,而那一段恰好是他此刻正在用的。
//   3. **目标侧不存在就整目录一次 rename**。这不只是快 —— 它是"770MB 是秒级"的全部原因;
//      退化成逐文件的话,三万次 rename 在人点了按钮之后就是一段没有进度条的空白。
//   4. **形状冲突不猜**(一边文件一边目录)。没有一种合并语义是显然对的,所以两边都不动。
//   5. **两个根是同一个时一个字节都不许动**。没设 `CLAUDE_CONFIG_DIR` 时 `claudeHomeDir()`
//      就是 `~/.claude`,那时"搬家"等于把一棵树搬到它自己身上 —— 中途任何一步失手都是真丢数据。
//
// 被测模块刻意**不 import electron**(源/目标是入参),所以这一组不 mock 任何东西:真目录、
// 真 rename、真 stat。这个文件干的事全是"真的动盘",正是最不该靠桩来验的那一类。
//
// 变异验证(逐个改 claude-home-migrate.ts 一行 → 跑本文件 → 精确还原,七个都真的变红):
//   A `MIGRATE_ENTRIES` 里加一条 `settings.json`   → 5 红(含「配置类逐字节不动」)
//   B `MIGRATE_ENTRIES` 去掉 `file-history`        → 6 红
//   C 慢路里 `if (existsSync(d)) { kept; continue }` 删掉(改成覆盖) → 2 红(含「同名不覆盖」)
//   D 快路那个 `if (!dstExists)` 关掉(永远走慢路)  → 2 红(含「整目录一次 rename」)
//   E `srcIsDir !== dstIsDir` 那支删掉(往下走)     → 1 红(「形状冲突不猜」)
//   F 慢路末尾的 `rmdirSync(src)` 删掉             → 1 红(「空壳收掉」)
//   G `resolve(from) === resolve(to)` 那道闸关掉    → 1 红(「同一个根一个字节不动」)
//
// ⚠️ F 第一次跑是**绿的**,而那是**测试的错**不是代码的错:原来那条断言拿 `-w-beta` 当样本,
//    而它在目标侧不存在 ⇒ 走的是快路,源目录消失是 `renameSync` 的功劳,压根没经过 `rmdirSync`。
//    现在那一格在目标侧先建一个**空的** `-w-beta`,逼它走下钻,这条断言才真的钉住收空壳。

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateClaudeHome, planClaudeHomeMigration } from './claude-home-migrate'
import type { ClaudeHomeItemPlan, ClaudeHomeMigrationPlan } from '../shared/claude-home'

let root = ''
/** 系统那份 */
let sys = ''
/** Selena 那份 */
let own = ''

/** 一个 uuid 形状的会话 id(`SAFE_SESSION_ID` 认的那种)。 */
const sid = (n: number): string => `0000000${n}-1111-2222-3333-444444444444`

function put(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
}

/** 账里那一项 —— **按名字取**,不按下标:下标会让"少了一项/顺序变了"表现成一个错得莫名其妙的
 *  数字断言,而按名字取会直接说"账里没有 file-history 这一项"。 */
function item(plan: ClaudeHomeMigrationPlan, name: string): ClaudeHomeItemPlan {
  const hit = plan.items.find((i) => i.name === name)
  if (!hit) throw new Error(`账里没有「${name}」这一项(items: ${plan.items.map((i) => i.name).join(', ') || '空'})`)
  return hit
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-home-migrate-'))
  sys = join(root, 'dot-claude')
  own = join(root, 'userData', 'claude-home')
  mkdirSync(sys, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** 一份"像真的"的系统 `~/.claude`:两个项目 + 检查点 + 命令历史 + **一堆不该搬的配置**。 */
function seedSystem(): void {
  // projects/<slug>/ —— 顶层 jsonl 是"多少段历史"的判据;子目录里的 jsonl 不算(见下面那条断言)
  put(join(sys, 'projects', '-w-alpha', `${sid(1)}.jsonl`), 'a1')
  put(join(sys, 'projects', '-w-alpha', `${sid(2)}.jsonl`), 'a2')
  put(join(sys, 'projects', '-w-alpha', sid(1), 'tool-results', 'big.txt'), 'tool output')
  put(join(sys, 'projects', '-w-alpha', 'memory', 'note.md'), '# 记住的事')
  put(join(sys, 'projects', '-w-beta', `${sid(3)}.jsonl`), 'b3')
  // file-history/ —— ↩ 回退要它
  put(join(sys, 'file-history', 'snap-1', 'App.tsx'), 'old source')
  // history.jsonl —— 一个文件,不是目录
  put(join(sys, 'history.jsonl'), '{"project":"/w/alpha"}\n')
  // ── 以下**一个字节都不许动** ──────────────────────────────────────────────────
  put(join(sys, 'settings.json'), '{"hooks":{}}')
  put(join(sys, 'settings.json.opus'), '{"model":"opus"}')
  put(join(sys, 'CLAUDE.md'), '# 我的终端约定')
  put(join(sys, 'hooks', 'pre.sh'), 'echo hi')
  put(join(sys, 'commands', 'x.md'), '# 命令')
  put(join(sys, 'plugins', 'p', 'SKILL.md'), '# 技能')
  put(join(sys, 'telemetry', 'blob'), 'x')
}

describe('planClaudeHomeMigration —— 动手前那张账', () => {
  it('三项各自的账 + 合计;顶层 jsonl 才算「一段」', () => {
    seedSystem()
    const plan = planClaudeHomeMigration(sys, own)
    expect(plan.sameRoot).toBe(false)
    expect(plan.items.map((i) => i.name)).toEqual(['projects', 'file-history', 'history.jsonl'])
    // 5 个文件:2 段 jsonl + tool-results/big.txt + memory/note.md + beta 那段
    expect(item(plan, 'projects').files).toBe(5)
    // ⚠️ 3 段,不是 5 —— `tool-results/big.txt` 和 `memory/note.md` 不是会话
    //    (判据同 countProjectSessions:只数每个项目目录**顶层**的 `<uuid>.jsonl`)。
    expect(item(plan, 'projects').sessions).toBe(3)
    expect(item(plan, 'file-history').files).toBe(1)
    expect(item(plan, 'history.jsonl').files).toBe(1)
    expect(item(plan, 'history.jsonl').sessions).toBe(0) // 命令历史不是"会话"
    expect(plan.sessions).toBe(3)
    expect(plan.files).toBe(7)
    expect(plan.bytes).toBeGreaterThan(0)
  })

  it('系统那侧没有某一项 ⇒ 那一项 exists:false、账为 0(不是错误)', () => {
    put(join(sys, 'history.jsonl'), 'x')
    const plan = planClaudeHomeMigration(sys, own)
    expect(plan.items.map((i) => i.exists)).toEqual([false, false, true])
    expect(plan.sessions).toBe(0)
  })

  it('目标侧已有同名项 ⇒ collides 标出来(界面靠它说"会合并、不覆盖")', () => {
    seedSystem()
    put(join(own, 'projects', '-w-alpha', `${sid(9)}.jsonl`), 'new')
    const plan = planClaudeHomeMigration(sys, own)
    expect(item(plan, 'projects').collides).toBe(true)
    expect(item(plan, 'file-history').collides).toBe(false)
  })

  it('两个根是同一个 ⇒ sameRoot + 其余全零(不给一颗什么都不干的按钮)', () => {
    seedSystem()
    const plan = planClaudeHomeMigration(sys, join(sys, '.', ''))
    expect(plan.sameRoot).toBe(true)
    expect(plan.items).toEqual([])
    expect(plan.files).toBe(0)
    expect(plan.sessions).toBe(0)
  })
})

describe('migrateClaudeHome —— 真的搬', () => {
  it('整目录一次 rename(目标侧不存在时):moved 全部计入 fast', () => {
    seedSystem()
    const r = migrateClaudeHome(sys, own)
    expect(r.failed).toBe(0)
    expect(r.kept).toBe(0)
    expect(r.moved).toBe(7)
    // ⚠️ 这一条钉的是**方式**不是结果:三项在目标侧都不存在 ⇒ 三次 rename 搬完 7 个文件。
    //    退化成逐文件也能搬对,但 770MB 就不再是秒级的了。
    expect(r.fast).toBe(7)
    expect(existsSync(join(own, 'projects', '-w-alpha', `${sid(1)}.jsonl`))).toBe(true)
    expect(existsSync(join(own, 'projects', '-w-alpha', 'memory', 'note.md'))).toBe(true)
    expect(existsSync(join(own, 'file-history', 'snap-1', 'App.tsx'))).toBe(true)
    expect(readFileSync(join(own, 'history.jsonl'), 'utf8')).toBe('{"project":"/w/alpha"}\n')
    // 源那侧那三项没了
    expect(existsSync(join(sys, 'projects'))).toBe(false)
    expect(existsSync(join(sys, 'history.jsonl'))).toBe(false)
  })

  it('配置类**一个字节都没动** —— 这一条破了就是把他的终端弄坏', () => {
    seedSystem()
    migrateClaudeHome(sys, own)
    // 源那侧原样都在
    expect(readFileSync(join(sys, 'settings.json'), 'utf8')).toBe('{"hooks":{}}')
    expect(readFileSync(join(sys, 'settings.json.opus'), 'utf8')).toBe('{"model":"opus"}')
    expect(readFileSync(join(sys, 'CLAUDE.md'), 'utf8')).toBe('# 我的终端约定')
    expect(readFileSync(join(sys, 'hooks', 'pre.sh'), 'utf8')).toBe('echo hi')
    expect(readFileSync(join(sys, 'commands', 'x.md'), 'utf8')).toBe('# 命令')
    expect(readFileSync(join(sys, 'plugins', 'p', 'SKILL.md'), 'utf8')).toBe('# 技能')
    expect(readFileSync(join(sys, 'telemetry', 'blob'), 'utf8')).toBe('x')
    // 目标那侧压根没有它们
    expect(readdirSync(own).sort()).toEqual(['file-history', 'history.jsonl', 'projects'])
  })

  it('撞名的项目目录下钻合并:新根那一段留着,旧的搬进来', () => {
    seedSystem()
    put(join(own, 'projects', '-w-alpha', `${sid(9)}.jsonl`), 'the new one')
    const r = migrateClaudeHome(sys, own)
    expect(r.failed).toBe(0)
    expect(r.moved).toBe(7)
    // ⚠️ **下钻只发生在真正撞名的那一层**:`projects/` 撞 → 下钻,`-w-alpha` 撞 → 下钻,
    //    到这一层只有两段顶层 jsonl 是逐个搬的(2);而 alpha 里的 `memory/`、`<uuid>/` 在目标侧
    //    并不存在 ⇒ 它们各自还是一次整目录 rename。加上 beta / file-history / history.jsonl,
    //    快路一共 5 个文件。这一条钉的就是"撞名不会连累整棵子树退化成逐文件"。
    expect(r.fast).toBe(5)
    const alpha = readdirSync(join(own, 'projects', '-w-alpha')).sort()
    expect(alpha).toEqual([`${sid(1)}.jsonl`, `${sid(2)}.jsonl`, `${sid(9)}.jsonl`, sid(1), 'memory'].sort())
    expect(readFileSync(join(own, 'projects', '-w-alpha', `${sid(9)}.jsonl`), 'utf8')).toBe('the new one')
  })

  it('同名文件不覆盖:目标那份原样留着,源那份也留在原处并计入 kept', () => {
    seedSystem()
    put(join(own, 'projects', '-w-alpha', `${sid(1)}.jsonl`), '新根里已经有的那份')
    const r = migrateClaudeHome(sys, own)
    expect(r.kept).toBe(1)
    expect(readFileSync(join(own, 'projects', '-w-alpha', `${sid(1)}.jsonl`), 'utf8')).toBe('新根里已经有的那份')
    // 源那份**没被删** —— 让人自己看,而不是悄悄丢掉
    expect(readFileSync(join(sys, 'projects', '-w-alpha', `${sid(1)}.jsonl`), 'utf8')).toBe('a1')
  })

  it('history.jsonl 目标侧已有 ⇒ kept,两侧内容都不动', () => {
    seedSystem()
    put(join(own, 'history.jsonl'), '新根自己的命令历史\n')
    const r = migrateClaudeHome(sys, own)
    expect(r.kept).toBe(1)
    expect(readFileSync(join(own, 'history.jsonl'), 'utf8')).toBe('新根自己的命令历史\n')
    expect(readFileSync(join(sys, 'history.jsonl'), 'utf8')).toBe('{"project":"/w/alpha"}\n')
  })

  it('形状冲突不猜:源是目录、目标同名是文件 ⇒ skipped,两边都不动', () => {
    seedSystem()
    put(join(own, 'projects'), '这居然是个文件')
    const r = migrateClaudeHome(sys, own)
    expect(r.skipped).toBe(1)
    expect(readFileSync(join(own, 'projects'), 'utf8')).toBe('这居然是个文件')
    expect(existsSync(join(sys, 'projects', '-w-alpha', `${sid(1)}.jsonl`))).toBe(true)
  })

  it('搬空了就把空壳收掉 —— 不留一堆空目录让人以为那些项目还有历史', () => {
    seedSystem()
    put(join(own, 'projects', '-w-alpha', `${sid(1)}.jsonl`), 'x') // 逼 alpha 走下钻那条路
    // ⚠️ beta 在目标侧建一个**空目录**,逼它也走下钻 —— 否则它走快路(整目录 rename),源目录
    //    消失是 rename 的功劳,和"收空壳"无关。第一版就是这么写的,`rmdirSync` 那行删掉照样全绿。
    mkdirSync(join(own, 'projects', '-w-beta'), { recursive: true })
    migrateClaudeHome(sys, own)
    // alpha 里那份撞名的留下了 ⇒ 目录非空 ⇒ 不该删
    expect(existsSync(join(sys, 'projects', '-w-alpha'))).toBe(true)
    expect(readdirSync(join(sys, 'projects', '-w-alpha'))).toEqual([`${sid(1)}.jsonl`])
    // beta 是下钻搬空的 ⇒ 空壳该收掉
    expect(existsSync(join(own, 'projects', '-w-beta', `${sid(3)}.jsonl`))).toBe(true)
    expect(existsSync(join(sys, 'projects', '-w-beta'))).toBe(false)
  })

  it('两个根是同一个 ⇒ 一个字节都不动,并给一句人话', () => {
    seedSystem()
    const before = readdirSync(sys).sort()
    const r = migrateClaudeHome(sys, sys)
    expect(r.moved).toBe(0)
    expect(r.failed).toBe(0)
    expect(r.note).toContain('同一个')
    expect(readdirSync(sys).sort()).toEqual(before)
    expect(readFileSync(join(sys, 'projects', '-w-alpha', `${sid(1)}.jsonl`), 'utf8')).toBe('a1')
  })

  it('系统那份压根不存在 ⇒ 给一句人话,不抛', () => {
    const r = migrateClaudeHome(join(root, 'nope'), own)
    expect(r.moved).toBe(0)
    expect(r.note).toContain('不存在')
  })
})
