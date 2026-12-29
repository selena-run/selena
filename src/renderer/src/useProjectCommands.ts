// 这个项目**有哪些可运行的命令** —— Makefile / package.json scripts / justfile / *.sh 扫出来的
// 那一份,合上用户自己加的和改过的(shared/run-commands.ts 的 mergeCommands)。
//
// ⚠️ **2026-09-18 从 project-toolbar.tsx 里提出来的**,而理由不是"组件太大":工具条是
// `{toolbarOpen && <ProjectToolbar/>}` 条件渲染的,这份表原先住在它体内 ⇒ **工具条收起来的
// 时候这份表根本不存在**。leader 的 `p T` / `p c` / `p u`(跑测试 / 构建 / 运行)要在
// 任何时候都能按,所以表得住在 App 层。
//
// 提上来顺带解决了另一半:工具条和那三条快捷键从此读的是**同一份**表 —— 各拉各的话,
// 「按钮上写着 4 条、快捷键筛出 3 条」这种差别不会有任何报错。

import { useCallback, useEffect, useRef, useState } from 'react'
import type { MergedCommand } from '../../shared/run-commands'
import type { RunHostChoice } from '../../shared/api/run'

export interface ProjectCommands {
  /** 这个项目的全部命令(已经合过用户配置)。项目还没拉到 / 是日常工作台 ⇒ 空数组。 */
  list: MergedCommand[]
  /** 「读不到那台节点」那句话。空 = 这份表是完整的。 */
  listError: string
  /** 远程项目才有(本机项目没有这个选择)⇒ null 时那枚「在哪儿跑」开关不渲染。 */
  host: RunHostChoice | null
  /** 重扫。`force` = 绕开 main 那层 mtime 指纹缓存。 */
  reload: (force?: boolean) => Promise<void>
  /** 就地改这份表里的一格(排序 / 改名 / 钉住之后 RunPopover 回写用)。 */
  patchLoaded: (patch: { list?: MergedCommand[]; error?: string; host?: RunHostChoice | null }) => void
  /**
   * **这个项目的表已经回来了吗**。
   *
   * ⚠️ 和 `list.length === 0` **必须分开**:两者在屏幕上都是一条空工具条,而本机项目上
   *   "还没回来"只有几毫秒、远程项目在节点连不上时要等满 15s —— 那十几秒里说"这个项目
   *   没有命令"是撒谎。`p T` 那三条快捷键同理:没回来时该说"正在读",不是"没有测试命令"。
   */
  ready: boolean
}

interface Loaded {
  pid: string
  list: MergedCommand[]
  error: string
  host: RunHostChoice | null
}

/** 空表的稳定引用 —— 每次渲染新建一个 `[]` 会让下游那些 `filter` 的结果每帧换身份。 */
const NO_COMMANDS: MergedCommand[] = []

export function useProjectCommands(projectId: string, isGeneral: boolean): ProjectCommands {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  // 「这份表是当前项目的」才拿出来用;不是就当作**还没拿到**(而不是当作"这个项目没有命令")。
  const shown = loaded && loaded.pid === projectId ? loaded : null

  /**
   * 发出去的第几趟。**只有最后一趟的回包算数**。
   *
   * ★ 这不是洁癖,是一个真实事故:切走一个**节点连不上**的远程项目(`fs.list` 那一档超时
   *   15s,见 `harness/remote-fs.ts` 的 FAST_MS),十几秒后它的回包才落地 —— 那时人早就
   *   站在一个本机项目上了,于是本机项目的工具条上凭空长出一枚「VM 里跑」开关 + 一句
   *   「读不到那台执行节点」(2026-08-26 现场)。同一个洞在回包**成功**时更糟:画上去的是
   *   另一个项目的按钮,点下去就跑了。
   */
  const seq = useRef(0)

  const reload = useCallback(
    async (force = false): Promise<void> => {
      const mine = (seq.current += 1)
      if (!projectId || isGeneral) {
        setLoaded(null)
        return
      }
      const next = await (force ? window.api.run.refresh(projectId) : window.api.run.list(projectId))
      if (seq.current !== mine) return // 期间切了项目 / 又发了一趟 —— 这份表已经过期
      // 「读不到那台节点」和「这个项目确实没有命令」必须分开说 —— 两者在屏幕上都是一条
      // 空工具条,而前者该去重连节点(§8.2 / H7)。
      // 本机项目 main 不给 `host` 字段(它没有这个选择)⇒ 开关不渲染。
      setLoaded({ pid: projectId, list: next.list, error: next.error ?? '', host: next.host ?? null })
    },
    [projectId, isGeneral]
  )

  /** 就地改这份表里的一格 —— 同样只认「还是这个项目」的那一份。 */
  const patchLoaded = useCallback(
    (patch: Partial<Omit<Loaded, 'pid'>>): void => {
      setLoaded((cur) => (cur && cur.pid === projectId ? { ...cur, ...patch } : cur))
    },
    [projectId]
  )

  // 切项目 / 首次挂载拉一次。
  useEffect(() => {
    void reload()
  }, [reload])

  // 之后跟着文件变化重扫 —— 复用**已有的**递归 watcher(fs-ipc 那一路),不另开一个。
  // 它很吵(编辑器每保存一次都来一发),所以去抖 1.5s;真正的省在 main 那边的 mtime 指纹,
  // 文件没动的话一个字节都不读。
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  useEffect(() => {
    if (!projectId || isGeneral) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = window.api.fs.onChanged((changedId) => {
      if (changedId && changedId !== projectId) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void reloadRef.current(), 1500)
    })
    return () => {
      if (timer) clearTimeout(timer)
      off()
    }
  }, [projectId, isGeneral])

  return {
    ready: !!shown,
    list: shown?.list ?? NO_COMMANDS,
    listError: shown?.error ?? '',
    host: shown?.host ?? null,
    reload,
    patchLoaded
  }
}

/**
 * 「这一档里此刻**真能跑**的那几条」—— `p T` / `p c` / `p u` 和工具条共用的那道筛。
 *
 * 两道过滤都不是可选的:
 *  · `hidden` —— 用户在 ⋯ 菜单里亲手藏起来的,快捷键把它翻出来就是不认账;
 *  · `missing` —— 这条命令的 `exec` 是空串(扫到过、现在文件里没了),main 侧 `startCommand`
 *    会直接回 `unknown-command`。摆进选择器就是摆一条按下去必然失败的候选。
 */
export function commandsOfKind(list: readonly MergedCommand[], kind: string): MergedCommand[] {
  return list.filter((c) => c.kind === kind && !c.hidden && !c.missing)
}
