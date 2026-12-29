// colima-ssh 的直接单测(2026-10-31,A3 把坐标/argv/远端命令从 colima-node.ts 搬出来时补的)。
//
// 分工:colima-node.test.ts 经 re-export 早就钉着这些函数的主要行为(-A 默认不开、-tt、
// 条件注入凭据的方向、profile → 坐标、孤儿隧道三条判据……),那些用例原样保留、一条没动。
// 这里补 ① re-export 是同一个对象;② 原来没人钉的边角 —— 头一条就是 instanceId 的清洗,
// 它是一道防远程命令注入的闸,之前整个仓库没有一条断言碰过它。

import { describe, it, expect, vi } from 'vitest'

// 只为了 import colima-node 做 re-export 比对:它顶层拽 electron(同 colima-node.test.ts 那段)。
// colima-ssh 自己不碰 electron —— 下面直接 import 它的那些用例不靠这个桩。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import * as colimaNode from './colima-node'
import {
  BUNDLE,
  VM_DIR,
  VM_PORT,
  baseSshArgs,
  buildRemoteNodeCommand,
  buildSshConfigDeployCommand,
  buildTunnelSshArgs,
  colimaSshConfig,
  colimaSshHost,
  isStaleTunnelCommand,
  limaInstance,
  parseLsofPids,
  resolveColimaTarget,
  sshConfigFileContent
} from './colima-ssh'
import { HARNESS_VM_PORT } from '../../shared/harness'

describe('colima-ssh · 和 colima-node 的出口是同一份实现', () => {
  it('re-export 出去的就是这里的函数,不是一份副本', () => {
    expect(colimaNode.baseSshArgs).toBe(baseSshArgs)
    expect(colimaNode.buildRemoteNodeCommand).toBe(buildRemoteNodeCommand)
    expect(colimaNode.buildSshConfigDeployCommand).toBe(buildSshConfigDeployCommand)
    expect(colimaNode.buildTunnelSshArgs).toBe(buildTunnelSshArgs)
    expect(colimaNode.colimaSshConfig).toBe(colimaSshConfig)
    expect(colimaNode.colimaSshHost).toBe(colimaSshHost)
    expect(colimaNode.isStaleTunnelCommand).toBe(isStaleTunnelCommand)
    expect(colimaNode.limaInstance).toBe(limaInstance)
    expect(colimaNode.parseLsofPids).toBe(parseLsofPids)
    expect(colimaNode.resolveColimaTarget).toBe(resolveColimaTarget)
    expect(colimaNode.sshConfigFileContent).toBe(sshConfigFileContent)
  })
})

describe('VM 布局常量', () => {
  it('值和搬家前一样 —— e2e/colima 下的 shell 探针是逐字抄的这几个', () => {
    expect(VM_DIR).toBe('selena-node')
    expect(BUNDLE).toBe('selena-harness-node.cjs')
    expect(VM_PORT).toBe(HARNESS_VM_PORT)
  })

  it('不传 vmPort 时,隧道 argv 和孤儿判据用的是同一个 VM 口', () => {
    const a = buildTunnelSshArgs({ sshConfig: '/cfg', host: 'h', localPort: 18888, remoteCommand: 'R' })
    expect(a).toContain(`18888:127.0.0.1:${HARNESS_VM_PORT}`)
    // 自己起的那条隧道,自己的判据一定认得出来(两处默认值没各自漂走)
    const cmd = `ssh ${a.slice(0, -1).join(' ')} exec node ${BUNDLE}`
    expect(isStaleTunnelCommand(cmd, 18888)).toBe(true)
  })
})

describe('buildRemoteNodeCommand · instanceId 清洗(防远程命令注入)', () => {
  it('★ 只留字母数字和 `-`:引号、分号、空格、`$()` 全剥掉', () => {
    const cmd = buildRemoteNodeCommand({ instanceId: `ab-12"; rm -rf ~; echo $(id) '` })
    expect(cmd).toContain('export SELENA_NODE_INSTANCE_ID=ab-12rm-rfechoid;')
    expect(cmd).not.toContain('rm -rf')
    expect(cmd).not.toContain('$(id)')
  })

  it('randomUUID 的形状原样通过', () => {
    const id = '3f2b9c1e-8a4d-4f6b-9e2a-1c0d5b7a8e9f'
    expect(buildRemoteNodeCommand({ instanceId: id })).toContain(`export SELENA_NODE_INSTANCE_ID=${id};`)
  })

  it('不给就是空串(节点那头读到空 = 不报身份牌)', () => {
    expect(buildRemoteNodeCommand()).toContain('export SELENA_NODE_INSTANCE_ID=;')
  })

  it('exec 永远是最后一句 —— 它后面的东西不会被执行', () => {
    expect(buildRemoteNodeCommand({ instanceId: 'x' }).endsWith(`; exec node ${BUNDLE}`)).toBe(true)
  })
})

describe('VM 内 ssh 片段 · 边角', () => {
  it('每行缩进两格挂在 Host * 下,文件以换行收尾', () => {
    expect(sshConfigFileContent(['A b', 'C d']).endsWith('Host *\n  A b\n  C d\n')).toBe(true)
  })

  it('include 路径可覆写,两处(判重 + 插入)用的是同一个', () => {
    const cmd = buildSshConfigDeployCommand('~/.ssh/other.conf')
    expect(cmd.match(/Include ~\/\.ssh\/other\.conf/g)).toHaveLength(2)
    expect(cmd).not.toContain('Include ~/.ssh/selena.conf')
  })
})

describe('baseSshArgs · 形状', () => {
  it('host 永远是最后一个,而且只出现一次', () => {
    const a = baseSshArgs('/cfg', 'lima-colima', { forwardAgent: true })
    expect(a[a.length - 1]).toBe('lima-colima')
    expect(a.filter((x) => x === 'lima-colima')).toHaveLength(1)
  })
})
