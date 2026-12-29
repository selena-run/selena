// 宿主执行通道对 agent 的那份契约。
//
// ⚠️ 这里**不是**在复述文案。钉的是 设计文档 §5.1 那几条"必须写在描述里"的话:
//    少了任何一条,症状都不是报错,而是她用错这条通道,而且当场看不出来。所以只断言那几句
//    话的**要害词**,措辞怎么改都行。这几条对**每一种引擎**同时生效 —— 描述放在 shared 里
//    就是为了这个(见文件头注)。

import { describe, expect, it } from 'vitest'
import { HOST_EXEC_PARAM_DESC, HOST_EXEC_TOOL_DESC, HOST_CHECK_TOOL_DESC, HOST_STOP_TOOL_DESC } from './host-exec-contract'

describe('run_on_host 的描述', () => {
  // §5.1 ①:不说清"在用户本人的 mac 上、每次都打断人",她会拿它当普通 shell 用。
  it('★ 必须说明跑在用户本人的 mac 上、且要人点头', () => {
    expect(HOST_EXEC_TOOL_DESC).toContain('mac')
    expect(HOST_EXEC_TOOL_DESC).toMatch(/点头|确认|卡片/)
  })

  // §5.1 ②:cwd 固定 + 别 cd。漏了它她会 `cd ~/project && …`,跑的是用户的真实工作区。
  it('★ 必须说明工作目录固定、不要在命令里 cd', () => {
    expect(HOST_EXEC_TOOL_DESC).toContain('cd')
    expect(HOST_EXEC_TOOL_DESC).toMatch(/固定/)
  })

  // §5.1 ③:快循环别走这条路 —— 一趟 rsync + build + 等人点头。
  it('★ 必须劝她把快循环留在自己这边', () => {
    expect(HOST_EXEC_TOOL_DESC).toMatch(/快循环/)
  })

  // 产出物要落在 `.selena-out/`,因为同步带 `--delete`,别的位置活不过下一趟。
  it('★ 必须指明产出物写哪儿才活得下来', () => {
    expect(HOST_EXEC_TOOL_DESC).toContain('.selena-out/')
    expect(HOST_EXEC_TOOL_DESC).toContain('--delete')
  })

  // 二进制不运字节是**有意**的设计,不写明白她会反复试、然后以为通道坏了。
  it('★ 必须说明二进制只回元数据、以及该怎么在 mac 上转', () => {
    expect(HOST_EXEC_TOOL_DESC).toMatch(/二进制/)
    expect(HOST_EXEC_TOOL_DESC).toContain('file x')
  })
})

describe('参数说明', () => {
  // ★ 2026-09 真撞过:`reuse` 下读到上一趟的旧代码,编译成功、输出正常,全程没有任何信号。
  //   这句警告是那次事故留下的唯一防线,掉了就等于把坑原样放回去。
  it('★ sync 必须警告"给错了读到的是旧代码,而且看不出来"', () => {
    expect(HOST_EXEC_PARAM_DESC.sync).toContain('旧代码')
    expect(HOST_EXEC_PARAM_DESC.sync).toMatch(/看不出来/)
  })

  it('★ artifacts 要给出 glob 的样子,不然她会填绝对路径', () => {
    expect(HOST_EXEC_PARAM_DESC.artifacts).toContain('镜像根')
    expect(HOST_EXEC_PARAM_DESC.artifacts).toContain('e2e/shots/*.png')
  })

  it('why 要说明这句会原样进权限卡(她才知道这是写给人看的)', () => {
    expect(HOST_EXEC_PARAM_DESC.why).toMatch(/卡片/)
  })

  it('handle 要说明不要自己编', () => {
    expect(HOST_EXEC_PARAM_DESC.handle).toContain('不要自己编')
  })
})

describe('check / stop 的描述', () => {
  // 两个都必须说"那一路是代码快照",否则她会以为改完文件后台就跟着变了。
  it.each([
    ['check', HOST_CHECK_TOOL_DESC],
    ['stop', HOST_STOP_TOOL_DESC]
  ])('%s 说清楚它操作的是转到后台的那一路', (_n, desc) => {
    expect(desc).toContain('后台')
  })

  it('★ check 必须提醒后台跑的是代码快照', () => {
    expect(HOST_CHECK_TOOL_DESC).toContain('快照')
  })
})
