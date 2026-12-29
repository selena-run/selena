// 节点 RPC 的 `fs.write` 撞上「最后一段是软链」(B3)—— 走**真的** fs-core,和 rpc.test.ts 正好相反。
//
// rpc.test.ts 把 fs-core 整个桩掉:那一份只钉"这一层放不放行、递下去的参数对不对"。可 B3 那个洞
// 住在**下一层**(fs-core 的 safeResolve 写分支):rpc 这层的两道闸(rootWithin + relInRoot)全过,
// `link.txt` 是个规规矩矩的相对路径,越界发生在 writeFileSync 跟着链接走的那一下。桩着 fs-core
// 测,这一条永远是绿的。所以这一份**不桩 fs-core**,从 handleNodeRpc 进、看盘上的结果。
//
// 不起真节点、不碰 8790:handleNodeRpc 就是 entry.ts 那条 `/rpc` 的全部业务,直接调。
// 只用 fs.read / fs.write 两个 op —— 它们不碰 SDK、不碰 `~/.claude`,不需要那一堆桩。
//
// 靶子:项目外那个目录刻意放在**沙箱根之外**(和 verify-bug-remote-infra 的复现同一个形状),
// 越界写到那儿 = 沙箱根这条节点上唯一的硬不变式被穿透。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { handleNodeRpc } from './rpc'

let BASE = ''
/** 沙箱根(`SELENA_NODE_CWD_ROOT`)。 */
let ROOT = ''
/** `<ROOT>/proj` —— 项目根。 */
let PROJ = ''
/** 沙箱根之外。 */
let OUT = ''

beforeEach(() => {
  // realpath:mac 上 /tmp 是软链,不 realpath 的话 rootWithin 会把自己的根判成越界,全都拒 = 什么也没验到。
  BASE = realpathSync(mkdtempSync(join(tmpdir(), 'selena-rpc-sym-')))
  ROOT = join(BASE, 'workspace')
  PROJ = join(ROOT, 'proj')
  OUT = join(BASE, 'outside')
  mkdirSync(join(PROJ, 'sub'), { recursive: true })
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, 'cfg.txt'), 'OUTSIDE-ORIG', 'utf8')
  writeFileSync(join(PROJ, 'a.txt'), 'hello', 'utf8')
  writeFileSync(join(PROJ, 'sub', 'b.txt'), 'nested', 'utf8')
})
afterEach(() => {
  if (BASE) rmSync(BASE, { recursive: true, force: true })
})

const mtime = (p: string): number => statSync(p).mtimeMs
/** 一次 fs.write,拆出 fs-core 回的那个 FsWriteResult(rpc 层自己的 `ok` 必须是 true:形状是合法的)。 */
async function write(path: string, content: string, expectMtime: number): Promise<unknown> {
  const res = await handleNodeRpc({ op: 'fs.write', root: PROJ, path, content, expectMtime }, ROOT)
  expect(res.ok).toBe(true)
  return res.ok ? res.value : undefined
}

describe('节点 fs.write —— 最后一段是软链(B3,真 fs-core)', () => {
  it('指到沙箱外的已有文件 ⇒ 拒,和 fs.read 同一个结论;外面那份不动', async () => {
    const target = join(OUT, 'cfg.txt')
    symlinkSync(target, join(PROJ, 'cfg.txt'))
    expect(await handleNodeRpc({ op: 'fs.read', root: PROJ, path: 'cfg.txt' }, ROOT)).toEqual({ ok: true, value: null })
    expect(await write('cfg.txt', 'RPC-WROTE', mtime(target))).toEqual({ ok: false, conflict: false, mtime: 0 })
    expect(readFileSync(target, 'utf8')).toBe('OUTSIDE-ORIG')
  })

  it('悬空链接指到沙箱外不存在的路径 ⇒ 拒,外面不会新建文件', async () => {
    const target = join(OUT, 'fresh.txt')
    symlinkSync(target, join(PROJ, 'fresh.txt'))
    expect(await write('fresh.txt', 'NEW', Date.now())).toMatchObject({ ok: false })
    expect(existsSync(target)).toBe(false)
  })

  // 克隆来的仓库自带链接,正是 VM 里的项目最常见的来路;`..` 这一格见 fs-ipc.test.ts 同名那组。
  it('`link.txt → sublink/../cfg.txt`(sublink 指到沙箱外)⇒ 拒,项目里的同名诱饵也不动', async () => {
    const target = join(OUT, 'cfg.txt')
    mkdirSync(join(OUT, 'deep'))
    symlinkSync(join(OUT, 'deep'), join(PROJ, 'sublink'))
    // 按字面消 `..` 会算成这一份 —— 链接名刻意不叫 cfg.txt:同名的话字面那条算回链接自己,
    // JS 版 realpathSync 在这种自指上会死循环(见 fs-core writeLandsIn 的注释)。
    writeFileSync(join(PROJ, 'cfg.txt'), 'DECOY', 'utf8')
    symlinkSync('sublink/../cfg.txt', join(PROJ, 'link.txt'))
    expect(await write('link.txt', 'RPC-WROTE', mtime(target))).toEqual({ ok: false, conflict: false, mtime: 0 })
    expect(readFileSync(target, 'utf8')).toBe('OUTSIDE-ORIG')
    expect(readFileSync(join(PROJ, 'cfg.txt'), 'utf8')).toBe('DECOY')
  })

  it('对照:指到项目内的已有文件 ⇒ 照常写进它指的那份', async () => {
    const target = join(PROJ, 'sub', 'b.txt')
    symlinkSync(target, join(PROJ, 'link.txt'))
    expect(await write('link.txt', 'VIA-LINK', mtime(target))).toMatchObject({ ok: true, conflict: false })
    expect(readFileSync(target, 'utf8')).toBe('VIA-LINK')
  })

  it('对照:悬空链接指到项目内还不存在的路径 ⇒ 照常写', async () => {
    symlinkSync('sub/later.txt', join(PROJ, 'later.txt'))
    expect(await write('later.txt', 'NEW', Date.now())).toMatchObject({ ok: true })
    expect(readFileSync(join(PROJ, 'sub', 'later.txt'), 'utf8')).toBe('NEW')
  })

  it('对照:普通文件照常写', async () => {
    const target = join(PROJ, 'a.txt')
    expect(await write('a.txt', 'PLAIN', mtime(target))).toMatchObject({ ok: true, conflict: false })
    expect(readFileSync(target, 'utf8')).toBe('PLAIN')
  })
})
