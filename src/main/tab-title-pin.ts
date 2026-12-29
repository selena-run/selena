// 插件开的对话标题是它起的(「发布 · 某某服务」),不让智能标题盖掉。只管到这次运行结束。
const pinned = new Set<string>()

export function pinTitle(tabId: string): void {
  pinned.add(tabId)
}

export function unpinTitle(tabId: string): void {
  pinned.delete(tabId)
}

export function isTitlePinned(tabId: string): boolean {
  return pinned.has(tabId)
}
