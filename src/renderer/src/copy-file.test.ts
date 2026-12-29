// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { FsEntry } from '../../shared/fs'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { copyFileAs } = await import('./copy-file')

const TREE: Record<string, FsEntry[]> = {
  '': [
    { name: 'docs', type: 'dir', size: 0 },
    { name: 'src', type: 'dir', size: 0 }
  ],
  src: [{ name: 'app.ts', type: 'file', size: 0 }],
  docs: [{ name: 'a.md', type: 'file', size: 0 }]
}
const onDisk = (p: string): boolean => {
  const cut = p.lastIndexOf('/')
  return (TREE[p.slice(0, Math.max(0, cut))] ?? []).some((e) => e.name === p.slice(cut + 1))
}

async function run(typed: string | null, { path = 'src/app.ts', text = '此刻的' as string | null, yes = true, ok = true } = {}) {
  const log: string[] = []
  const ask = vi.fn(async () => typed)
  const said = await copyFileAs(path, {
    ask,
    text: async (p) => (log.push(`读:${p}`), text),
    list: async (d) => TREE[d] ?? [],
    exists: async (p) => onDisk(p),
    confirm: async (title, _label, p) => {
      log.push(`问:${title} ${p}`)
      return yes
    },
    write: async (p, t) => {
      log.push(`写:${p}=${t}`)
      return { ok }
    }
  })
  return { said, log, ask }
}

describe('copyFileAs', () => {
  it('★ 默认填着当前路径;写到新路径,说一句,人还在原来那份', async () => {
    const r = await run('src/copy.ts')
    expect(r.ask).toHaveBeenCalledWith('src/app.ts')
    expect(r).toMatchObject({ said: '已复制一份到 src/copy.ts', log: ['读:src/app.ts', '写:src/copy.ts=此刻的'] })
  })

  it('填一个目录 = 放进去,名字照旧;项目外的文件默认只填名字', async () => {
    expect((await run('docs')).log).toContain('写:docs/app.ts=此刻的')
    expect((await run('hosts', { path: '/etc/hosts' })).ask).toHaveBeenCalledWith('hosts')
  })

  it('★ 填的就是它自己:不写,说一句', async () => {
    expect(await run('src/app.ts')).toMatchObject({ said: '「src/app.ts」就是它自己,换个名字才是复制', log: ['读:src/app.ts'] })
  })

  it('★ 已经有了 / 目录还没有:先问;说不就一个字节都不写', async () => {
    for (const [typed, q] of [
      ['docs/a.md', '问:已经有这个文件了 docs/a.md'],
      ['new/x.ts', '问:还没有这个目录 new/']
    ]) {
      expect(await run(typed, { yes: false })).toMatchObject({ said: null, log: ['读:src/app.ts', q] })
      expect((await run(typed)).log).toEqual(['读:src/app.ts', q, `写:${typed}=此刻的`])
    }
  })

  it('★ 拿不到完整的正文(图片、二进制、太大):问路径之前就说,指一条走得通的路', async () => {
    const r = await run('src/copy.ts', { text: null })
    expect(r.said).toContain('复制副本')
    expect(r.ask).not.toHaveBeenCalled()
  })

  it('★ 不是 UTF-8 的:手上那份字已经解坏了,写出去就是一份坏的 —— 不写,指向「复制副本」', async () => {
    const r = await run('src/copy.ts', { text: 'const 名 = "\ufffd\ufffd"' })
    expect(r.said).toMatch(/UTF-8.*复制副本/)
    expect(r.ask).not.toHaveBeenCalled()
    expect(r.log).toEqual(['读:src/app.ts'])
  })

  it('取消不吭声;没写成照实说', async () => {
    expect((await run(null)).said).toBeNull()
    expect((await run('src/copy.ts', { ok: false })).said).toBe('没写成 src/copy.ts')
  })
})
