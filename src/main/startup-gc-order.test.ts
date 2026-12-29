// 启动期图片 GC 的位置 —— 源码层的闸(同 close-guard.test.ts 的做法:index.ts 的启动链
// 要起一整个 Electron 才跑得到,而这里要钉的只是顺序)。
//
// 图片边车 GC 挪到了窗口 ready-to-show 之后(scheduleStartupImageGc),不再挡首屏;理由全文在
// index.ts 的 scheduleStartupImageGc 注释里。

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'

const INDEX = readFileSync(new URL('./index.ts', import.meta.url), 'utf8')

/** whenReady 链本体(函数定义之外)—— 从 `registerImageProtocol()` 那句调用开始算。 */
const BOOT = INDEX.slice(INDEX.indexOf('    registerImageProtocol()\n'))

describe('启动清扫的位置', () => {
  it('图片 GC 不在建窗口之前同步跑', () => {
    const windowAt = BOOT.indexOf('createWindow()\n')
    expect(windowAt).toBeGreaterThan(0)
    expect(BOOT.slice(0, windowAt)).not.toMatch(/gcImages\(/)
  })

  it('图片 GC 挂在第一个窗口的 ready-to-show 上,且只跑一次', () => {
    expect(BOOT).toMatch(/const firstWindow = createWindow\(\)\n[\s\S]{0,80}scheduleStartupImageGc\(firstWindow\)/)
    const fn = INDEX.slice(INDEX.indexOf('function scheduleStartupImageGc('))
    const body = fn.slice(0, fn.indexOf('\n}\n'))
    expect(body).toMatch(/win\.once\('ready-to-show'/)
    // 四份引用源:state、tab-cold/ 里的聊天记录(拆分之后图片 id 在那儿)、秘书快照、待办快照
    expect(body).toMatch(/gcImages\(\[st, \[\.\.\.logs\.values\(\)\], getButlerSnapshot\(\), getTasksSnapshot\(\)\]\)/)
    expect(body).toMatch(/if \(done\) return/)
  })
})
