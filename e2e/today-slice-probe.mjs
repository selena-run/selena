// 「今天」切片 × 主动提醒的相互作用 —— **零 token**。
//
// 为什么要单独一个探针:offline 套件里 CAL1/SI1-3/SRC4 这 5 条找 `.butler__today-row` 的断言
// 只在**深夜**才会被这件事咬到(一天最后十几分钟里会议必然落进提前量,见 seeds.meetingWindow),
// 白天跑一百遍也测不到。这里**人为复现**那个条件(种一场 6 分钟后开始的会 = 必在任何提前量内),
// 于是任何时刻都能验:
//   ① 默认种子(提前量开着)→ 会议被提到「需要你关注」,**按设计**从「今天」滤掉(同一件事不
//      上下两行)。这条同时证明本探针是**敏感**的 —— 不然下面那条绿了也说明不了什么。
//   ② `noAttention()` 种子 → 不产生告警,会议留在「今天」。这就是那 5 条断言需要的前提。
import { rmTemp } from './cleanup.mjs' // 段间清理必须用它,别换回裸 rmSync(理由见那儿的注释)
import { launchApp, check, group, report, ok, openDrawer, butlerPage } from './harness.mjs'
import { defaultSeed, meetingTask, noAttention, tasks } from './seeds.mjs'

group('「今天」切片 × 主动提醒(深夜必红的那件事,人为复现)')

// ① 提前量开着:会议应当出现在告警里、并从「今天」消失
{
  const A = await launchApp({ seed: { ...defaultSeed(), 'tasks.json': tasks({ tasks: [meetingTask(6)] }) } })
  await check('TS1', '提前量开着时:会议进「需要你关注」,并按设计从「今天」滤掉(探针的敏感性由它证明)', async () => {
    // 秘书是独立 WebContentsView、懒创建(见 butlerPage 头注)——这里没点按钮,是靠注意力
    // 自己把 `butlerShown` 拉起来、IPC 同步过去创建 view,所以要先等 view 本身出现,
    // 再在它自己的文档里等内容,不能直接在主窗口 `A.page` 上找 `.butler-drawer`。
    // 注意力 tick 启动后 5s 静默补算第一次,之后 30s 一跳才弹 —— 同 G9a,给足 45s。
    const ap = await butlerPage(A.app, { timeout: 45_000 })
    await ap.waitForSelector('.butler-drawer.is-open', { timeout: 45_000 })
    await ap.waitForSelector('.butler__attn-row', { timeout: 5_000 })
    const attn = (await ap.locator('.butler__attn-title').allInnerTexts()).join('|')
    ok(attn.includes('架构评审'), `告警里应有那场会(实际 ${JSON.stringify(attn)}）`)
    const today = (await ap.locator('.butler__today-title').allInnerTexts()).join('|')
    ok(!today.includes('架构评审'), `「今天」不该重复它(实际 ${JSON.stringify(today)}）`)
  })
  await A.app.close()
  rmTemp(A.profile)
}

// ② 关掉提前量:同一场会必须留在「今天」—— CAL/SI/SRC 那几组要的就是这个前提
{
  const B = await launchApp({
    seed: { ...defaultSeed(), 'butler.json': noAttention(), 'tasks.json': tasks({ tasks: [meetingTask(6)] }) }
  })
  await check('TS2', 'noAttention() 种子:同一场会留在「今天」,且压根不产生告警', async () => {
    // 这条没有注意力触发,drawer 不会自己弹——显式点按钮(新签名要 app+page)。
    await openDrawer(B.app, B.page)
    const bp = await butlerPage(B.app)
    await bp.waitForSelector('.butler-drawer.is-open', { state: 'attached', timeout: 5_000 })
    const row = bp.locator('.butler__today-row').filter({ hasText: '架构评审' }).first()
    await row.waitFor({ state: 'attached', timeout: 8_000 })
    ok(true, '会议行在「今天」里')
    // 关掉的是**整类**,所以一条告警行都不该有(否则就还会把行从「今天」滤掉)。
    ok((await bp.locator('.butler__attn-row').count()) === 0, '不该有任何告警行')
  })
  await B.app.close()
  rmTemp(B.profile)
}

process.exit(report() ? 0 : 1)
