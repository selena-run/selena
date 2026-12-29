// ─────────────────────────────────────────────────────────────────────────────
// npm-latest × 真 npm —— 让 spawn 那一半和真实的 npm 输出握一次手。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独一份:`npm-latest.test.ts` 测的是 `parseViewJson`,输入是我**手写的**那串
// `"0.3.308"\n`。那份测试证明的是「我能解析我以为 npm 会输出的东西」—— 而要紧的是
// 「我能解析 npm **实际**输出的东西」。npm 换个版本多打一行 notice、把 json 包一层、
// 或者镜像返回个别的形状,手写那份照样全绿,节点上却永远是 `latest: null`。
//
// ⚠️ 默认 **skip**:它要真起 npm、真出网(实测 1.1~1.9s)。`npm test` 不该依赖网络。
//    跑它:`SELENA_LIVE_NPM=1 npx vitest run src/main/harness/node/npm-latest.live.test.ts`
//
// ⓘ 2026-10-22 在执行节点这台机器上真跑过,读数记在下面的断言注释里。

import { describe, it, expect } from 'vitest'

import { parseVersion } from '../../../shared/harness-version'

import { sdkLatest } from './npm-latest'

const LIVE = process.env['SELENA_LIVE_NPM'] === '1'

describe.skipIf(!LIVE)('sdkLatest —— 真 npm', () => {
  it(
    '问得到 latest,而且认得出是三段版本号',
    async () => {
      const r = await sdkLatest()
      // 2026-10-22 实测:{ latest: '0.3.308', registry: 'https://registry.npmmirror.com', error: null }
      expect(r.error).toBeNull()
      // 钉"解析得出来",不钉具体版本号 —— 后者明天就会变,而且变了也不是 bug。
      expect(parseVersion(r.latest)).not.toBeNull()
      // ★ registry 不许是空的:`ahead` 那一支全靠它才说得清(见 upstreamVerdict 的注释)。
      expect(r.registry).toMatch(/^https?:\/\//)
    },
    30_000
  )
})
