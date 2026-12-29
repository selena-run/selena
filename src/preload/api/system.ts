// Factory for the small system/misc namespaces of window.api that have no domain of
// their own. Returns them as a bundle that index.ts spreads into the composition.

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ClipboardImage, SelenaApi } from '../../shared/api'
import { coerceBuildStamp, type BuildStamp } from '../../shared/build-stamp'
import { isNavTarget } from '../../shared/nav'
import { CH } from '../../shared/api/channels'

type SystemApis = Pick<
  SelenaApi,
  | 'browser'
  | 'clipboard'
  | 'closeGuard'
  | 'diag'
  | 'notify'
  | 'store'
  | 'images'
  | 'background'
  | 'skills'
  | 'audit'
  | 'auth'
  | 'suggestions'
  | 'agents'
  | 'commands'
  | 'hooks'
  | 'toolPolicy'
  | 'agentShell'
>

export function createSystemApis(): SystemApis {
  return {
    /** Link opening: in-app window / OS default handler / a specific app (macOS). */
    browser: {
      open: (url): void => {
        ipcRenderer.send(CH.browser.open, url)
      },
      openExternal: (url): void => {
        ipcRenderer.send(CH.browser.openExternal, url)
      },
      apps: () => ipcRenderer.invoke(CH.openwith.list),
      openWith: (url, appId) => ipcRenderer.invoke(CH.openwith.open, url, appId),
      lookUpWord: (word) => ipcRenderer.invoke(CH.browser.lookUpWord, word)
    },

    /** System clipboard — read/written by the main process (bypasses sandbox/permission gates). */
    clipboard: {
      writeText: (text): void => {
        ipcRenderer.send(CH.clipboard.write, text)
      },
      // 读不到时给空串而不是抛:调用方是 yank(⌃Y),而"粘不到外面复制的东西"该退化成
      // "粘环里的那条",不该变成一次异常。空串在 adoptClipboard 那边正好是"什么都不做"。
      readText: async (): Promise<string> => {
        try {
          const t: unknown = await ipcRenderer.invoke(CH.clipboard.read)
          return typeof t === 'string' ? t : ''
        } catch {
          return ''
        }
      },
      // 同上:读不到给 null 而不是抛。调用方是 ⌃Y 的粘图分支,而"剪贴板里没图"是**常态**
      // 不是异常 —— 它拿到 null 就顺势往下走文本那条路。
      // 形状也校验一遍:主进程那边只会给这一种形状,但 preload 是信任边界上的最后一道,
      // 让形状不对的东西流进渲染层等于把崩溃推迟到更难查的地方。
      readImage: async (): Promise<ClipboardImage | null> => {
        try {
          const r: unknown = await ipcRenderer.invoke(CH.clipboard.readImage)
          if (!r || typeof r !== 'object') return null
          const { mediaType, dataBase64 } = r as Partial<ClipboardImage>
          if (typeof mediaType !== 'string' || typeof dataBase64 !== 'string') return null
          return { mediaType, dataBase64 }
        } catch {
          return null
        }
      }
    },

    /**
     * 关整扇窗之前那句确认。三条通道都是**单向 send**,没有 invoke ——
     * 主进程那边是「发问 → 等一声 showing → 等一声 answer」的状态机,而 invoke 的
     * Promise 在渲染层崩掉时**永远不 settle**,那正好是这里最需要看见的那种失败。
     */
    closeGuard: {
      onAsk: (callback): (() => void) => {
        // 形状不对就不回调 ⇒ 界面不 ACK ⇒ 主进程 1.5s 后退回原生框(带同一份正文),不会卡死。
        const listener = (_e: IpcRendererEvent, q: unknown): void => {
          const o = q as { message?: unknown; detail?: unknown; ok?: unknown } | null
          if (!o || typeof o.message !== 'string' || typeof o.detail !== 'string' || typeof o.ok !== 'string') return
          callback({ message: o.message, detail: o.detail, ok: o.ok })
        }
        ipcRenderer.on(CH.closeGuard.ask, listener)
        return () => {
          ipcRenderer.removeListener(CH.closeGuard.ask, listener)
        }
      },
      showing: (): void => {
        ipcRenderer.send(CH.closeGuard.showing)
      },
      answer: (confirmed): void => {
        ipcRenderer.send(CH.closeGuard.answer, confirmed === true)
      },
      // 单向 send,同上面三条:主进程退出时同步读它记着的数,从不回头问渲染层(理由见
      // shared/api/system.ts 的 reportDrafts)。形状由主进程那头再校验一遍(noteDraftCount)。
      reportDrafts: (source, count): void => {
        ipcRenderer.send(CH.closeGuard.drafts, source, count)
      },
      // ⌘Q 那句确认:同上面关窗那三条,全是单向 send。载荷跨进程来,形状不对就不挂框
      // (主进程等不到 showing 会自己退回原生框,不会卡死)。
      onQuitAsk: (callback): (() => void) => {
        const listener = (_e: IpcRendererEvent, q: unknown): void => {
          const o = q as { message?: unknown; detail?: unknown } | null
          if (!o || typeof o.message !== 'string' || typeof o.detail !== 'string') return
          callback({ message: o.message, detail: o.detail })
        }
        ipcRenderer.on(CH.closeGuard.quitAsk, listener)
        return () => {
          ipcRenderer.removeListener(CH.closeGuard.quitAsk, listener)
        }
      },
      onQuitDismiss: (callback): (() => void) => {
        const listener = (): void => callback()
        ipcRenderer.on(CH.closeGuard.quitDismiss, listener)
        return () => {
          ipcRenderer.removeListener(CH.closeGuard.quitDismiss, listener)
        }
      },
      quitShowing: (): void => {
        ipcRenderer.send(CH.closeGuard.quitShowing)
      },
      quitAnswer: (confirmed): void => {
        ipcRenderer.send(CH.closeGuard.quitAnswer, confirmed === true)
      }
    },

    /** 渲染层诊断出口 —— ErrorBoundary 把渲染异常送进主进程的有界崩溃日志。 */
    diag: {
      reportRendererError: (area, detail): void => {
        ipcRenderer.send(CH.diag.rendererError, area, detail)
      },
      // 入站也校形状(`coerceBuildStamp`):主进程那边已经 coerce 过一次,但这里是信任边界上
      // 的最后一道。**认不出一律 null**,不补默认值 —— 一个编出来的版本号比没有版本号更坏。
      buildStamp: async (): Promise<BuildStamp | null> => {
        try {
          return coerceBuildStamp(await ipcRenderer.invoke(CH.diag.buildStamp))
        } catch {
          return null
        }
      }
    },

    /** System notifications (shown from the main process) + 点开它们之后往哪儿跳。 */
    notify: {
      show: (title, body, target, eventKey): void => {
        ipcRenderer.send(CH.notify.show, title, body ?? '', target, eventKey)
      },
      setBadge: (count): void => {
        ipcRenderer.send(CH.badge.set, count)
      },
      dismiss: (eventKey): void => {
        ipcRenderer.send(CH.notify.dismiss, eventKey)
      },
      ackHere: (eventKey): void => {
        ipcRenderer.send(CH.notify.ackHere, eventKey)
      },
      onAck: (callback): (() => void) => {
        const listener = (_event: IpcRendererEvent, key: unknown): void => {
          // 跨进程载荷再验一次(同下面 onGoto 对 target 的做法)。空串等于没说,丢掉。
          if (typeof key === 'string' && key) callback(key)
        }
        ipcRenderer.on(CH.notify.ack, listener)
        return () => {
          ipcRenderer.removeListener(CH.notify.ack, listener)
        }
      },
      onWindowActive: (callback): (() => void) => {
        const listener = (_event: IpcRendererEvent, active: unknown): void => {
          // 跨进程载荷再验一次:不是布尔就丢掉 —— 宁可退回只看 document.hasFocus(),也别把
          // 一个怪值当成「在前台」把横幅压掉。
          if (typeof active === 'boolean') callback(active)
        }
        ipcRenderer.on(CH.notify.windowActive, listener)
        return () => {
          ipcRenderer.removeListener(CH.notify.windowActive, listener)
        }
      },
      onGoto: (callback): (() => void) => {
        const listener = (_event: IpcRendererEvent, target: unknown): void => {
          // 跨进程载荷,主进程验过也再验一次(同 shortcuts 对 panelId 的做法)。
          if (isNavTarget(target)) callback(target)
        }
        ipcRenderer.on(CH.nav.goto, listener)
        return () => {
          ipcRenderer.removeListener(CH.nav.goto, listener)
        }
      },
      ready: (): void => {
        ipcRenderer.send(CH.nav.ready)
      }
    },

    /** Persisted app state (tabs / per-tab settings + resume / appearance prefs / …). */
    store: {
      load: () => ipcRenderer.invoke(CH.store.load),
      save: (state, logs): void => {
        ipcRenderer.send(CH.store.save, state, logs)
      }
    },

    /** Chat image sidecar store — persist pasted images, get back content-ids for the log. */
    images: {
      save: (images) => ipcRenderer.invoke(CH.images.save, images)
    },

    /** Background wallpaper — pick + persist a whole-window background image. */
    background: {
      pick: () => ipcRenderer.invoke(CH.bg.pick)
    },

    /** Skills — user's own skills-plugin (structured, P1(a)(b)) + her distilled ones. */
    skills: {
      list: () => ipcRenderer.invoke(CH.skills.list),
      write: (slug, description, body) => ipcRenderer.invoke(CH.skills.write, slug, description, body),
      removeUser: (slug) => ipcRenderer.invoke(CH.skills.removeUser, slug),
      import: () => ipcRenderer.invoke(CH.skills.import),
      learned: () => ipcRenderer.invoke(CH.skills.learned),
      approve: (slug) => ipcRenderer.invoke(CH.skills.approve, slug),
      remove: (slug) => ipcRenderer.invoke(CH.skills.remove, slug),
      githubDiscover: (repoRef) => ipcRenderer.invoke(CH.skills.githubDiscover, repoRef),
      githubInstall: (candidates) => ipcRenderer.invoke(CH.skills.githubInstall, candidates)
    },

    /** P3:自定义子代理(userData/agents.json)。 */
    agents: {
      list: () => ipcRenderer.invoke(CH.agents.list),
      write: (name, def) => ipcRenderer.invoke(CH.agents.write, name, def),
      remove: (name) => ipcRenderer.invoke(CH.agents.remove, name),
      syncClaudeCode: () => ipcRenderer.invoke(CH.agents.syncClaudeCode)
    },

    /** P3:自定义 slash 命令(userData/commands-plugin/commands/*.md)。 */
    commands: {
      list: () => ipcRenderer.invoke(CH.commands.list),
      write: (slug, description, body) => ipcRenderer.invoke(CH.commands.write, slug, description, body),
      remove: (slug) => ipcRenderer.invoke(CH.commands.remove, slug),
      syncClaudeCode: () => ipcRenderer.invoke(CH.commands.syncClaudeCode)
    },

    /** P3:用户 hooks——结构性不能拒绝工具调用(shared/api/p3.ts HooksApi 文件头)。 */
    hooks: {
      list: () => ipcRenderer.invoke(CH.hooks.list),
      write: (id, event, matcher, command) => ipcRenderer.invoke(CH.hooks.write, id, event, matcher, command),
      remove: (id) => ipcRenderer.invoke(CH.hooks.remove, id),
      syncClaudeCode: () => ipcRenderer.invoke(CH.hooks.syncClaudeCode)
    },

    /** P3:工具集白名单(tools/disallowedTools/toolAliases)。 */
    toolPolicy: {
      get: () => ipcRenderer.invoke(CH.toolPolicy.get),
      set: (policy) => ipcRenderer.invoke(CH.toolPolicy.set, policy)
    },

    /** agent 命令用的 shell(shared/agent-shell.ts)。 */
    agentShell: {
      get: () => ipcRenderer.invoke(CH.agentShell.get),
      set: (path) => ipcRenderer.invoke(CH.agentShell.set, path),
      probe: (path) => ipcRenderer.invoke(CH.agentShell.probe, path)
    },

    /** Read-only audit log of tool-permission decisions. */
    audit: {
      list: () => ipcRenderer.invoke(CH.audit.list)
    },

    /** Proactive login precheck (heuristic; real auth is proven on first agent turn). */
    auth: {
      precheck: () => ipcRenderer.invoke(CH.auth.precheck),
      relogin: () => ipcRenderer.invoke(CH.auth.relogin),
      loginCommand: () => ipcRenderer.invoke(CH.auth.loginCommand),
      // 「系统 ~/.claude 里还躺着多少旧会话」+ 「把它们接过来」。两条分开:前者只读、随便调,
      // 后者真的动盘、只在人点了确定之后调(见 shared/api/system.ts 上的说明)。
      claudeHomePlan: () => ipcRenderer.invoke(CH.auth.claudeHomePlan),
      claudeHomeMigrate: () => ipcRenderer.invoke(CH.auth.claudeHomeMigrate)
    },

    /** Daily AI-generated welcome-screen example chips (cached per day in main). */
    suggestions: {
      today: (opts) => ipcRenderer.invoke(CH.suggestions.today, opts)
    }
  }
}
