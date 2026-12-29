import { describe, it, expect } from 'vitest'
import { OFFLINE_COPY, offlinePanels, type OfflinePanel } from './harness-degrade'
import { DEFAULT_HARNESS_CAPS } from './harness-caps'

// 这一份钉的是 harness-degrade.ts 文件头那三条硬要求。它们看起来像"文案品味",其实每一条
// 都对应一种真实的排错弯路 —— 少了①用户去查自己的 shell,少了②他卡在原地,少了③本机项目
// 上凭空多出三块说明。

// ⚠️ 这张表**只剩一块**了,前两次去掉都是"那条路真的通了"而不是"我们不看那一位":
//    · `'run'` 2026-08-25 去掉 —— 工具条命令默认在执行节点里跑(main/harness/node-run.ts);
//    · `'terminal'` 2026-08-27 去掉 —— 终端那一路 pty 里跑 `ssh -tt`,shell 开在节点里
//      (main/terminal.ts 的 `StartSpec.remoteVia`,设计文档 §3.4)。
//    `'preview'` 那条路同日也通了(§3.5),但它**留下**了:能力位是节点自己报的,而 VM 里那份
//    节点程序可以比控制面旧 —— 旧节点确实没有 `/file`。所以这一格今天说的是"节点太旧,重启一下"。
//    详见 harness-degrade.ts 里 OfflinePanel 的注释。
const PANELS: OfflinePanel[] = ['preview']

describe('offlinePanels', () => {
  // ③ 本机全绿 ⇒ 一个字都不多。这条是回归闸:任何一次"顺手加个提示"把本机也带进来,当场红。
  it('★ 全绿的 caps 一块都不降级', () => {
    expect(offlinePanels(DEFAULT_HARNESS_CAPS)).toEqual([])
  })

  it.each(PANELS)('只有 %s 那一位是 false 时,只报出这一块', (p) => {
    expect(offlinePanels({ ...DEFAULT_HARNESS_CAPS, [p]: false })).toEqual([p])
  })

  // ★ 这条是这份文件里最值钱的一条:`terminal` 和 `run` 为 false **也不许**被报出来。
  //   报出来的下场不是"多一句提示",而是一句「终端开不到那儿」顶在一个**正开着**的远程
  //   shell 上面(2026-08-25 那张用户截图就是这一幕,当时顶在一条正跑着的命令上面)。
  it('★ terminal / run 那两位为 false 也不报 —— 只剩 preview', () => {
    expect(offlinePanels({ ...DEFAULT_HARNESS_CAPS, terminal: false, run: false, preview: false })).toEqual(['preview'])
  })

  // ⚠️ 别的能力位(fileRead / vcs / rewind …)不该把这块带下水 —— 远程项目的文件和 Git 是
  //    **通的**,那正是 H7 那一期做的事。
  it('★ 其它能力位为 false 不影响这块', () => {
    const caps = { ...DEFAULT_HARNESS_CAPS, rewind: false, thinking: false, images: false }
    expect(offlinePanels(caps)).toEqual([])
  })
})

describe('OFFLINE_COPY', () => {
  it.each(PANELS)('%s:标题和说明都在,且不是同一句', (p) => {
    const c = OFFLINE_COPY[p]
    expect(c.title.trim().length).toBeGreaterThan(0)
    expect(c.hint.trim().length).toBeGreaterThan(0)
    expect(c.hint).not.toBe(c.title)
  })

  // ① 说清是哪一侧的限制。没有这四个字,用户会去查自己机器上的 shell / 端口 / 防火墙。
  it('★ 每条说明里都点出「执行节点」', () => {
    for (const p of PANELS) expect(OFFLINE_COPY[p].hint, p).toContain('执行节点')
  })

  // ② 说清现在能怎么办。判据取几条真出路的并集 —— 只说"不支持"的文案会一条都不含。
  //
  // ⚠️ 「停掉再启」2026-08-27 从这张表里撤了:设置里**没有**停止/重连引擎的按钮,那句话
  //    指的是一颗不存在的控件(用户照着找了一圈没找到)。能真把新节点推上去的动作只有
  //    向导第 ⑤ 步「装执行节点」—— 关键词也就换成它。
  it('★ 每条说明里都给了一条真能走的路(而且那条路在界面上真存在)', () => {
    for (const p of PANELS) {
      const h = OFFLINE_COPY[p].hint
      expect(['让她', 'ssh', '在节点里', '装执行节点'].some((k) => h.includes(k)), `${p}:${h}`).toBe(true)
      expect(h, `${p}:不许再指向不存在的「停掉再启」`).not.toContain('停掉再启')
    }
  })
})
