// 回退 / 分叉(P3-1 从 App() 拆出来的第 6/6 簇,也是最后一簇)。管的是 S6 那一组:按检查点
// 回退磁盘文件(`restoreCheckpoint`/`previewRewind`)、把对话分叉成新标签
// (`forkFromHere`)、两件事一起做(`forkAndRewind`),以及 C1/C2 的「改写重发」
// (`startEdit`/`resendEdited`,连同它的 `editing` 状态)。
//
// 这一簇借用 `useTabs.ts` 已经点名过的三样东西(见那份文件头注释)——`patchTab`/
// `idCounter`/`resumeSessionInNewTab`——不因为借用就把它们的本体挪过来。另外还借
// `sendTurn`(发一轮消息,语义上不属于"回退/分叉",同一份 useTabs.ts 注释里也点了名)、
// `setInput`+`inputRef`(composer 簇的"当前那份输入框"写入口 + 焦点 ref,`startEdit`
// 要把原话填回去并把光标放到末尾)。全部经 `deps` 参数借入,和 `useRightPane.ts` 的
// 借用方式一致。
//
// `pid` 只在 `restoreCheckpoint` 里当一个**兜底**用(`rt?.projectId || pid`,tab 理论上
// 总能找到,这只是防一个不该发生的 undefined)——不是这一簇自己的状态。

import { useRef, useState } from 'react'
import type { Attachment, Tab, UserChatItem } from './chat-types'
import { rewindCtxFor } from './chat-log'
import { isRewindUndo, type ForkResult, type ImageInput, type RewindPreview, type RewindResult } from '../../shared/agent'
import { effortToWire } from '../../shared/agent-choices'

export interface UseRewindDeps {
  /** 分叉/改写重发落地后,在**新标签**里恢复历史(`useTabs()` 的返回值,借用)。 */
  resumeSessionInNewTab: (
    sessionId: string | null,
    title: string,
    opts?: { inherit?: string; after?: (tabId: string) => void }
  ) => void
  /** 改写重发确认分叉后,把改写的那句话发进新标签(App.tsx 的 function 声明,借用)。 */
  sendTurn: (text: string, images?: ImageInput[], atts?: Attachment[], intoTabId?: string) => void
  /** 「当前那份」输入框的写入口(composer 簇,借用)——`startEdit` 把原话填回去。 */
  setInput: (v: string) => void
  /** composer 的 textarea ref——`startEdit` 把焦点和光标一起放过去(composer 簇,借用)。 */
  inputRef: React.RefObject<HTMLTextAreaElement | null>
}

export interface UseRewindResult {
  /** C1 正在改写哪一条:定位到 tab + 那条提问的 uuid/itemId,null = 没在改写。 */
  editing: { tabId: string; uuid: string; itemId: number } | null
  setEditing: React.Dispatch<React.SetStateAction<{ tabId: string; uuid: string; itemId: number } | null>>
  /** 回退到这个检查点;传通知上的撤销凭据就是撤销那次回退。 */
  restoreCheckpoint: (uuid: string) => void
  /** Dry-run 预览:回退到这个检查点会改哪些文件,给确认弹层用,不落地。 */
  previewRewind: (uuid: string) => Promise<RewindPreview>
  forkFromHere: (uuid: string) => void
  forkAndRewind: (uuid: string) => void
  startEdit: (item: UserChatItem) => void
  resendEdited: (uuid: string, text: string, images: ImageInput[], atts: Attachment[]) => Promise<boolean>
}

/**
 * 回退 / 分叉。`tabs`/`activeId`/`patchTab`/`idCounter` 借自 `useTabs()`(标签簇),
 * `pid` 借自 `useProjects()`(项目管理簇)——这一簇不反过来碰它们的状态本身。
 */
export function useRewind(
  pid: string,
  tabs: Tab[],
  activeId: string,
  patchTab: (id: string, fn: (t: Tab) => Tab) => void,
  idCounter: React.RefObject<number>,
  deps: UseRewindDeps
): UseRewindResult {
  const [editing, setEditing] = useState<{ tabId: string; uuid: string; itemId: number } | null>(null)

  // 这一簇自己的"最新值"镜像——服务 App.tsx 那几个只在挂载时注册一次的稳定回调 ref
  // (restoreRef/forkRef/forkRewindRef/startEditRef,见 App.tsx)读取,免于陈旧闭包。
  // 同 useTabs.ts/useRightPane.ts 的 liveRef,道理一样、各管各的一份。
  const liveRef = useRef({ pid, tabs, activeId })
  liveRef.current = { pid, tabs, activeId }

  // S6: roll the active conversation's project files back to a checkpoint. On success,
  // reflect it in the preview and post a plain-language notice. (Files revert; the SDK
  // conversation context is not rewound — the AI still "remembers" the later steps.)
  //
  // `uuid` 也可以是通知上的撤销凭据(`undo`):主进程那边拿凭据再调一次 rewind 就是撤销,
  // 这里要换的只是那几句话,和「哪一条在转圈」。
  function restoreCheckpoint(uuid: string, id = liveRef.current.activeId): void {
    const undoing = isRewindUndo(uuid)
    if (liveRef.current.tabs.find((t) => t.id === id)?.items.some((it) => it.kind === 'notice' && it.undo === uuid && it.undoing)) return
    patchTab(id, (t) => ({
      ...t,
      items: t.items.map((it) => {
        if (it.kind === 'checkpoint' && it.uuid === uuid) return { ...it, restoring: true }
        return it.kind === 'notice' && it.undo === uuid ? { ...it, undoing: true } : it
      })
    }))
    void window.api.agent
      .rewind(id, uuid, rewindCtxFor(liveRef.current.tabs, id))
      .catch((): RewindResult => ({ ok: false, filesChanged: 0 }))
      .then((r) => {
        const done = undoing ? `已撤销回退(放回了 ${r.filesChanged} 个文件)。` : `已回到这个版本(还原了 ${r.filesChanged} 个文件)。`
        patchTab(id, (t) => ({
          ...t,
          items: [
            ...t.items.map((it) => {
              if (it.kind === 'checkpoint' && it.uuid === uuid) return { ...it, restoring: false, restored: r.ok }
              // 撤销成了、或者凭据作废了:按钮收走。别的没成:按钮还在,可以再点。
              return it.kind === 'notice' && it.undo === uuid ? { ...it, undoing: undefined, ...(r.ok || r.undoGone ? { undo: undefined } : {}) } : it
            }),
            {
              id: idCounter.current++,
              kind: 'notice',
              // 不用 error:那一档会让正在跑的这一轮被算成「没跑完」(notices.ts 的 turnFailed)。
              level: r.ok ? 'info' : 'warn',
              text: r.ok ? done : (r.error ?? `${undoing ? '撤销' : '回退'}失败,请稍后再试。`),
              ...(r.undo ? { undo: r.undo } : {})
            }
          ]
        }))
        const rt = liveRef.current.tabs.find((t) => t.id === id)
        // 等的那会儿标签关了:不发。发出去会在这个 id 下另开一段空会话,重开标签后接着说的话全进了那一段。
        if (r.ok && rt) {
          const site = rt.rightTabs.find((x) => x.kind === 'site')
          if (site) window.api.preview.reload(site.id)
          // Align the AI's context with the rolled-back disk state (the SDK rewinds
          // FILES only — without this the model may keep assuming its later edits
          // still exist; DESIGN §7.3 "代码回退了但 AI 还以为改过" mismatch).
          // ⚠️ 必须带 `{resume, projectId}`:在**历史标签**上(现在也能回退了)这是这个标签
          //    的第一次 `send` —— `runTurn` 会拿它建会话,少了 resume 就是另起一段(上下文
          //    全丢),少了 projectId 更糟(落到「当前项目」的目录里)。
          const wire = effortToWire(rt.effort)
          window.api.agent.send(
            id,
            undoing
              ? '(系统提示)我刚撤销了上一次文件回退,那次退掉的文件改动又回到磁盘上了。请以当前磁盘内容为准,需要时重新读取文件。收到请简短确认即可,不要做任何修改。'
              : '(系统提示)我刚把项目文件回退到了之前的一个进度点,你之后做的文件改动已不在磁盘上了。请以当前磁盘内容为准,需要时重新读取文件;不要假设你之前的修改仍然存在。收到请简短确认即可,不要做任何修改。',
            {
              resume: rt.sessionId ?? undefined,
              projectId: rt.projectId || pid || undefined,
              engine: rt.runtime,
              layer: rt.layer,
              model: rt.model || undefined,
              mode: rt.mode,
              fast: !!rt.fast,
              effort: wire.effort,
              ultracode: wire.ultracode
            }
          )
        }
      })
  }

  // Dry-run preview for the rewind confirmation (S6) —— 回退会改哪些文件,给确认弹层
  // 用,不落地。原来是内联在 App.tsx 的 onPreviewStable 里,挪进来只是换了个名字。
  function previewRewind(uuid: string): Promise<RewindPreview> {
    return window.api.agent.rewindPreview(liveRef.current.activeId, uuid, rewindCtxFor(liveRef.current.tabs, liveRef.current.activeId))
  }

  /** S6: fork the conversation at this checkpoint into a NEW branch tab (original untouched).
   *  Reuses the history「继续」path (resumeSessionInNewTab) to load + resume the forked
   *  session. The shared working dir is NOT changed here (pair with rewind for「分叉并回退」). */
  function forkFromHere(uuid: string): void {
    const id = liveRef.current.activeId
    const srcTitle = liveRef.current.tabs.find((t) => t.id === id)?.title ?? ''
    const forkTitle = srcTitle && srcTitle !== '新对话' ? `${srcTitle}(分支)` : '对话分支'
    void window.api.agent
      .fork(id, uuid, forkTitle, rewindCtxFor(liveRef.current.tabs, id))
      .catch((): ForkResult => ({ ok: false }))
      .then((r) => {
        if (r.ok && r.sessionId) {
          deps.resumeSessionInNewTab(r.sessionId, forkTitle, { inherit: id })
        } else {
          patchTab(id, (t) => ({
            ...t,
            items: [...t.items, { id: idCounter.current++, kind: 'notice', level: 'error', text: r.error ?? '分叉失败,请稍后再试。' }]
          }))
        }
      })
  }

  /** S6:「分叉对话并回退代码」— branch the conversation AND roll the shared project files
   *  back to this point. Forks carry no undo history, so the rewind runs on the ORIGINAL
   *  session (the cwd is shared, so the forked tab then sees the rolled-back files too). */
  function forkAndRewind(uuid: string): void {
    restoreCheckpoint(uuid) // rewinds shared cwd + posts notice + reloads preview + syncs AI
    forkFromHere(uuid)
  }

  /**
   * C1:把这条提问的原文填回输入框,并把它**之后**的时间线压暗。
   *
   * 压暗只是**预告**(告诉你"发出去之后这一段就不算数了"),这一步不动任何东西 ——
   * 磁盘没变、会话没分叉、历史一条没删。真正发生变化要等 `resendEdited`。
   */
  function startEdit(item: UserChatItem): void {
    if (!item.rewindUuid) return
    setEditing({ tabId: liveRef.current.activeId, uuid: item.rewindUuid, itemId: item.id })
    deps.setInput(item.text)
    // 光标置末:改写多半是"在原话后面补一句",不是从头重打。
    requestAnimationFrame(() => {
      const ta = deps.inputRef.current
      if (!ta) return
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
  }

  /**
   * C2:改写后的提问发出去 = **分叉对话 + 回退代码 + 在分叉出来的那个标签里重问**。
   *
   * 为什么不是"在原对话里接着问":SDK 的会话是 append-only 的,原来那一问和它引出的回答
   * 都删不掉。硬留在同一条会话里,模型看到的是「问 A → 答 A → 又问 A′」,它会把 A 的结论
   * 当成既成事实 —— 而人按 ✎ 的意思恰恰是"当我没问过 A"。所以只能分叉。
   *
   * ⚠️ 顺序和 `forkAndRewind` **不一样**:那边两件事一起发,这边**先分叉、成了才回退**。
   *    理由是这条路上人已经在确认页上看过文件清单了,而"文件回退了、对话却没分叉出来"
   *    是最糟的半成品状态(磁盘变了,人却还在原对话里,连改写的那句话都没了)。
   * ⚠️ 回退仍然跑在**原会话**上 —— 分叉出来的会话不带 undo 历史(同 forkAndRewind)。
   *
   * 返回 false = 没分叉成,调用方(输入区)该把文字留着别清空。
   */
  async function resendEdited(uuid: string, text: string, images: ImageInput[], atts: Attachment[]): Promise<boolean> {
    const id = liveRef.current.activeId
    const srcTitle = liveRef.current.tabs.find((t) => t.id === id)?.title ?? ''
    const forkTitle = srcTitle && srcTitle !== '新对话' ? `${srcTitle}(改写)` : '改写提问'
    // `before: true` —— 切到这条提问**之前**。SDK 的切点是含那一条的,不带这个分叉出来的会话里
    // 原话还在,再发改写后的那句就成了「A、A′」两条挨着(用户看得见,模型也两条都读)。
    const r = await window.api.agent
      .fork(id, uuid, forkTitle, rewindCtxFor(liveRef.current.tabs, id), { before: true })
      .catch(() => null)
    // `fresh`:改写的是第一条,前面没有可抄的 ⇒ 开空白标签直接问(sessionId 为 null)。
    const fresh = r?.ok === true && r.fresh === true
    if (!r?.ok || (!r.sessionId && !fresh)) {
      patchTab(id, (t) => ({
        ...t,
        items: [
          ...t.items,
          { id: idCounter.current++, kind: 'notice', level: 'error', text: r?.error ?? '没能分叉出新对话,这次改写没有发出去。' }
        ]
      }))
      return false
    }
    setEditing(null)
    restoreCheckpoint(uuid, id) // 等分叉那会儿人可能切走了,认开头那个标签。共享同一个工作目录,所以分叉出来的那条也看得到回退后的文件
    deps.resumeSessionInNewTab(fresh ? null : (r.sessionId ?? null), forkTitle, {
      inherit: id,
      after: (newId) => deps.sendTurn(text, images, atts, newId)
    })
    return true
  }

  return {
    editing,
    setEditing,
    restoreCheckpoint,
    previewRewind,
    forkFromHere,
    forkAndRewind,
    startEdit,
    resendEdited
  }
}
