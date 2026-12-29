// added.ts 的单测 —— 设置页「添加语言」按下去之后落盘的那一段。用真实临时目录
// (`mkdtemp`),不 mock `node:fs/promises`:这个文件的全部意义就是"真的读写
// servers.json、真的和用户手写的内容共存",mock 掉就是在测 mock(照抄 catalog.test.ts
// / install.test.ts 的做法)。

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addServer, readAdded, removeServer, userSpecFile } from './added'
import { knownServers } from './known'

const dirsToClean: string[] = []
afterEach(async () => {
  await Promise.all(dirsToClean.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tmpDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  dirsToClean.push(d)
  return d
}

// 挑两条真实存在于 known.ts 表里的 id,不自己编 —— 编一个假 id 测"加成功"毫无意义,
// addServer 的红线正是"只认表里有的 id"。
const KNOWN_ID_A = 'kotlin'
const KNOWN_ID_B = 'lua'

describe('addServer / readAdded —— 往返 + 幂等', () => {
  it('加一条,readAdded 能读回来', async () => {
    const userDataDir = await tmpDir('lsp-added-roundtrip-')
    const outcome = await addServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(true)
    expect(await readAdded(userDataDir)).toEqual([KNOWN_ID_A])
  })

  it('加两次不产生重复(点两下按钮不该变成一个错误,也不该出现两条一样的)', async () => {
    const userDataDir = await tmpDir('lsp-added-idempotent-')
    const r1 = await addServer(userDataDir, KNOWN_ID_A)
    const r2 = await addServer(userDataDir, KNOWN_ID_A)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true) // 第二次不是错误
    expect(await readAdded(userDataDir)).toEqual([KNOWN_ID_A]) // 只有一条,不是两条
  })
})

describe('addServer —— 红线:不在 known 里的 id 必须被拒', () => {
  it('挑拣单子以外的 id 加不进去,ok=false 且不落盘到 added 里', async () => {
    const userDataDir = await tmpDir('lsp-added-reject-')
    const outcome = await addServer(userDataDir, 'this-id-is-not-in-the-known-table')
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBeTruthy()
    expect(await readAdded(userDataDir)).toEqual([])
  })
})

describe('removeServer —— 删', () => {
  it('能把加过的删掉', async () => {
    const userDataDir = await tmpDir('lsp-added-remove-')
    await addServer(userDataDir, KNOWN_ID_A)
    await addServer(userDataDir, KNOWN_ID_B)
    const outcome = await removeServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(true)
    expect(await readAdded(userDataDir)).toEqual([KNOWN_ID_B])
  })

  it('删一个根本没加过的 id 不炸,ok=true', async () => {
    const userDataDir = await tmpDir('lsp-added-remove-ghost-')
    const outcome = await removeServer(userDataDir, 'never-added')
    expect(outcome.ok).toBe(true)
    expect(await readAdded(userDataDir)).toEqual([])
  })
})

describe('和手写条目共存 —— 不许弄丢 servers', () => {
  it('文件里已有 { servers: [...] },加一条 added 之后 servers 原样还在', async () => {
    const userDataDir = await tmpDir('lsp-added-coexist-')
    const file = userSpecFile(userDataDir)
    const handwritten = {
      servers: [
        {
          id: 'my-custom',
          name: '我手写的',
          languages: ['x'],
          fileMatch: ['.x'],
          rootMarkers: [],
          command: { argv: ['x-lsp'] }
        }
      ]
    }
    await mkdir(join(userDataDir, 'lsp'), { recursive: true })
    await writeFile(file, JSON.stringify(handwritten, null, 2) + '\n', 'utf-8')

    const outcome = await addServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(true)

    const after = JSON.parse(await readFile(file, 'utf-8'))
    expect(after.servers).toEqual(handwritten.servers) // 手写的那条一个字段都没丢
    expect(after.added).toEqual([KNOWN_ID_A])
  })
})

describe('JSON 坏了 —— 必须拒绝写,不是覆盖(这是这个文件存在的全部理由)', () => {
  it('addServer 在解析不了的文件上 ok=false,且原文件内容原封不动', async () => {
    const userDataDir = await tmpDir('lsp-added-corrupt-')
    const file = userSpecFile(userDataDir)
    const broken = '{ this is not valid json ,,, '
    await mkdir(join(userDataDir, 'lsp'), { recursive: true })
    await writeFile(file, broken, 'utf-8')

    const outcome = await addServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBeTruthy()

    // 分辨力:如果实现在"解析失败"时退化成"当空对象处理再写",这里的文件内容
    // 会变成一份合法的 { added: ['kotlin'] },而不是用户原来那段坏 json。
    const raw = await readFile(file, 'utf-8')
    expect(raw).toBe(broken)
  })

  it('removeServer 同样拒绝写,不动坏文件', async () => {
    const userDataDir = await tmpDir('lsp-added-corrupt-remove-')
    const file = userSpecFile(userDataDir)
    const broken = '[ not an array either'
    await mkdir(join(userDataDir, 'lsp'), { recursive: true })
    await writeFile(file, broken, 'utf-8')

    const outcome = await removeServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(false)
    expect(await readFile(file, 'utf-8')).toBe(broken)
  })
})

describe('旧的顶层数组形式会被升级', () => {
  it('[ {...} ] 升级成 { servers: [...], added: [...] },原来的条目一条不少', async () => {
    const userDataDir = await tmpDir('lsp-added-upgrade-')
    const file = userSpecFile(userDataDir)
    const legacyArray = [
      {
        id: 'legacy-one',
        name: '老格式条目',
        languages: ['x'],
        fileMatch: ['.x'],
        rootMarkers: [],
        command: { argv: ['x-lsp'] }
      }
    ]
    await mkdir(join(userDataDir, 'lsp'), { recursive: true })
    await writeFile(file, JSON.stringify(legacyArray, null, 2) + '\n', 'utf-8')

    const outcome = await addServer(userDataDir, KNOWN_ID_A)
    expect(outcome.ok).toBe(true)

    const after = JSON.parse(await readFile(file, 'utf-8'))
    expect(after.servers).toEqual(legacyArray)
    expect(after.added).toEqual([KNOWN_ID_A])
  })
})

describe('落盘格式 —— 这个文件是给人手改的', () => {
  it('2 空格缩进 + 结尾换行', async () => {
    const userDataDir = await tmpDir('lsp-added-format-')
    await addServer(userDataDir, KNOWN_ID_A)
    const raw = await readFile(userSpecFile(userDataDir), 'utf-8')
    expect(raw.endsWith('\n')).toBe(true)
    // 分辨力:写成一行 JSON(JSON.stringify(base) 不带 indent 参数)的话,下面这个
    // 两格缩进的换行片段根本不会出现在输出里。
    expect(raw).toContain('\n  "added"')
    // 去掉结尾换行后再解析,内容应该和直接解析一致 —— 顺带确认这确实是合法 JSON,
    // 不是"看起来像"缩进了但其实整体不可解析。
    expect(() => JSON.parse(raw)).not.toThrow()
  })
})

// 用表里真实存在的 id 做前提假设的自检:如果 known.ts 哪天把 kotlin/lua 删了,
// 上面那些用例会变成"用一个不存在的 id 测通过路径",却不会报红 —— 这条守住前提。
describe('前提自检', () => {
  it('KNOWN_ID_A / KNOWN_ID_B 确实在 known.ts 的表里', () => {
    const ids = new Set(knownServers().map((k) => k.spec.id))
    expect(ids.has(KNOWN_ID_A)).toBe(true)
    expect(ids.has(KNOWN_ID_B)).toBe(true)
  })
})
