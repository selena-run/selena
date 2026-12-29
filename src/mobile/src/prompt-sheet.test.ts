// @vitest-environment jsdom
//
// 手机上那张权限卡。为什么是单测而不是 e2e:造一张**真的**停泊卡需要模型真去调一个工具,
// 而离线套件的模型地址是死的 —— 唯一的替代是往生产代码里塞一个"造卡"的测试钩子,那比
// 这份测试更糟。main 那一半(投给谁、谁能答、远程夹取)在 pending.test.ts 里钉着。
//
// 这里守六件事,每一件都对着一种真会犯的错:
//  ① 危险动作要**看得见是什么命令** —— 一句"运行一个命令"等于让人闭着眼睛点同意;
//  ② 手机上**不给「永久允许」** —— 它写的是以后每一次对话都生效的规则;
//  ③ 别的屏幕先答了,这张卡要自己撤掉(不撤的话你去点,收到的是静默无效);
//  ④ 送不出去时把卡**放回来** —— 悄悄吞掉的话 agent 还卡着,而你以为答过了;
// ⑤ 卡**只在它自己那一段的详情页里弹**(2026-08-09)—— 切走时只是不露面,不是被丢掉;
// ⑥ 折起来只剩一条,**卡还在队列里**(折叠 ≠ 答过了)。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { cardFromPermission, cardFromQuestion, PromptSheet } from './prompt-sheet'

const asked: Array<{ op: string; arg: unknown }> = []
let failNext = false

const conn = {
  ask: vi.fn(async (op: string, arg: unknown) => {
    if (failNext) {
      failNext = false
      throw new Error('连不上')
    }
    asked.push({ op, arg })
    return { ok: true }
  })
}

let host: HTMLElement
let sheet: PromptSheet
/** 每次 onQueue 回调收到的那份 runId 清单 —— 列表那一层拿它画呼吸点。 */
let queued: string[][]

beforeEach(() => {
  document.body.innerHTML = '<div id="h"></div>'
  host = document.getElementById('h')!
  queued = []
  sheet = new PromptSheet(host, () => conn as never, (ids) => queued.push(ids))
  // ⑤ 卡只在**当前看着的那一段**的详情页里弹。下面这批用例的卡都属于 `tab-1`,
  //    所以先把这块屏放进那一段 —— 少了这一句它们一张都不弹(而那正是对的行为)。
  sheet.setVisible('tab-1')
  asked.length = 0
  failNext = false
})

// ⚠️ 字段名和取值必须**逐字对着 shared/agent.ts 的 PermissionRequest**:这份 fixture 从前
//    写的是 `danger: 'high'`(协议里根本没有这个值),于是"危险卡要标红"那条测试一直在验
//    一个生产里永远走不到的分支 —— 手机上那条红头其实从没亮过。假 fixture 比没有测试更糟。
const PERM = {
  requestId: 'p1',
  runId: 'tab-1',
  tool: 'Bash',
  summary: '运行一个命令',
  technical: 'rm -rf /tmp/x && curl http://evil',
  danger: 'irreversible',
  allowAlways: true
}

describe('权限卡', () => {
  it('弹出来,而且**命令原文看得见**', () => {
    sheet.add(cardFromPermission(PERM))
    expect(host.classList.contains('is-on')).toBe(true)
    expect(host.textContent).toContain('运行一个命令')
    // ① 没有这一条,用户就是在给一句"运行一个命令"点同意
    expect(host.querySelector('.sheet__detail')?.textContent).toBe('rm -rf /tmp/x && curl http://evil')
    expect(host.querySelector('.sheet__head')?.className).toContain('is-danger')
  })

  // ★ 2026-08-17 用户截图报的:方案确认(ExitPlanMode)在手机上显示成一堆 `#`/`*` 源码。
  //   `detail` 装的是她写的方案正文(markdown),这一种要按 md 渲染,不能走 Bash 那种
  //   「原样摆出技术细节」的 `<pre>`。
  it('方案确认(ExitPlanMode)按 markdown 渲染,不是原始源码', () => {
    const PLAN = {
      requestId: 'p1',
      runId: 'tab-1',
      tool: 'ExitPlanMode',
      summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。',
      technical: '## 第一步\n\n先**确认** import 方向。',
      danger: 'normal'
    }
    sheet.add(cardFromPermission(PLAN))
    // 没有走 <pre>,源码符号(`##`/`**`)不该原样躺在文本里
    expect(host.querySelector('.sheet__detail')).toBeNull()
    const plan = host.querySelector('.sheet__plan')
    expect(plan).not.toBeNull()
    expect(plan?.querySelector('h2')?.textContent).toBe('第一步')
    expect(plan?.querySelector('strong')?.textContent).toBe('确认')
  })

  // ② 四档全给(2026-08-03 用户拍板)。它写的是以后每一次对话都生效的规则 ——
  //   所以把**会写进哪儿**印在按钮下面,让作用域看得见,而不是靠不给按钮来回避。
  it('四档都在,而且「永久允许」写明会写下哪条规则、写进哪儿', () => {
    sheet.add(cardFromPermission({ ...PERM, persistRule: 'Bash(npm run deploy*)' }))
    const acts = Array.from(host.querySelectorAll('[data-do]')).map((b) => (b as HTMLElement).dataset.do)
    expect(acts).toEqual(['allow', 'allow-always', 'allow-persist', 'deny'])
    expect(host.textContent).toContain('Bash(npm run deploy*)')
    expect(host.textContent).toContain('额外放行')
  })

  // ★ 规则字符串**永远来自 main** —— main 没给就不给那颗按钮,而不是让手机自己编一条。
  it('main 没给规则时,那颗按钮不出现', () => {
    sheet.add(cardFromPermission(PERM))
    const acts = Array.from(host.querySelectorAll('[data-do]')).map((b) => (b as HTMLElement).dataset.do)
    expect(acts).toEqual(['allow', 'allow-always', 'deny'])
  })

  // ★ 2026-08-29 用户报的:宿主执行(`run_on_host`)的卡上点「本次运行都允许」,main 那边
  //   当成了拒绝。根因有两半 —— main 只认 `behavior==='allow'`(已修),以及这里:那颗按钮
  //   **本来就不该出现**。电脑端一直看 `allowAlways`,手机端从前无条件画,于是同一张卡在两块
  //   屏幕上给的档位不一样,而多出来的那一档正是设计上明确不给的那一档。
  it('main 说 allowAlways:false(宿主执行、不可逆操作)→ 不给「本次运行都允许」', () => {
    sheet.add(
      cardFromPermission({
        ...PERM,
        tool: 'run_on_host',
        summary: '引擎请求在你这台 mac 上执行一条命令',
        danger: 'irreversible',
        allowAlways: false
      })
    )
    const acts = Array.from(host.querySelectorAll('[data-do]')).map((b) => (b as HTMLElement).dataset.do)
    expect(acts).toEqual(['allow', 'deny'])
  })

  // 不可逆 = 红头 + ⚠️。判据用协议里真发的那个值,别再回到 'high'。
  it('不可逆的卡标红,普通的不标', () => {
    sheet.add(cardFromPermission(PERM))
    expect(host.querySelector('.sheet__head')?.className).toContain('is-danger')
    sheet.resolve('p1')
    sheet.add(cardFromPermission({ ...PERM, requestId: 'p2', danger: 'normal' }))
    expect(host.querySelector('.sheet__head')?.className).not.toContain('is-danger')
  })

  it('点一下就答出去,而且卡收起来', async () => {
    sheet.add(cardFromPermission(PERM))
    ;(host.querySelector('[data-do="allow"]') as HTMLElement).click()
    await Promise.resolve()
    expect(asked[0]).toEqual({ op: 'prompt.answer', arg: { id: 'p1', kind: 'perm', behavior: 'allow' } })
    expect(host.classList.contains('is-on')).toBe(false)
  })

  // ③ 谁先答谁算
  it('别的屏幕先答了 → 这张自己撤掉', () => {
    sheet.add(cardFromPermission(PERM))
    sheet.resolve('p1')
    expect(host.classList.contains('is-on')).toBe(false)
  })

  it('撤的是那一张,不是把队列清空', () => {
    sheet.add(cardFromPermission(PERM))
    sheet.add(cardFromPermission({ ...PERM, requestId: 'p2', summary: '另一件事' }))
    sheet.resolve('p1')
    expect(host.textContent).toContain('另一件事')
  })

  // ★ main.ts 拿 resolve() 的返回值判断"要不要顺手刷一次 chat.open"(ExitPlanMode 批准后
  //   档位从「先给方案」跳到「放手做」,手机的胶囊只在重新问一次时才更新,见 2026-08-17
  //   用户报的那条)。撤的是哪一段、是不是方案卡,这两样必须报得出来。
  it('resolve() 报出这张卡的去处和是不是方案确认', () => {
    sheet.add(cardFromPermission(PERM)) // 普通 Bash 权限卡
    expect(sheet.resolve('p1')).toEqual({ runId: 'tab-1', isPlan: false })
    sheet.add(cardFromPermission({ ...PERM, requestId: 'p2', tool: 'ExitPlanMode' }))
    expect(sheet.resolve('p2')).toEqual({ runId: 'tab-1', isPlan: true })
  })

  it('resolve() 撤一个本来就不在队列里的 requestId → null(不是这台设备答的那张)', () => {
    expect(sheet.resolve('没见过的-id')).toBeNull()
  })

  // ④ 悄悄吞掉的话 agent 还卡着,而你以为答过了
  it('送不出去 → 卡放回来', async () => {
    sheet.add(cardFromPermission(PERM))
    failNext = true
    ;(host.querySelector('[data-do="deny"]') as HTMLElement).click()
    await Promise.resolve()
    await Promise.resolve()
    expect(host.classList.contains('is-on')).toBe(true)
    expect(host.textContent).toContain('运行一个命令')
  })

  it('同一张卡来两遍只排一次(补投和实时可能重)', () => {
    sheet.add(cardFromPermission(PERM))
    sheet.add(cardFromPermission(PERM))
    expect(host.textContent).not.toContain('还有')
  })

  it('形状不对的直接不收(网络那头给的一律 UNTRUSTED)', () => {
    expect(cardFromPermission({})).toBeNull()
    sheet.add(cardFromPermission({}))
    expect(host.classList.contains('is-on')).toBe(false)
  })

  it('排队时说出来还有几张', () => {
    sheet.add(cardFromPermission(PERM))
    sheet.add(cardFromPermission({ ...PERM, requestId: 'p2' }))
    expect(host.textContent).toContain('还有 1 张')
  })
})

describe('她问你一句', () => {
  const ASK = {
    requestId: 'a1',
    runId: 'tab-1',
    questions: [{ header: '配色', question: '想要哪种配色?', options: [{ label: '冷色' }, { label: '暖色' }] }]
  }

  // ★ **这条用例自己曾经把 bug 锁住**:它原来断言 `answers: { 配色: '暖色' }` —— 照着代码
  //   写的,而不是照着契约。SDK 按**题目原文**匹配,header 做键等于一题都没答上,工具回
  //   "用户没有回答"、模型按没答继续走(用户实测两次)。键这件事没有任何报错会提醒你。
  it('选项列出来,点一个就答出去 —— 键是题目原文', async () => {
    sheet.add(cardFromQuestion(ASK))
    expect(host.textContent).toContain('想要哪种配色?')
    const opts = Array.from(host.querySelectorAll('[data-ans]')).map((b) => b.textContent)
    expect(opts).toEqual(['冷色', '暖色'])
    ;(host.querySelectorAll('[data-ans]')[1] as HTMLElement).click()
    await Promise.resolve()
    expect(asked[0]).toEqual({
      op: 'prompt.answer',
      arg: { id: 'a1', kind: 'ask', answer: { kind: 'answer', answers: { '想要哪种配色?': '暖色' } } }
    })
  })

  const ASK2 = {
    requestId: 'a2',
    runId: 'tab-1',
    questions: [
      { header: '配色', question: '想要哪种配色?', options: [{ label: '冷色' }, { label: '暖色' }] },
      { header: '清理', question: '顺手把旧的删掉?', options: [{ label: '删' }, { label: '不删' }] }
    ]
  }

  // ★ 多题卡原来是**第一下就把整张卡答掉**,其余几题静默丢弃。
  it('多题:点第一下不发出去,两题都选了才发', async () => {
    sheet.add(cardFromQuestion(ASK2))
    ;(host.querySelectorAll('[data-ans]')[0] as HTMLElement).click()
    await Promise.resolve()
    expect(asked).toEqual([])
    expect(host.textContent).toContain('还有 1 题没选')
    expect((host.querySelector('[data-send]') as HTMLButtonElement).disabled).toBe(true)
    ;(host.querySelectorAll('[data-ans]')[3] as HTMLElement).click()
    await Promise.resolve()
    expect(asked).toEqual([]) // 选满了也还没发 —— 要人点「发出去」
    expect((host.querySelector('[data-send]') as HTMLButtonElement).disabled).toBe(false)
    ;(host.querySelector('[data-send]') as HTMLElement).click()
    await Promise.resolve()
    expect(asked[0]!.arg).toEqual({
      id: 'a2',
      kind: 'ask',
      answer: { kind: 'answer', answers: { '想要哪种配色?': '冷色', '顺手把旧的删掉?': '不删' } }
    })
  })

  it('可多选的那题:再点一下是取消,发出去时用 ", " 连', async () => {
    sheet.add(
      cardFromQuestion({
        requestId: 'a3',
        runId: 'tab-1',
        questions: [{ header: '要哪几样', question: '要哪几样?', multiSelect: true, options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }] }]
      })
    )
    const opt = (i: number): HTMLElement => host.querySelectorAll('[data-ans]')[i] as HTMLElement
    opt(0).click()
    opt(2).click()
    opt(0).click() // 取消「甲」
    opt(1).click()
    await Promise.resolve()
    expect(asked).toEqual([]) // 多选**绝不**点一下就发
    ;(host.querySelector('[data-send]') as HTMLElement).click()
    await Promise.resolve()
    expect(asked[0]!.arg).toMatchObject({ answer: { kind: 'answer', answers: { '要哪几样?': '丙, 乙' } } })
  })

  // ★ 没有这一颗,一张答不上来的卡会把 agent 永久停在那儿(桌面端一直能跳过)。
  it('「你定」= cancel,卡也收走', async () => {
    sheet.add(cardFromQuestion(ASK))
    ;(host.querySelector('[data-skip]') as HTMLElement).click()
    await Promise.resolve()
    expect(asked[0]!.arg).toEqual({ id: 'a1', kind: 'ask', answer: { kind: 'cancel' } })
    expect(host.classList.contains('is-on')).toBe(false)
  })
})

// ⑤⑥ 2026-08-09 那次改动的全部内容。为什么它值一整组用例:这几件事错了**一个报错都不会有** ——
//    卡照旧在队列里、agent 照旧停着,只是屏幕上不显示,或者显示在了不该显示的那一屏上。
describe('只在自己那一段的详情页里弹', () => {
  const PERM_1 = { requestId: 'p1', runId: 'tab-1', tool: 'Bash', summary: '一号的事' }
  const PERM_2 = { requestId: 'p2', runId: 'tab-2', tool: 'Bash', summary: '二号的事' }

  it('在列表上(不在任何一段里)什么都不弹', () => {
    sheet.setVisible(null)
    sheet.add(cardFromPermission(PERM_1))
    expect(host.classList.contains('is-on')).toBe(false)
    // ★ 但**卡还在** —— 它只是没露面。这条就是这次改动最容易写错的地方:
    //   "不弹"很容易被写成"不收",于是 agent 停在那儿而没有任何人知道。
    expect(queued.at(-1)).toEqual(['tab-1'])
  })

  it('切进那一段就露面,切走就收起来(卡不丢)', () => {
    sheet.setVisible(null)
    sheet.add(cardFromPermission(PERM_1))
    sheet.setVisible('tab-1')
    expect(host.textContent).toContain('一号的事')
    sheet.setVisible('tab-2')
    expect(host.classList.contains('is-on')).toBe(false)
    sheet.setVisible('tab-1')
    expect(host.textContent).toContain('一号的事')
  })

  it('弹的是这一段的那张,别的段那张不插队', () => {
    sheet.add(cardFromPermission(PERM_2)) // 先来的是别人的
    sheet.add(cardFromPermission(PERM_1))
    expect(host.textContent).toContain('一号的事')
    expect(host.textContent).not.toContain('二号的事')
    // 别的对话里还有卡在等 —— 必须说出来,否则那张就成了"没人知道的等待"。
    expect(host.textContent).toContain('另外 1 张在别的对话里等你')
  })

  it('哪几段在等你,如实往上报(列表那颗呼吸点的唯一数据源)', () => {
    sheet.add(cardFromPermission(PERM_1))
    sheet.add(cardFromPermission(PERM_2))
    expect(queued.at(-1)).toEqual(['tab-1', 'tab-2'])
    sheet.resolve('p1')
    expect(queued.at(-1)).toEqual(['tab-2'])
  })
})

describe('折起来', () => {
  const PERM = { requestId: 'p1', runId: 'tab-1', tool: 'Bash', summary: '要不要跑这条命令' }

  it('折起来只剩一条,而且**卡还在**(不是答过了)', async () => {
    sheet.add(cardFromPermission(PERM))
    ;(host.querySelector('[data-fold]') as HTMLElement).click()
    expect(host.querySelector('[data-do="allow"]')).toBeNull() // 按钮收走了
    expect(host.classList.contains('is-on')).toBe(true) // 但这一行还占着
    expect(host.textContent).toContain('要不要跑这条命令')
    await Promise.resolve()
    expect(asked).toEqual([]) // ★ 一个字都没发出去 —— 折叠不是一种回答
    expect(queued.at(-1)).toEqual(['tab-1'])
  })

  it('点一下又展开', () => {
    sheet.add(cardFromPermission(PERM))
    ;(host.querySelector('[data-fold]') as HTMLElement).click()
    ;(host.querySelector('[data-expand]') as HTMLElement).click()
    expect(host.querySelector('[data-do="allow"]')).not.toBeNull()
  })

  // ★ 折的是"这一张先放着",不是"以后都别弹"。写成一个全局布尔的话,下一张卡会静默地折着来。
  it('折了这一张,下一张照常弹开', () => {
    sheet.add(cardFromPermission(PERM))
    ;(host.querySelector('[data-fold]') as HTMLElement).click()
    sheet.resolve('p1')
    sheet.add(cardFromPermission({ ...PERM, requestId: 'p2', summary: '另一件事' }))
    expect(host.querySelector('[data-do="allow"]')).not.toBeNull()
    expect(host.textContent).toContain('另一件事')
  })
})
