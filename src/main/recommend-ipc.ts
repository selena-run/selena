// 新对话空态「推荐仓库」+「大模型资讯」的 IPC。抓取逻辑各自在 recommend-repos.ts /
// recommend-news.ts,这里只做通道 + 收窄不可信入参(同 diagram-ipc.ts 的薄封装约定)。

import { ipcMain } from 'electron'
import { getRecommendedRepos } from './recommend-repos'
import { getLlmNews } from './recommend-news'
import { CH } from '../shared/api/channels'

function coerceRefresh(opts: unknown): { refresh: boolean } {
  const o = opts && typeof opts === 'object' ? (opts as { refresh?: unknown }) : {}
  return { refresh: o.refresh === true }
}

export function registerRecommendHandlers(): void {
  ipcMain.handle(CH.recommend.repos, (_event, opts: unknown) => getRecommendedRepos(coerceRefresh(opts)))
  ipcMain.handle(CH.recommend.news, (_event, opts: unknown) => getLlmNews(coerceRefresh(opts)))
}
