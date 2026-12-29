// 设置面板拆文件(P3-3,2026-09-05)之后的公共小工具:每个都被 2 个以上的面板文件用到,
// 放这儿避免 A 面板 import B 面板才能拿到一个格式化函数这种面板间横向依赖。
// 各自的原调用点:
//   fieldId          —— 几乎每个面板都用来给 `.settings__field` 打搜索锚点
//   fmtK             —— harness-settings.tsx(HarnessCard)+ model-settings.tsx(ModelSettings 等)
//   mcpStatusStyle   —— audit-view.tsx(CapabilitiesOverview)+ mcp-settings.tsx(McpSettings)
//   rulesToText/textToRules —— harness/model/butler 三个面板文件的权限名单编辑框

/** 搜索用的锚点 id —— 只做定位,不参与样式(样式在 `.settings__field` 上)。 */
export const fieldId = (anchor: string): string => `set-${anchor}`

/** 本地时间的紧凑写法(今天只给 HH:mm)。与主进程 butler-task-view 的口径一致。
 *  P3-3(2026-09-05)从 settings.tsx 搬到这儿:它原先留在那儿是因为 ButlerSettings 也要用
 *  而 ButlerSettings 当时还没搬走,搬走了就轮到 fmtWhen 自己也没理由继续赖着不动 ——
 *  继续放 settings.tsx 的话,butler-settings.tsx → settings.tsx → butler-settings.tsx
 *  就是一个真实的循环 import(import-cycles.test.ts 会红)。 */
export function fmtWhen(iso: string | undefined, now: number): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const sameDay = new Date(now).toDateString() === d.toDateString()
  return sameDay ? hhmm : `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
}

/** token 数的紧凑写法(150000 → 150K)。压缩窗口那几处文案共用。 */
export function fmtK(n: number): string {
  return `${Math.round(n / 1000)}K`
}

// MCP connection status → dot color + friendly Chinese label. Anything unknown is
// treated as a soft "未知" (amber) rather than alarming red.
export function mcpStatusStyle(status: string): { color: string; label: string } {
  switch (status) {
    case 'connected':
      return { color: 'var(--ok, #3a3)', label: '已连接' }
    case 'pending':
      return { color: '#e0a100', label: '连接中' }
    case 'needs-auth':
      return { color: '#e0a100', label: '需登录授权' }
    case 'failed':
      return { color: 'var(--err, #c33)', label: '连接失败' }
    case 'disabled':
      return { color: 'var(--muted, #999)', label: '已禁用' }
    default:
      return { color: '#e0a100', label: status || '未知' }
  }
}

/** 权限名单在 UI 里是"一行一条",存的是数组 —— 两边互转。 */
export const rulesToText = (rules: string[]): string => rules.join('\n')
export const textToRules = (text: string): string[] =>
  text
    .split(/[\n,,;;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
