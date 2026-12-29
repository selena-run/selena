// host-exec-tool —— 节点侧那个 in-process MCP server。
//
// ⚠️ 这个文件**只测 `hostExecRequestFromArgs`**,也就是「zod 校验完的工具参数 → HostExecRequest」
//    那一层转换。别的部分(HOST_EXEC_GATE 的档位、resultText 的措辞、三个工具的注册条件)在这
//    还是零测试的旧账,不在这一轮的范围里 —— 写在这儿是为了别让"有一个 .test.ts 了"看起来
//    像"这个文件测过了"。
//
// 为什么单独抽出来测:tool handler 藏在 `createSdkMcpServer` 的结构里,单测要碰它就得起一趟
// MCP 协议往返。而这一层恰好是变异测试逮到的盲区 —— 见 `hostExecRequestFromArgs` 的注释。

import { describe, it, expect } from 'vitest'
import { hostExecRequestFromArgs, resultContent } from './host-exec-tool'

describe('hostExecRequestFromArgs', () => {
  it('command 原样带上,别的都不给时就只有它', () => {
    expect(hostExecRequestFromArgs({ command: 'npm run e2e' })).toEqual({ command: 'npm run e2e' })
  })

  // ★ 变异测试钉出来的那一位:删掉 sync 那行,全仓测试一条都不红,而症状是她填了参数
  //   等于没填 —— 照旧全量 rsync + --delete,上一趟的结果文件被清掉。
  it('★ sync=reuse 带上', () => {
    expect(hostExecRequestFromArgs({ command: 'ls .selena-out', sync: 'reuse' }).sync).toBe('reuse')
  })

  // 缺席 / 显式 refresh 都**不占字段**:两者语义相同,而显式塞进 wire 只是多一处可以漂的地方
  // (控制面那边照样 coerce)。这两条一起,把 `=== 'reuse'` 改成 `!== undefined` 就会红。
  it.each([
    ['缺席', undefined],
    ['显式 refresh', 'refresh' as const]
  ])('%s → 结果里没有 sync 这个字段', (_why, sync) => {
    const r = hostExecRequestFromArgs({ command: 'true', ...(sync ? { sync } : {}) })
    expect('sync' in r).toBe(false)
  })

  it('why 带上,空串不占字段(zod 那边允许空串,但空的理由不值得往卡片上放)', () => {
    expect(hostExecRequestFromArgs({ command: 'true', why: '本地跑不了' }).why).toBe('本地跑不了')
    expect('why' in hostExecRequestFromArgs({ command: 'true', why: '' })).toBe(false)
  })

  // 同一类"悄悄丢字段"的风险:丢了 background,一条 dev server 就会把这条通道挂在那儿等到超时。
  it.each([
    ['true → 带上', true, true],
    ['false → 不占字段', false, false],
    ['缺席 → 不占字段', undefined, false]
  ])('background %s', (_why, background, present) => {
    const r = hostExecRequestFromArgs({ command: 'npm run dev', ...(background === undefined ? {} : { background }) })
    expect('background' in r).toBe(present)
    if (present) expect(r.background).toBe(true)
  })

  it('四个字段一起给,一个都不漏', () => {
    expect(hostExecRequestFromArgs({ command: 'npm run dev', why: '看日志', background: true, sync: 'reuse' })).toEqual({
      command: 'npm run dev',
      why: '看日志',
      background: true,
      sync: 'reuse'
    })
  })
})

// ── 附件(2026-10-09)──────────────────────────────────────────────────────────

describe('hostExecRequestFromArgs 带 artifacts', () => {
  // ★ 同 sync 那条的手法:删掉 artifacts 那一行,全仓测试一条都不红,而症状是她点名要了
  //   截图却什么都没回来 —— 看起来像"那条命令没产出文件",她会去改一个根本没坏的测试。
  it('★ artifacts 原样带上', () => {
    expect(hostExecRequestFromArgs({ command: 'npm run e2e', artifacts: ['e2e/shots/*.png'] }).artifacts).toEqual(['e2e/shots/*.png'])
  })

  it.each([
    ['缺席', undefined],
    ['空数组', []]
  ])('%s → 结果里没有 artifacts 这个字段', (_why, artifacts) => {
    expect(hostExecRequestFromArgs({ command: 'ls', artifacts })).not.toHaveProperty('artifacts')
  })
})

describe('resultContent —— 结果翻成 MCP 的 content 块', () => {
  const base = { ok: true, code: 0, tail: 'done' }

  it('没有附件时就一个 text 块(同改动之前)', () => {
    const c = resultContent(base)
    expect(c).toHaveLength(1)
    expect(c[0]).toMatchObject({ type: 'text' })
  })

  it('★ 那句附件说明进正文 —— 命中 0 个时它是她唯一能看到的信息', () => {
    const c = resultContent({ ...base, artifactNote: '附件:e2e/shots/*.png 在镜像里一个文件都没匹配上。' })
    expect((c[0] as { text: string }).text).toContain('一个文件都没匹配上')
  })

  // ★ 图片块自己**不带文件名**。少了那行抬头,她看到的是一张不知道哪儿来的图 —— 跑了十个
  //   探针、回来五张截图,分不清哪张对应哪个。
  it('★ 每张图前面必须有一行写明是哪个文件', () => {
    const c = resultContent({
      ...base,
      artifacts: [{ path: 'e2e/shots/magit.png', kind: 'image', bytes: 99, data: 'QUJD', mimeType: 'image/png' }]
    })
    // 正文 + 抬头 + 图,三块。抬头**紧贴在图前面**,顺序错了她照样对不上号。
    expect(c).toHaveLength(3)
    expect((c[1] as { text: string }).text).toContain('e2e/shots/magit.png')
    expect(c[2]).toEqual({ type: 'image', data: 'QUJD', mimeType: 'image/png' })
  })

  it('文本档:抬头 + 内容两块', () => {
    const c = resultContent({ ...base, artifacts: [{ path: 'r.csv', kind: 'text', bytes: 12, text: '列A\n1' }] })
    expect(c).toHaveLength(3)
    expect((c[1] as { text: string }).text).toContain('r.csv')
    expect((c[2] as { text: string }).text).toBe('列A\n1')
  })

  // ★ 二进制档只剩抬头那一块,**不许冒出 image 或内容块**。真回去一张坏图的代价不是"这一条
  //   没用",是整条消息被 API 退回,而那次失败落在她的下一次调用上。
  it('★ 二进制只出一块抬头,绝不产生 image 块', () => {
    const c = resultContent({ ...base, artifacts: [{ path: 'app.zip', kind: 'binary', bytes: 2048, note: '2048 字节' }] })
    expect(c).toHaveLength(2)
    expect(c.filter((b) => b.type === 'image')).toHaveLength(0)
    expect((c[1] as { text: string }).text).toContain('app.zip')
  })

  it('kind 说 image 却没 data 时也不产生 image 块(协议层应该已经拦过,这是第二道)', () => {
    const c = resultContent({ ...base, artifacts: [{ path: 'x.png', kind: 'image', bytes: 1 }] })
    expect(c.filter((b) => b.type === 'image')).toHaveLength(0)
  })
})
