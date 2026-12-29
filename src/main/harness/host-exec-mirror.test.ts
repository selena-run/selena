// host-exec-mirror 的直接单测(2026-10-31,A3 把这几个纯函数从 host-exec.ts 搬出来时补的)。
//
// 分工:host-exec.test.ts 经 re-export 早就钉着这些函数的**主要行为**(闸 ③ 的四种撞法、
// rsync 两头尾斜杠、持久区、--delete-excluded 不许出现……),那些用例原样保留、一条没动。
// 这里只补两类:
//  ① **re-export 是同一个对象** —— 防止以后有人在 host-exec.ts 里"顺手"重写一份,两份悄悄分叉;
//  ② 原来没人钉的边角:默认根落在哪、全量 argv 的顺序、reuse 判据的整张真值表、0 毫秒不是"不知道"。

import { describe, it, expect } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as hostExec from './host-exec'
import {
  WORKSPACE_ROOT,
  buildRsyncArgs,
  reuseWarning,
  shouldReuseMirror,
  verifyDirConflict,
  verifyDirFor
} from './host-exec-mirror'

const TARGET = { sshConfig: '/Users/me/.colima/_lima/colima/ssh.config', host: 'lima-colima' }

describe('host-exec-mirror · 和 host-exec 的出口是同一份实现', () => {
  it('re-export 出去的就是这里的函数,不是一份副本', () => {
    expect(hostExec.verifyDirFor).toBe(verifyDirFor)
    expect(hostExec.verifyDirConflict).toBe(verifyDirConflict)
    expect(hostExec.buildRsyncArgs).toBe(buildRsyncArgs)
    expect(hostExec.shouldReuseMirror).toBe(shouldReuseMirror)
    expect(hostExec.reuseWarning).toBe(reuseWarning)
  })
})

describe('verifyDirFor', () => {
  it('不给根时落在 ~/workspace 下 —— 「我这台 mac 上放代码的地方」,写死不做配置', () => {
    expect(WORKSPACE_ROOT).toBe(join(homedir(), 'workspace'))
    expect(verifyDirFor('/home/u/selena-node/work/selena')).toBe(join(homedir(), 'workspace', 'selena-verify'))
  })

  it('多个尾斜杠也只取最后一段非空名字', () => {
    expect(verifyDirFor('/home/u/work/proj///', '/ws')).toBe('/ws/proj-verify')
  })

  it('只认 `/` 当分隔符:节点路径是 POSIX 的,反斜杠是名字的一部分', () => {
    expect(verifyDirFor('/home/u/a\\b', '/ws')).toBe('/ws/a\\b-verify')
  })

  it.each(['', '/', '///'])('拿不到目录名(%j)就抛,而且报错里带着原路径', (p) => {
    expect(() => verifyDirFor(p, '/ws')).toThrow(/拿不到项目目录名/)
  })
})

describe('verifyDirConflict', () => {
  it('空串项目目录直接跳过 —— 否则 resolve("") 会变成 cwd,误判成撞上', () => {
    expect(verifyDirConflict('/ws/selena-verify', [''])).toBeNull()
  })

  it('比的是 resolve 之后的路径:带 `..` 绕回来的同一个目录照样认出来', () => {
    expect(verifyDirConflict('/ws/a/../selena-verify', ['/ws/selena-verify'])).toBe('/ws/selena-verify')
  })

  it('多个项目时回**第一个**撞上的那个(给人看的就是它)', () => {
    expect(verifyDirConflict('/ws/x-verify', ['/elsewhere', '/ws', '/ws/x-verify'])).toBe('/ws')
  })
})

describe('buildRsyncArgs · 全量 argv', () => {
  it('一个字符都不来自 agent:整串由坐标 + 两个路径派生,顺序固定', () => {
    expect(buildRsyncArgs({ target: TARGET, nodeDir: '/home/u/work/selena//', verifyDir: '/ws/selena-verify/' })).toEqual([
      '-az',
      '--delete',
      '--exclude=node_modules',
      '--exclude=out',
      '--exclude=dist',
      '--exclude=coverage',
      '--exclude=e2e/shots',
      '--exclude=e2e/labs/shots',
      '--exclude=.git',
      '--exclude=.selena-out',
      '--exclude=test-results',
      '--exclude=playwright-report',
      '-e',
      'ssh -F /Users/me/.colima/_lima/colima/ssh.config -o BatchMode=yes -o ControlMaster=no -o ControlPath=none',
      'lima-colima:/home/u/work/selena/',
      '/ws/selena-verify/'
    ])
  })
})

describe('shouldReuseMirror · 整张真值表', () => {
  it.each([
    ['reuse', true, true],
    ['reuse', false, false],
    ['refresh', true, false],
    ['refresh', false, false],
    [undefined, true, false],
    [undefined, false, false]
  ] as const)('sync=%s,镜像在盘上=%s → %s', (sync, exists, want) => {
    expect(shouldReuseMirror(sync, exists)).toBe(want)
  })
})

describe('reuseWarning', () => {
  it('★ 0 毫秒是「刚同步完」,不是「不知道」—— 只有 null/undefined 才走不知道那句', () => {
    expect(reuseWarning(0)).toContain('上次同步在 0 秒前')
    expect(reuseWarning(0)).not.toContain('不知道')
    expect(reuseWarning(undefined)).toContain('不知道')
  })

  it('秒数四舍五入', () => {
    expect(reuseWarning(1_499)).toContain('1 秒前')
    expect(reuseWarning(1_500)).toContain('2 秒前')
  })
})
