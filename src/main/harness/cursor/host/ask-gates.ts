// ─────────────────────────────────────────────────────────────────────────────
// 让 SDK 在两件它默认不问的事上也来问:工作区里改文件、读工作区外的文件
// ─────────────────────────────────────────────────────────────────────────────
//
// SDK 1.7.0 给了审批回调之后走「每次都问」,但其实不全:跑命令、删文件、在工作区外写会来问,工作区里新建 / 改文件
// 直接就写,读哪儿的文件都不问(拿真 SDK 的权限类跑过,12-24)。那样手动档、「永不允许」里的 Edit、受保护的路径
// 全都管不到它。
//
// 两个开关它自己都有,只是没放进公开选项:写文件前看 `permissions.promptWorkspaceWrites`,读文件前看
// `permissions.readBoundary`。`permissions` 是个普通对象,上面没有这两个键,于是在这个进程的 Object.prototype 上
// 各放一个 getter,只对长得像权限对象的回值。主代理、子代理都管得住,来问写文件的时候还带着 diff。SDK 的文件一个没改。
//
// 打开之后仍然不问的:读工作区里的文件、搜索、联网;往系统临时目录里写。
//
// ⚠️ 这是没有写进文档的行为,换 SDK 版本可能失效。所以加载之前先核一遍 SDK 里还有没有这两个开关,缺一个就不许用
//    (`missingAskGate`);跑起来以后 cursor-session.ts 还会对一次账:改成了却没来问过,就告诉用户。
//
// R7:只用 node 自带模块。

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const GATES: Record<string, unknown> = { promptWorkspaceWrites: true, readBoundary: 'workspace' }

/** `readBoundary` 在沙箱策略上也有,含义不同:只认权限对象。 */
const isPermissions = (o: object): boolean => Object.hasOwn(o, 'approvalMode') && Object.hasOwn(o, 'userConfiguredPolicy')

/** 要在加载 SDK 之前调。只许在宿主那个单独的进程里用。 */
export function openAskGates(): void {
  for (const [key, value] of Object.entries(GATES)) {
    Object.defineProperty(Object.prototype, key, {
      enumerable: false,
      configurable: true,
      get(this: object) {
        return isPermissions(this) ? value : undefined
      },
      // 只有 getter 的话,别的对象给自己赋这个字段会失败。
      set(this: object, v: unknown) {
        Object.defineProperty(this, key, { value: v, enumerable: true, configurable: true, writable: true })
      }
    })
  }
}

/** SDK 的入口目录里两个开关都还找得到就回 null,否则回要给用户看的原因。 */
export function missingAskGate(sdkDir: string): string | null {
  const left = new Set(Object.keys(GATES))
  for (const f of readdirSync(sdkDir)) {
    if (!f.endsWith('.js')) continue
    const src = readFileSync(join(sdkDir, f), 'utf8')
    for (const key of left) if (src.includes(key)) left.delete(key)
    if (left.size === 0) return null
  }
  return '这个版本的 Grok Build SDK 改文件或读工作区外的文件之前不会来问,Selena 拦不住它,所以没有启用。'
}
