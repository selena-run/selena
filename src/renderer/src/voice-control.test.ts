import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * 语音输入的**约定单测**:表现层只有一份,谁都不许手搓第二份。
 *
 * 这条规矩是有历史的。同一套语音原本在主对话和秘书抽屉各写了一遍,然后就漂了:秘书那侧
 * 缺 supported 守卫(设备不支持也照渲染)、缺密钥守卫(没配密钥点下去静默录一堆废音)、
 * 缺 aria-pressed、finalizing 时不 disable、定稿后不回焦,文案还各写了一版。
 * 现在收进 voice-control.tsx 了 —— 但下次有人要加第三个语音入口时,手搓一个
 * `<button className="composer__mic">` 永远比调 hook 容易。这个测试堵的就是那个洞。
 *
 * **是源码文本测试,不是渲染测试**:和 butler-sections.test.ts 同一个理由 —— 这条依赖链
 * 上有 marked/DOMPurify、AudioContext、图标主题,在 vitest 的 node 环境里 import 不进来;
 * 而要断言的事实("这些类名只能从那一个文件里出来")本来就是源码层面的。
 */
const FILES = ['App.tsx', 'settings.tsx', 'useVoiceInput.ts', 'voice-control.tsx'] as const
const SRC = Object.fromEntries(FILES.map((f) => [f, readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')])) as Record<
  (typeof FILES)[number],
  string
>

describe('语音输入只有一份实现', () => {
  it('getUserMedia 只出现在 useVoiceInput.ts', () => {
    for (const f of FILES) {
      const hit = SRC[f].includes('getUserMedia')
      expect(hit, `${f} 里出现了 getUserMedia —— 采集只能有一处,否则两路流会抢同一个麦克风`).toBe(f === 'useVoiceInput.ts')
    }
  })

  // 按钮和状态条的类名:出现在哪个文件里,就等于那个文件在自己造一套语音 UI。
  for (const cls of ['composer__mic', 'composer__voice', 'butler-orb']) {
    it(`${cls} 只出现在 voice-control.tsx`, () => {
      for (const f of FILES) {
        const hit = SRC[f].includes(cls)
        expect(hit, `${f} 里出现了 ${cls} —— 语音的按钮/状态条只能由 voice-control.tsx 产出`).toBe(f === 'voice-control.tsx')
      }
    })
  }

  // 守卫全都长在 voice-control.tsx 的那颗 <button> 上。漂移就是从"把 button 交出去"开始的,
  // 所以这里正面钉住它们还在。
  it('麦克风按钮带齐 supported / 密钥 / aria-pressed / finalizing 四道守卫', () => {
    const s = SRC['voice-control.tsx']
    expect(s, 'supported 为假时按钮不渲染').toContain('supported ?')
    expect(s, '未配密钥要引导去设置,不能静默失败').toContain('onNeedSetup()')
    expect(s).toContain("aria-pressed={phase === 'recording'}")
    expect(s).toContain("disabled={phase === 'finalizing'}")
  })
})
