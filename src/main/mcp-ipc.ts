// MCP server config + skills IPC handlers. Main owns config + encrypted secrets;
// the renderer only names servers by id. Thin — no shared session state.

import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  addServer,
  getFlags,
  listAllSkillNames,
  listServers,
  removeServer,
  secretsAvailable,
  setFlags,
  setSecret,
  syncClaudeCodeServers,
  toggleServer,
  updateServer
} from './mcp'
import { capabilitiesSnapshot, refreshCapabilities } from './agent'
import { approveSkill, listLearnedSkills, removeSkill } from './learned-skills'
import { importUserSkillDir, listUserSkills, removeUserSkill, writeUserSkill } from './user-skills'
import { discoverGithubSkills, installGithubSkills } from './skills-github'
import { reloadButlerSkills } from './butler-ipc'
import { reloadAllSessionsSkills } from './ipc-context'
import { CH } from '../shared/api/channels'

/** 技能变了 → 秘书 + 全部主对话标签页一起重读(P1(c))。两条各自 best-effort,互不影响。 */
async function reloadAllSkillConsumers(): Promise<void> {
  reloadAllSessionsSkills()
  await reloadButlerSkills()
}

export function registerMcpHandlers(): void {
  // ── MCP servers (main owns config + encrypted secrets) ───────────────────────
  ipcMain.handle(CH.mcp.list, () => listServers())
  ipcMain.handle(CH.mcp.add, (_e, input: unknown) => addServer(input))
  ipcMain.handle(CH.mcp.update, (_e, id: unknown, input: unknown) => updateServer(id, input))
  ipcMain.handle(CH.mcp.remove, (_e, id: unknown) => removeServer(id))
  ipcMain.handle(CH.mcp.toggle, (_e, id: unknown, enabled: unknown) => toggleServer(id, enabled))
  ipcMain.handle(CH.mcp.setSecret, (_e, id: unknown, name: unknown, value: unknown) => setSecret(id, name, value))
  ipcMain.handle(CH.mcp.secretsStatus, () => ({ available: secretsAvailable() }))
  ipcMain.handle(CH.mcp.getFlags, () => getFlags())
  ipcMain.handle(CH.mcp.setFlags, (_e, flags: unknown) => setFlags(flags))
  // 项目工具条那颗「这个项目默认启用哪些技能」药丸(project-engine.tsx)的数据源——和真正
  // 建会话时 `sessionSkills()`/`buildSkillsForWire()` 用的是同一个 `listAllSkillNames()`。
  ipcMain.handle(CH.mcp.listSkillNames, () => listAllSkillNames())
  // §10 第 11 条:常态的「从 Claude Code 同步」按钮,不是升级时的一次性迁移——可以随时点、
  // 点多少次都行(已同步过的按 id 跳过,不会重复加)。
  ipcMain.handle(CH.mcp.syncClaudeCode, () => syncClaudeCodeServers())

  // ── 用户自己的技能(userData/skills-plugin/skills/,P1(a)(b))────────────────
  // (a) 结构化列出(读 SKILL.md frontmatter),形状跟 `learned` 那批一致(`LearnedSkill`),
  //     列表组件因此可以共用一份渲染。
  // (b) 增删改导入,`slug` 全部在 user-skills.ts 里过白名单校验(渲染层给不了任意路径)。
  // 每个改动落地的入口都顺手让所有活会话(秘书 + 主对话)重读一遍(P1(c))——不然用户点了
  // 「用起来」什么都不会发生,直到下次重开对话,那正是本仓最讨厌的静默失效。
  ipcMain.handle(CH.skills.list, () => listUserSkills())
  ipcMain.handle(CH.skills.write, async (_e, slug: unknown, description: unknown, body: unknown) => {
    const res = writeUserSkill(slug, description, body)
    if (res.ok) await reloadAllSkillConsumers()
    return res
  })
  ipcMain.handle(CH.skills.removeUser, async (_e, slug: unknown) => {
    const res = removeUserSkill(slug)
    if (res.ok) await reloadAllSkillConsumers()
    return res
  })
  // 目录选择框由 main 自己弹(见 harness-ipc.ts `pick-local-parent` 的先例)——渲染层给不了
  // 任意本机路径,只能说"我要导入"。取消 → { ok:false, reason:'canceled' }。
  ipcMain.handle(CH.skills.import, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await (win
      ? dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选一个技能文件夹(需要包含 SKILL.md)' })
      : dialog.showOpenDialog({ properties: ['openDirectory'] }))
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, reason: 'canceled' }
    const res = importUserSkillDir(picked.filePaths[0])
    if (res.ok) await reloadAllSkillConsumers()
    return res
  })
  // 「从 GitHub 安装」——对齐社区 `npx skills add` 的两步走:先查找(只读 GitHub,不落盘),
  // 用户看过正文勾选之后再装(装的是**整个技能目录**,不只是 SKILL.md)。查找结果不缓存在 main
  // 里,渲染层把勾中的候选原样传回来——里面的 owner/repo/branch/dir 在 main 侧逐个重新校验。
  ipcMain.handle(CH.skills.githubDiscover, (_e, repoRef: unknown) => discoverGithubSkills(repoRef))
  ipcMain.handle(CH.skills.githubInstall, async (_e, candidates: unknown) => {
    const existing = new Set(listUserSkills().map((s) => s.slug))
    const res = await installGithubSkills(candidates, existing)
    if (res.added.length > 0) await reloadAllSkillConsumers()
    return res
  })

  // ── 沉淀的技能(她自己写的操作手册;批准前在 pending/ 里,SDK 发现不了)────────
  // 批准后要让**在跑的**秘书会话重读技能目录:不然用户点了「用起来」什么都不会发生,
  // 直到下次重开对话 —— 那正是本仓最讨厌的静默失效。
  ipcMain.handle(CH.skills.learned, () => listLearnedSkills())
  ipcMain.handle(CH.skills.approve, async (_e, slug: unknown) => {
    const res = approveSkill(slug)
    if (res.ok) await reloadButlerSkills()
    return res
  })
  ipcMain.handle(CH.skills.remove, async (_e, slug: unknown) => {
    const res = removeSkill(slug)
    if (res.ok) await reloadButlerSkills()
    return res
  })
  // 能力总览。**挂载时读缓存(瞬时、不起进程),点「刷新」才现查**(零 token,走控制协议 ——
  // 见 agent.ts refreshCapabilities 的注释:为什么只能这么拿,以及走别的写法要花两毛钱)。
  ipcMain.handle(CH.mcp.capabilities, (_e, force: unknown) =>
    force === true ? refreshCapabilities() : capabilitiesSnapshot()
  )
}
