// 登录过期 → 弹登录窗口:**人眼看一遍**(不是断言,是演示)。
//
// 和 auth-expiry-probe.mjs 同一条线路,区别只有三点:窗口是**前台**的、推完事件**不关**、
// 用的是**临时 profile**(你真实的对话/待办/凭据一个都不碰)。
//
// 推进去的那两条事件,和 translateSdkMessage 撞上登录过期时吐的**逐字相同**
// (src/main/agent-translate.ts 的 assistant 分支)—— 只有"产生它们的那条 SDK 消息"是合成的:
// 真造一次过期要把你的令牌弄废,而这个 Claude Code 会话本身就跑在那份令牌上。
//
// 跑法(在仓库根目录):
//   node e2e/auth-expiry-demo.mjs          ← 安全档:Selena 用的 claude 换成**假**的,不会真起 OAuth
//   REAL_CLAUDE=1 node e2e/auth-expiry-demo.mjs   ← 真的 `claude auth login`(会开浏览器)
// 看完 Ctrl-C 退出。
//
// 核心登录框只给一条命令(档 1);「在 Selena 里登录」按钮来自插件,
// 装了才有。按钮点开的终端跑的是 claudeBinPath() 那个**绝对路径** —— 换 PATH 拦不住它,
// 所以安全档走 SELENA_E2E_CLAUDE_BIN(claude-auth.ts 的 claudeBinResolution 认它)。

import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REAL = process.env.REAL_CLAUDE === '1'

if (!REAL) {
  const dir = mkdtempSync(join(tmpdir(), 'selena-fakebin-'))
  const fake = join(dir, 'claude')
  writeFileSync(
    fake,
    [
      '#!/bin/sh',
      'echo ""',
      'echo "  [这是演示用的假 claude —— 真实情况下这里是 Claude 的登录流程]"',
      'echo "  收到的子命令:$*"',
      'echo ""',
      'while :; do sleep 1; done',
      ''
    ].join('\n')
  )
  chmodSync(fake, 0o755)
  process.env.SELENA_E2E_CLAUDE_BIN = fake
}

// 前台起(默认 e2e 是后台不上屏的),并且别让加速时钟影响观感。
process.env.SELENA_E2E_FOREGROUND = '1'
process.env.SELENA_E2E_KEEP = '1'

const { launchApp, pushAgentEvent, sleep } = await import('./harness.mjs')
const { defaultSeed } = await import('./seeds.mjs')

// 和 src/main/agent-helpers.ts 的 AUTH_EXPIRED_TEXT 保持一致(演示脚本不 import 主进程模块)。
const AUTH_EXPIRED_TEXT =
  '你的 Claude 登录过期了(令牌没能自动续上),这一轮我没跑成。我把登录窗口打开了 —— 登好之后,把刚才那句再发一次就行,这段对话不会丢。'

const TAB = {
  id: 't1',
  title: '演示对话',
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log: [
    { id: 1, kind: 'user', text: '帮我把首页那张图换掉' },
    { id: 2, kind: 'assistant', text: '好的,我先看看现在用的是哪一张。' },
    { id: 3, kind: 'user', text: '继续' }
  ]
}

const M = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: [TAB], activeTabId: 't1' } }
})
await sleep(1200)

console.log('\n① 先推那句英文**修好之后**该有的样子:中文正文(这条就是顶掉 "Failed to authenticate: …" 的那条)')
await pushAgentEvent(M.app, { kind: 'assistant-text', runId: 't1', text: AUTH_EXPIRED_TEXT })
await sleep(1500)

console.log('② 再推 auth-required —— 登录窗口应该当场弹出来')
await pushAgentEvent(M.app, { kind: 'auth-required', runId: 't1' })

console.log(`
可以试的几件事:
  · 弹窗里给的是一条命令(带 CLAUDE_CONFIG_DIR 前缀),点「复制命令」拿去自己的终端里跑
  · 装了加登录方式的插件的话,还有「在 Selena 里登录」:点开的终端跑的是
    ${REAL ? '真的 `claude auth login`' : '**假** claude(会把收到的子命令打出来:auth login)'}
  · 点「关闭」→ 弹窗收起,但对话上方那条「去登录」的横幅还在(关掉后有 5 分钟静默期,
    期间助理再撞上也不会把弹窗糊回来 —— 横幅是留在原地的那条回来的路)
  · 想看助理撞上时也弹得出来:Ctrl-C 后把上面那条事件的 runId 改成 '__butler__' 再跑一次

看完 Ctrl-C 退出(用的是临时 profile,你真实的数据一个都没碰)。
`)

await new Promise(() => {})
