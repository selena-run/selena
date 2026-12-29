// 手机能调的那些操作,落到主进程现成的函数上。
//
// 三条纪律,改这个文件之前先看:
//
// ① **每一处都是 `await import()`,一个顶层 import 都不能有。** `index.ts` 在模块加载时就
//    import phone-ipc(为了 maybeAutostartRemote),而 phone-ipc 顶层 import 本文件;
//    本文件若顶层引 tasks/butler,它们又绕得回来 —— 循环导入的症状是**整个 app 起不来、
//    一行错都不打**(实测:harness 等窗口直接超时)。顺带也对:没打开远程的人不该为此
//    把这几个模块拉进启动路径。
//
// ② **调的必须是桌面那条路调的同一个函数。** 不许在这里另写一份逻辑 —— 两条路一旦分叉,
//    就会出现"在电脑上点和在手机上点结果不一样",而没人说得清哪个对。本仓已为反例付过
//    学费(butler-ipc 文件头:「别再加第二条会话路径…至少发生过三次」)。
//
// ③ **入参一律 UNTRUSTED。** 网络那头给的东西不做任何"它应该是对的"的假设:id 走 `argId`、
//    文本走 `argText`,拿不出就不办。白名单本身在 shared/remote.ts,进表的三条门槛写在那儿。
//
// ④ **写给人看的拒绝一律 `throw new OpRefusal(...)`,不是 `new Error`。** 只有这一类会原样
//    发回手机,`new Error` 在手机上只剩一句「这个操作没能完成。」(phone-op-error.ts 文件头)。
//    反过来,**别把下游冒上来的异常包成 OpRefusal 往外扔** —— 那种原文可能带路径。

import { OpRefusal } from './phone-op-error' // 零依赖的叶子模块,不违反纪律①
import {
  argChatOptions,
  argId,
  argImageIds,
  argText,
  harnessBrief,
  MAX_TASK_NOTES,
  MAX_TASK_TAG_LEN,
  MAX_TASK_TAGS,
  type ButlerHistoryReply,
  type FileOpenReply,
  type MentionResolveReply,
  type PreviewGrantReply,
  type RemoteOp,
  type RunsBusyReply
} from '../shared/remote'
import { coerceAgentAnswer } from '../shared/agent'
import { mirrorEditHint, mirrorNoun } from '../shared/butler' // 纯共享层,不绕回主进程

/** 找不到 id 时的统一说法 —— 手机上那一行八成是过期的快照(别的设备刚把它删了/办了)。 */
const NO_ID = '这条已经不在了,下拉刷新看看。'

/** 回收站里的那条 —— 手机没有回收站页,恢复只能在电脑上做。 */
const IN_TRASH = '这条在回收站里,改不了。要用的话先在电脑上的待办页从回收站恢复它。'

/**
 * 引擎拒了一次改动之后怎么说。回收站 = 不存在,那道门在引擎里(tasks.ts「回收站」那段);
 * 手机上的那一行多半是删之前的旧快照,所以要和"不在了"分开说 —— 下拉刷新它也是消失,
 * 但人得知道是删进了回收站、还捡得回来。`otherwise` 是这条 op 原来的那句。
 */
async function gone(id: string, otherwise: string = NO_ID): Promise<Error> {
  return new OpRefusal((await import('./tasks')).trashedTask(id) ? IN_TRASH : otherwise)
}

/**
 * `updateTask` 回 `null` 有**两种**意思:这条不在了,或者它是外部同步来的镜像、这个字段改不动
 * (见 tasks.ts 的 `MIRRORED_FIELDS`)。分开说是必须的 —— 前者要你刷新一下,后者要你去源头改,
 * 两句话让人做的事完全不同。原来 `tasks.reschedule` 一律说"这是同步来的会议",于是别的设备刚把
 * 那条删掉时,手机上会读到一句和事实无关的解释。
 *
 * `what` 是那个字段的中文名(「时间」「标题」「标签」)。源头叫什么按那条自己的 `mirror.ownerName`
 * 说(见 shared/butler 的 `mirrorEditHint`),核心不替插件写来源名。
 */
async function refusal(id: string, what: string): Promise<Error> {
  const { getSnapshot, trashedTask } = await import('./tasks')
  if (trashedTask(id)) return new OpRefusal(IN_TRASH) // 回收站里的镜像也是这句,不是"去源头改"
  const task = getSnapshot().tasks.find((t) => t.id === id)
  return new OpRefusal(task ? `这是${mirrorNoun(task)},${what}${mirrorEditHint(task)}。` : NO_ID)
}

/**
 * 一个「ISO 或 null」的时间入参:拿得出就给值,`null` 是**清除**,认不出来回 undefined
 * (调用方据此拒掉,而不是当成清除 —— 把"格式不对"办成"删掉你的计划时间"是最坏的一种失效)。
 *
 * ⚠️ 判 `in` 而不是判真值:`null` 是合法输入,`'scheduled' in arg` 才分得清"要清除"和"没提这个字段"。
 */
function timeArg(arg: unknown, key: 'scheduled' | 'deadline'): { has: boolean; value?: string | null } {
  const o = (arg && typeof arg === 'object' ? arg : {}) as Record<string, unknown>
  if (!(key in o)) return { has: false }
  const raw = o[key]
  if (raw === null) return { has: true, value: null }
  if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) return { has: true, value: raw }
  return { has: true }
}

/**
 * 路径入参的长度上限。够任何真实路径用,而它存在的理由是**别让一个几 KB 的字符串走到
 * realpath 那一步** —— 那是系统调用,不该拿网络来的任意长度去喂。
 */
const MAX_PATH = 1000

/**
 * 想打开的文件不在这段会话里。
 *
 * ⚠️ 这句话对「路径不存在」和「路径存在但她没碰过」是**同一句** —— 刻意的:分开说等于
 * 给网络那头一个探测本机文件系统的口子(存不存在这件事本身就是信息)。
 */
const NOT_IN_SESSION = '这个文件不在这段会话里,手机上只能打开她提到过的那些。'

/**
 * 哪些远程动作要留痕。
 *
 * 判据是「**这一下在外面留下了什么**」:让 agent 干活、答了一张权限卡、以你的名义发了条
 * 回复(插件替你发出去的消息)—— 这三类事后要能查"是谁、什么时候"。看一眼待办、翻一下简报不记(那是噪音,
 * 而且每几秒就来一次)。
 *
 * ⚠️ **不记正文**:提示词、草稿内容、识别出来的话一个字都不进审计。留痕是为了回答
 * "有没有别人动过",不是为了留一份你说过什么的副本。
 */
const AUDITED: Partial<Record<RemoteOp, string>> = {
  'chat.send': '手机上发了一句给主对话',
  'chat.interrupt': '手机上中断了一轮',
  'chat.new': '手机上新开了一段对话',
  'chat.close': '手机上关掉了一段对话',
  // 改档位要留痕:「编辑模式」这一档决定她动手前问不问你 —— 事后回答"是谁把它调到放手做的"
  // 是这条审计存在的全部意义(和"改了什么"一样重要的是"从哪台设备改的")。
  'chat.set-options': '手机上改了一段对话的档位(模型/用心程度/编辑模式)',
  'prompt.answer': '手机上答了一张卡',
  // 只记"碰过这个通道"这个事实,不记密码本身——命令级的成功/失败结果由 agent.ts 另记一条
  // `askpass-success`/`askpass-cancelled`,这条审计回答的是"哪台设备"而不是"结果如何"。
  'askpass.answer': '手机上答了一次 sudo 密码输入',
  'butler.send': '手机上跟助理说了一句',
  'butler.send-reply': '手机上把一条回复草稿发出去了',
  // 机密出门了 —— 这一条比上面几条都更该留痕(见 shared/remote.ts 里 'stt.creds' 的注释)。
  'stt.creds': '手机取走了语音识别凭据',
  // 开/关推送要留痕:它建立(或撤掉)的是一条**绕过这条 WS 的通路** —— 之后这台电脑能在
  // 你没开着 app 的时候让你手机响。事后回答"是哪台设备开的、什么时候"正是审计该管的。
  // `push.key` 不记:取一把公钥是纯读,而且手机每次冷启动都会问一次(那是噪音)。
  'push.subscribe': '手机上开了推送通知',
  'push.unsubscribe': '手机上关了推送通知'
}

export async function runRemoteOp(op: RemoteOp, arg: unknown, deviceId = ''): Promise<unknown> {
  const note = AUDITED[op]
  if (note) {
    const { appendAudit } = await import('./audit')
    appendAudit({
      runId: '-',
      tool: op,
      danger: op === 'butler.send-reply' ? 'irreversible' : 'normal',
      decision: 'remote-action',
      // 设备 id 而不是名字:名字是手机自己报的,id 是服务端从令牌认出来的。
      title: `${note}(${deviceId || '未知设备'})`
    })
  }
  return dispatch(op, arg, deviceId)
}

async function dispatch(op: RemoteOp, arg: unknown, deviceId: string): Promise<unknown> {
  switch (op) {
    // ── 待办 ────────────────────────────────────────────────────────────────
    case 'tasks.list': {
      // 回收站里的不发过去(B4):手机那一屏没有回收站页,分组/搜索也不认 deletedAt,而软删除之后
      // state 还是 TODO —— 原样发过去,删掉的事就挂在手机的「今天」里,还占着 SnapshotStore 的条数上限。
      // 只筛 tasks:钟和工作流原样(手机按 taskId 找钟,找不到的那几段本来就不显示)。
      // 新拼一个对象,**不改**引擎手里那份快照。
      const s = (await import('./tasks')).getSnapshot()
      const { isTrashedTask } = await import('../shared/tasks')
      return { ...s, tasks: s.tasks.filter((t) => !isTrashedTask(t)) }
    }

    case 'tasks.add': {
      const title = argText(arg, 'title', 500).trim()
      if (!title) throw new OpRefusal('标题是空的。')
      // 手机上只给标题 —— 那是"路上想起一件事"的场景,再多字段就得掏出键盘。
      // 来源标成 manual:它确实是人手记的,不是同步来的。
      return (await import('./tasks')).addTask({ title })
    }

    case 'tasks.complete': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      // 走 completeTask 而不是 setState(DONE):**重复待办只由它推进下一次**
      // (tasks.ts 注释写明)。用错了那条循环从此断掉,而界面上一点异常都看不出来。
      const t = (await import('./tasks')).completeTask(id)
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.set-state': {
      const id = argId(arg)
      const state = argText(arg, 'state', 40)
      if (!id) throw new OpRefusal(NO_ID)
      const t = (await import('./tasks')).setTaskState(id, state)
      if (!t) throw await gone(id, '这个状态在当前工作流里不存在。')
      return t
    }

    case 'tasks.reschedule': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      // 计划 / 截止,各自只认 ISO 字符串或 null(清除)。**必须显式传 null** —— undefined 在跨进程
      // 序列化里未必留得住,真丢了就是"清除计划时间"静默失效(待办详情那边踩过同一条)。
      const patch: Record<string, string | null> = {}
      for (const key of ['scheduled', 'deadline'] as const) {
        const got = timeArg(arg, key)
        if (!got.has) continue
        if (got.value === undefined) throw new OpRefusal('时间格式不对。')
        patch[key] = got.value
      }
      // 一个都没给 = 这一下没有意义。**不当成"清空两个时间"**:那是拿一次协议事故去删数据。
      if (Object.keys(patch).length === 0) throw new OpRefusal('时间格式不对 —— 没说要改哪个时间。')
      // 只碰这两个字段 —— 刻意不暴露通用的 update(id, patch),那一条就等于把整个待办引擎的
      // 字段面开给网络。同步来的会议是镜像、改不动,引擎那道闸会如实拒,错误原样回给手机。
      const t = (await import('./tasks')).updateTask(id, patch)
      if (!t) throw await refusal(id, '时间')
      return t
    }

    case 'tasks.set-title': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const title = argText(arg, 'title', 500).trim()
      // 空标题当场拒。引擎那边会把空的当"这次不改标题"静默跳过(`o['title'].trim()` 判真),
      // 于是手机上"删干净再保存"看起来生效了、其实一个字没变 —— 说出来比静默好。
      if (!title) throw new OpRefusal('标题是空的。')
      const t = (await import('./tasks')).updateTask(id, { title })
      if (!t) throw await refusal(id, '标题')
      return t
    }

    case 'tasks.set-notes': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      // ⚠️ **非字符串一律拒,不走 argText。** argText 拿不到字段时回空串,而空串在引擎里就是
      //    "把备注清掉" —— 那等于让一次字段丢失(序列化、手机端 bug、协议改了名)静默毁掉这份
      //    数据里唯一不可再生的东西。空串**本身**是合法的(那是人真的删空了),所以判的是类型。
      const raw = (arg as Record<string, unknown> | null)?.['notes']
      if (typeof raw !== 'string') throw new OpRefusal('备注要是一段文本。')
      const t = (await import('./tasks')).updateTask(id, { notes: raw.slice(0, MAX_TASK_NOTES) })
      // 备注**不在** MIRRORED_FIELDS 里(它是人的地盘,同步一个字都不碰),所以会议的备注也写得进去 ——
      // 走到这儿只可能是这条不在了。
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.set-tags': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const raw = (arg as Record<string, unknown> | null)?.['tags']
      // 同 set-notes:认不出形状就拒,别把"字段丢了"办成"标签全清了"。
      if (!Array.isArray(raw)) throw new OpRefusal('标签要是一串词。')
      const tags = raw
        .filter((x): x is string => typeof x === 'string')
        .slice(0, MAX_TASK_TAGS)
        // 前导 `#` 是界面上的装饰,不是标签的一部分(桌面端 addTag 也这么剥)。
        .map((s) => s.trim().replace(/^#/, '').slice(0, MAX_TASK_TAG_LEN))
        .filter(Boolean)
      // 写哪个数组:**默认 `userTags`**(2026-09-18,和桌面端同源)—— `tags` 是源头的镜像,
      // 对会议写进去会被 MIRRORED_FIELDS 闸整条拒掉、也活不过下一跳同步。
      //
      // 但"删掉手动待办上一枚已有的标签"动的是 `tags`,所以留一个显式的 `field`:少了它,
      // 手机上点那个 ✕ 会变成"把 userTags 整片覆写成剩下的 tags" —— 那枚没删掉,人自己的
      // 标签反而没了。op 名字保持 `tasks.set-tags` 不动(在 shared/remote.ts 的白名单里)。
      const field = (arg as Record<string, unknown> | null)?.['field'] === 'tags' ? 'tags' : 'userTags'
      const t = (await import('./tasks')).updateTask(id, { [field]: tags })
      if (!t) throw await refusal(id, '标签')
      return t
    }

    case 'tasks.set-waiting': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const raw = (arg as Record<string, unknown> | null)?.['waiting']
      if (typeof raw !== 'boolean') throw new OpRefusal('这个旗子只有立和不立两种。')
      // 「等别人」是**人标的旗子**,刻意不在 MIRRORED_FIELDS 里 —— 所以同步来的会议也标得上
      // (见 shared/tasks.ts 的 `OrgTask.waiting`)。
      const t = (await import('./tasks')).updateTask(id, { waiting: raw })
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.set-priority': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const raw = (arg as Record<string, unknown> | null)?.['priority']
      const priority = (await import('../shared/tasks')).coercePriority(raw)
      // 认不出的字母当场拒 —— `updateTask` 内部也调同一个 `coercePriority`,但那边认不出来
      // 是"抹掉这枚 cookie"(给「设」用的默认行为对不上:这儿是"设成 D"的笔误,不该办成清除)。
      if (!priority) throw new OpRefusal('优先级只认 A/B/C。')
      const t = (await import('./tasks')).updateTask(id, { priority })
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.clear-priority': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const t = (await import('./tasks')).updateTask(id, { priority: undefined })
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.set-recurrence': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const o = (arg && typeof arg === 'object' ? arg : {}) as Record<string, unknown>
      const { RECURRENCE_UNITS } = await import('../shared/tasks')
      const unit = o['unit']
      if (typeof unit !== 'string' || !(RECURRENCE_UNITS as readonly string[]).includes(unit)) {
        throw new OpRefusal('重复单位只认 day/week/month/year。')
      }
      const every = Number(o['every'])
      if (!Number.isFinite(every) || every < 1) throw new OpRefusal('重复的「每」要是一个正整数。')
      const from = o['from'] === 'completion' ? 'completion' : o['from'] === 'scheduled' ? 'scheduled' : undefined
      if (!from) throw new OpRefusal('从哪天算只认 scheduled/completion。')
      const rule: Record<string, unknown> = { every: Math.floor(every), unit, from }
      if (o['catchUp'] === false) rule.catchUp = false
      if (Array.isArray(o['weekdays'])) {
        const wd = o['weekdays'].filter(
          (w): w is number => typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 6
        )
        if (wd.length) rule.weekdays = wd
      }
      const t = (await import('./tasks')).updateTask(id, { recurrence: rule })
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.clear-recurrence': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const t = (await import('./tasks')).updateTask(id, { recurrence: null })
      if (!t) throw await gone(id)
      return t
    }

    // 自动标签的「收下/否掉/撤销否掉」三条 —— 都要先取一眼当前任务(算补丁要用到
    // tags/userTags/autoTags/autoTagsRejected 这几个字段的当前值),再把 `shared/tasks.ts`
    // 现成的那三个纯函数算出来的补丁原样交给 `updateTask`(纪律②:逻辑只活在一处)。
    case 'tasks.accept-auto-tag': {
      const id = argId(arg)
      const tag = argText(arg, 'tag', MAX_TASK_TAG_LEN).trim()
      if (!id) throw new OpRefusal(NO_ID)
      if (!tag) throw new OpRefusal('没说收下哪个标签。')
      const task = (await import('./tasks')).getSnapshot().tasks.find((x) => x.id === id)
      if (!task) throw new OpRefusal(NO_ID)
      const patch = (await import('../shared/tasks')).acceptAutoTag(task, tag)
      const t = (await import('./tasks')).updateTask(id, patch)
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.reject-auto-tag': {
      const id = argId(arg)
      const tag = argText(arg, 'tag', MAX_TASK_TAG_LEN).trim()
      if (!id) throw new OpRefusal(NO_ID)
      if (!tag) throw new OpRefusal('没说否掉哪个标签。')
      const task = (await import('./tasks')).getSnapshot().tasks.find((x) => x.id === id)
      if (!task) throw new OpRefusal(NO_ID)
      const patch = (await import('../shared/tasks')).rejectAutoTag(task, tag)
      const t = (await import('./tasks')).updateTask(id, patch)
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.unreject-auto-tag': {
      const id = argId(arg)
      const tag = argText(arg, 'tag', MAX_TASK_TAG_LEN).trim()
      if (!id) throw new OpRefusal(NO_ID)
      if (!tag) throw new OpRefusal('没说撤销否掉哪个标签。')
      const task = (await import('./tasks')).getSnapshot().tasks.find((x) => x.id === id)
      if (!task) throw new OpRefusal(NO_ID)
      const patch = (await import('../shared/tasks')).unrejectAutoTag(task, tag)
      const t = (await import('./tasks')).updateTask(id, patch)
      if (!t) throw await gone(id)
      return t
    }

    case 'tasks.clock-in': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      const entry = (await import('./tasks')).clockIn(id)
      // 找不到仍回 null(原来的形状,手机那头认它);回收站里的要说出来,不然点了 ⏱ 没反应、也不知道为什么。
      if (!entry && (await import('./tasks')).trashedTask(id)) throw new OpRefusal(IN_TRASH)
      return entry
    }

    case 'tasks.clock-out':
      return (await import('./tasks')).clockOut(argId(arg) ?? '')

    // ── 对账卡 ──────────────────────────────────────────────────────────────
    // 三条都是桌面 activity-ipc.ts 调的那同三个函数(纪律②)。它们自己就把入参当 UNTRUSTED
    // 校验(日期格式 / 最近 30 天 / coerceDecision),这里只负责把形状从对象里取出来。
    case 'activity.pending':
      return (await import('./activity-reconcile')).pendingDays()

    case 'activity.reconcile':
      return (await import('./activity-reconcile')).buildCard(argText(arg, 'day', 10))

    case 'activity.apply': {
      const raw = (arg as Record<string, unknown> | null)?.['decisions']
      if (!Array.isArray(raw)) throw new OpRefusal('没有要提交的选择。')
      // 剥掉 `bind`:「以后这个项目都算这件」决定的是以后每一天的自动开钟,只在电脑上做
      // (理由见 shared/remote.ts 里 activity.* 那段)。不靠手机自觉 —— 网络那头的形状不可信。
      const decisions = raw.map((d) => {
        if (!d || typeof d !== 'object' || Array.isArray(d)) return d
        const { bind: _bind, ...rest } = d as Record<string, unknown>
        return rest
      })
      return (await import('./activity-reconcile')).applyDecisions(argText(arg, 'day', 10), decisions)
    }

    // ── 主对话 ──────────────────────────────────────────────────────────────
    case 'chat.list':
      return (await import('./phone-chat')).listChats()

    // 手机上能选哪个项目(顶栏那个下拉)。**只是给它看的一张单子** —— 选了不会改电脑
    // 那边的当前项目,只决定手机自己筛哪些对话、以及新对话开在哪。
    case 'chat.projects':
      return (await import('./phone-chat')).listProjectsForPhone()

    // 这台电脑上有哪些执行引擎(H6)。**调的是桌面那颗引擎选择器读的同一个 `listHarnesses()`**
    // (纪律②)—— 手机上看到的引擎名和电脑上那份必须逐字一样。出门前收窄成 HarnessBrief:
    // 记录里的 endpoint / backend 是执行节点地址和模型端点,手机屏幕上没有一处要画它们。
    case 'harness.list':
      return (await import('./harness/registry')).listHarnesses().map(harnessBrief)

    // 新开一段。`projectId` 由手机给(它顶栏上写着,不会有意外);未知 id 不认,
    // 给不出时落到日常工作台 —— 见 createRemoteTab。
    case 'chat.new':
      return (await import('./phone-tabs')).createRemoteTab(argText(arg, 'projectId', 80))

    case 'chat.history': {
      // 手机说要多少就取多少,夹在 [10, 300] —— 300 之后手机就是错的工具了。
      const want = Number((arg as { limit?: unknown } | null)?.limit)
      const limit = Number.isFinite(want) ? Math.min(300, Math.max(10, Math.floor(want))) : 30
      // 手机顶栏选了某个项目时**只翻那一个**。⚠️ 这条筛必须在这一层做,不能让手机拿全部
      // 再自己筛:分页是按条数给的,而某个项目可能占了最近的绝大多数 —— 前 30 条里可能
      // 只有 3 条是你选的那个项目的,于是屏幕上显示 3 条、点「再翻」也几乎不动。
      // 给不出 / 认不出的一律当「全部」(不报错:那只是没筛)。
      const projectId = argText(arg, 'projectId', 80)
      return (await import('./phone-chat')).listHistory(limit, projectId || undefined)
    }

    case 'chat.open-session': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说打开哪一段。')
      return (await import('./phone-chat')).openSession(id)
    }

    case 'chat.open': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说打开哪一段。')
      return (await import('./phone-chat')).openChatServed(id)
    }

    // 再往前翻一页。`cursor` 是上一页的起点(手机原样还回来的);**负数和小数一律当 0**,
    // 而 0 的语义正好是"前面没有了" —— 认不出的游标不该翻出一段乱的来。
    // `history` 说的是"这是历史会话那条路"(id 是 sessionId,日志在 CLI 的 JSONL 里)。
    case 'chat.earlier': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说翻哪一段。')
      const want = Number((arg as { cursor?: unknown } | null)?.cursor)
      const cursor = Number.isFinite(want) ? Math.max(0, Math.floor(want)) : 0
      const history = (arg as { history?: unknown } | null)?.history === true
      const isLogCursor = (arg as { isLogCursor?: unknown } | null)?.isLogCursor === true
      return (await import('./phone-chat')).earlierChat(id, cursor, history, isLogCursor)
    }

    case 'chat.send': {
      const id = argId(arg)
      const text = argText(arg).trim()
      const imageIds = argImageIds(arg)
      if (!id) throw new OpRefusal('没说发到哪一段。')
      // ⚠️ **只有图、没有字也算数**(桌面 composer 同样允许)。一张截图配一句"这是什么"
      //    很常见,但"就这张图,你看"也一样常见 —— 拦掉它等于逼人凑一个字。
      if (!text && imageIds.length === 0) throw new OpRefusal('说的话是空的。')
      return (await import('./phone-chat')).sendToChat(id, text, imageIds)
    }

    case 'chat.interrupt': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./phone-chat')).interruptChat(id)
    }

    // 关掉一段对话(手机上那颗 ×)。**未知 id 静默当成功** —— 手机上那份列表可能比电脑旧几秒,
    // 而"关一个已经不在的东西"和"关成功了"在人眼里是同一件事;报错只会让人以为关不掉、
    // 再点一次。真正的写在 closeChat 里(它自己会拦掉不认识的 id)。
    case 'chat.close': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./phone-chat')).closeChat(id)
    }

    // 这段对话能选哪些模型 —— **和桌面那颗下拉读的是同一个函数体**(纪律②)。
    // `null` 是"现在问不出来",不是"没有模型":手机端见 null 退回 FALLBACK_MODELS。
    // 没带 id = 老手机包:照旧随便挑一个活会话答。
    case 'chat.models': {
      const id = argId(arg)
      return id ? (await import('./phone-chat')).modelsForChat(id) : (await import('./agent-ipc')).selectableModels()
    }

    // 「对话」槽位配置里实际配的模型 id ——和上面那条答的不是同一个问题(见 shared/remote.ts
    // 那条 op 的头注)。`''` = 没配,手机端见到空串不覆盖 `resolveDefaultRow` 的答案。
    case 'chat.default-model':
      return { id: (await import('./agent-ipc')).configuredDefaultModel() }

    // 改一段对话的档位。**入参只认那四个字段(模型 / 投入 / 编辑模式 / 全放行)、认不出的丢掉**
    // (见 argChatOptions);一个都没给就拒 —— 那是一次没有意义的写,静默办成"什么都没改"只会
    // 让人再点一遍。全放行在 setChatOptions 里摘出来单独办(不落盘)。
    // 为什么这条 op 破了门槛②、以及它被什么夹着,写在 shared/remote.ts 那一条上。
    case 'chat.set-options': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说改哪一段。')
      const patch = argChatOptions(arg)
      if (!patch) throw new OpRefusal('没说要改成什么。')
      return (await import('./phone-chat')).setChatOptions(id, patch)
    }

    // 此刻谁在跑 —— 手机中途入场时的初值(理由见 shared/remote.ts 上这一条的注释)。
    // 给 runId 而不是一个布尔:同时可能有好几段在跑,手机要自己维护 Set 才能在
    // "其中一段结束了、别的还在跑"时不把状态关掉。
    case 'runs.busy': {
      // 形状由 shared 的 `RunsBusyReply` 说了算 —— 改了键名这里就编不过(而不是让手机
      // 静默读到 undefined、把"她在忙"永远画成闲着)。
      // 两条电平**分开给**,别在这儿并 —— 理由写在 `RunsBusyReply.bg` 上(并了之后
      // 一条 `busy:false` 边沿会把还在跑子代理的那一段一起删掉)。
      const reply: RunsBusyReply = {
        runs: (await import('./run-busy')).busyRunIds(),
        bg: (await import('./bg-work')).bgWorkRunIds()
      }
      return reply
    }

    // 账号套餐用量(手机顶栏那颗 pill)。**和桌面那颗读的是同一个函数体** —— `accountUsage`
    // 转身就是 `agent:usage` 的 handler(纪律②)。窗口没起来过时它给 null,不抛错:
    // 手机可以在电脑上一个窗口都没开的时候连上来,那时"暂时没有这个数"是实话。
    case 'account.usage':
      return (await import('./agent-ipc')).accountUsage()

    // ── 会话里的文件 ─────────────────────────────────────────────────────────
    // 授权集合是「事件流里出现过的那些绝对路径」,不是项目根 —— 三条门槛怎么过的写在
    // shared/remote.ts 那两条 op 上,实现在 session-files.ts。
    case 'files.open': {
      const path = argText(arg, 'path', MAX_PATH)
      if (!path) throw new OpRefusal('没说打开哪个文件。')
      if (!(await import('./session-files')).isSessionFile(path)) throw new OpRefusal(NOT_IN_SESSION)
      // 走桌面编辑器那条路的同一个闸门和同一个上限(纪律②)。
      //
      // ⚠️ 这里**必须过引擎分流**(§8.2 / H7)。原来直调 `readAbsoluteFile` 读这台 mac 的盘,
      //    而远程项目的文件在 VM 里 —— realpath 一抛就变成下面那句"多半是被删掉或改名了",
      //    于是手机上每一个文件行都点不开、给的还是一句假话。2026-08-25 报出:手机端访问,
      //    看不到 VM 里的源代码。
      const { file, engine, outside } = await (await import('./fs-ipc')).readAbsoluteFileAnywhere(path)
      // 三种失败三句话 —— 合成一句的话,有两种情形下屏幕上写的是假话(理由见
      // `readAbsoluteFileAnywhere` 的注释)。
      if (outside) throw new OpRefusal(`这个文件在 ${engine} 的项目目录之外,执行节点不会读它。`)
      if (!file) {
        throw new OpRefusal(
          engine
            ? `${engine} 上的这个文件读不出来 —— 文件多半还在,是这台节点现在够不着(去设置里看那台节点连着没)。`
            : '这个文件读不出来了 —— 多半是刚才被删掉或改名了。'
        )
      }
      const reply: FileOpenReply = {
        path,
        content: file.content,
        truncated: file.truncated,
        binary: file.binary,
        bytes: file.bytes,
        kind: (await import('../shared/file-kind')).fileKind(path)
      }
      return reply
    }

    case 'preview.grant': {
      const path = argText(arg, 'path', MAX_PATH)
      if (!path) throw new OpRefusal('没说预览哪个文件。')
      if (!(await import('./session-files')).isSessionFile(path)) throw new OpRefusal(NOT_IN_SESSION)
      const { previewRootFor } = await import('./html-preview')
      const { fileKind, needsPreviewTicket } = await import('../shared/file-kind')
      const kind = fileKind(path)
      // 放行的那几种见 `needsPreviewTicket`(html/svg/图片/pdf)。剩下的一律不发票:
      // 文本和 markdown 走 `files.open` 就够,而给它们发票等于白白多开一条**凭 URL 就能读**
      // 的路 —— 那条路上没有身份可验,能省一条是一条。
      if (!needsPreviewTicket(kind)) throw new OpRefusal('这个格式不用预览 —— 直接看正文就行。')
      // ── 远程引擎上的文件(§8.2 / H7)────────────────────────────────────────────
      // 下面本机那条路第一步就是 `realpathSync(path)`,而远程项目的路径在这台 mac 上不存在
      // ⇒ 必抛 ⇒ 手机上每一张图、每一份稿子都是"多半是刚才被删掉或改名了"。所以这条闸要
      // 在 realpath **之前**分开。
      const remote = (await import('./projects')).remoteTargetForPath(path)
      if (remote) {
        // 这里 2026-08-27 之前还立着一句「远程只通图片和 svg」—— 那是因为核销那一侧走的是
        // `fs.image`,白名单就 9 种后缀。现在核销走节点的 `GET /file`(回任意字节,§3.5(B)),
        // 那道限制没了,**放行名单于是和本机完全同一张**(`needsPreviewTicket`)。
        //
        // ⚠️ 一律**不 realpath**:软链要在文件真所在的那台机器上解析(fs-ipc.ts 顶注那条)。
        //    节点侧 `rootWithin` 会对这个根 realpath 一次并再判一遍沙箱根,该做的都在那边做。
        // ⚠️ 用 `posix` 而不是平台默认的 `path`:这条路径的语义属于**那台 Linux 节点**。今天
        //    mac 上两者一样,但理由不能记错(同 `fs-ipc.relForRemote` 写死 `/` 的那条)。
        const { posix } = await import('path')
        // 根按格式给,尺度和下面本机那一支一字不差:html 要**整个项目根**(它那些
        // `<link href="/assets/x.css">` 是浏览器自己顺着 pathname 发出来的下一个请求,不在根
        // 里就 404);其余格式一个兄弟资源都不读,只给它自己那一层目录。
        //   远程这边 html 的根直接用项目根(`remote.root`)而不是像本机那样 previewRootFor 去
        //   挑最长匹配 —— `remoteTargetForPath` 挑的就已经是最长的那个项目了。
        const html = kind === 'html'
        const root = html ? remote.root : posix.dirname(path)
        const rel = html ? posix.relative(remote.root, path) : posix.basename(path)
        const { grantPreviewTicket } = await import('./preview-tickets')
        const t = grantPreviewTicket(root, rel, deviceId, undefined, remote.harnessId)
        const reply: PreviewGrantReply = { url: t.url, expiresAt: new Date(t.expiresAt).toISOString() }
        return reply
      }
      const { realpathSync } = await import('fs')
      const { dirname, relative } = await import('path')
      // 票的根和相对路径都必须落在**真实路径**空间里:核销时是拿 realpath 之后的结果做前缀
      // 比对的(见 phone-server 的 /preview/ 路由),两边不在同一个空间就永远对不上,
      // 而表现只是一片空白。
      let real: string
      try {
        real = realpathSync(path)
      } catch {
        throw new OpRefusal('这个文件读不出来了 —— 多半是刚才被删掉或改名了。')
      }
      // 票的根 = 这张票能读到的**全部范围**,所以按"这个格式到底需要读到什么"来给:
      //  · html 要整个项目根 —— 它那些 `<link href="/assets/x.css">` 是**浏览器自己**顺着
      //    pathname 发出来的下一个请求,不在根里就 404(表现是"主文档出来了、样式全没了");
      //  · 图片 / svg / pdf 一个字节的兄弟资源都不读(`<img>` 里的 svg 按规范就不许外链),
      //    给它整个仓库的读权限是白送的面 —— 只给它自己那一层目录。
      let root: string
      if (kind === 'html') {
        const { listProjects } = await import('./projects')
        const roots: string[] = []
        for (const p of listProjects().projects) {
          try {
            roots.push(realpathSync(p.dir))
          } catch {
            // 项目目录不在了(外接盘拔了 / 被移走)—— 跳过它,别让整次预览失败。
          }
        }
        root = previewRootFor(real, roots)
      } else {
        root = dirname(real)
      }
      const { grantPreviewTicket } = await import('./preview-tickets')
      const { url, expiresAt } = grantPreviewTicket(root, relative(root, real), deviceId)
      const reply: PreviewGrantReply = { url, expiresAt: new Date(expiresAt).toISOString() }
      return reply
    }

    // 正文里一个**这段会话没碰过**的文件名 → 按它所在对话的项目根现查一次,查到就补登记进
    // session-files(取舍写在 shared/remote.ts 的 'mention.resolve' 条目、session-files.ts
    // 文件头 2026-09 那段,这里不重复)。查到之后手机走的还是上面 `files.open`/`preview.grant`
    // 那两条现成的路 —— 这条 op 只多做「补登记」这一步,不返回文件内容本身。
    case 'mention.resolve': {
      const id = argId(arg)
      const mention = argText(arg, 'mention', MAX_PATH)
      if (!id) throw new OpRefusal(NO_ID)
      if (!mention) throw new OpRefusal('没说要找哪个文件。')
      const parsed = (await import('../shared/file-mention')).parseFileMention(mention)
      if (!parsed) throw new OpRefusal('这不像一个文件路径。')
      // 不落到 dirForRequest 的「没给 id 就用当前项目」那条后备路 —— 这条 op 认的项目必须是
      // 这段对话自己的那个,认不出就该说「查不了」,而不是悄悄查到另一个项目头上去。
      const projectId = (await import('./phone-chat')).projectIdForTab(id)
      if (!projectId) throw new OpRefusal('这段对话已经不在了。')
      const dir = (await import('./projects')).dirForRequest(projectId)
      if (!dir) throw new OpRefusal('这个项目现在打不开。')
      const harnessId = (await import('./projects')).harnessForRequest(projectId)
      if ((await import('./harness-store')).isRemoteHarness(harnessId)) {
        const got = await (await import('./harness/remote-fs')).remoteFs(harnessId, {
          op: 'fs.read',
          root: dir,
          path: parsed.path
        })
        if (!got) throw new OpRefusal('这个项目里找不到这个文件。')
        const { posix } = await import('path')
        const abs = posix.join(dir, parsed.path)
        ;(await import('./session-files')).noteSessionFile(abs)
        const reply: MentionResolveReply = { path: abs }
        return reply
      }
      const { realpathSync } = await import('fs')
      let root: string
      try {
        root = realpathSync(dir)
      } catch {
        throw new OpRefusal('这个项目现在打不开。')
      }
      const abs = (await import('./fs-ipc')).safeResolve(parsed.path, true, root)
      if (!abs) throw new OpRefusal('这个项目里找不到这个文件。')
      ;(await import('./session-files')).noteSessionFile(abs)
      const reply: MentionResolveReply = { path: abs }
      return reply
    }

    // 答一张权限卡 / 她问的那一句。
    //
    // **身份是服务端认出来的**(deviceId 来自令牌),客户端给不出。回答本身还要过
    // `clampRemoteDecision`:认不出的 behavior 一律当拒绝。四档(含「永久允许」)照收 ——
    // 2026-08-03 用户拍板放开,顾虑记在那个函数的注释里。
    case 'prompt.answer': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说答的是哪一张。')
      const o = arg as Record<string, unknown>
      const kind = o['kind'] === 'ask' ? 'ask' : 'perm'
      // ⚠️ ask 的答案**必须夹一遍形状**再往下走:它最终会成为 `updatedInput.answers` 交给
      //    SDK,原来是整个对象原样透传 —— 嵌套对象、超长文本、几百个键都进得去。认不出来
      //    的一律当「跳过」(fail-closed),和 `REMOTE_OPS` 那条"入参窄到只够办这一件事"一致。
      const value =
        kind === 'perm' ? { behavior: argText(arg, 'behavior', 20) } : coerceAgentAnswer(o['answer'])
      const { resolvePending } = await import('./pending')
      const outcome = resolvePending(id, kind, { kind: 'remote', deviceId }, value)
      // 'stale' = 别的屏幕先答了 —— 那不是错误,是"谁先答谁算"的正常结果。
      if (outcome !== 'ok' && outcome !== 'stale') throw new OpRefusal('这张卡已经不在等回答了。')
      return { ok: true, outcome }
    }

    // 对账:此刻还在等人答的卡号。手机连上来调一次,把自己队列里已经不在表上的撤掉。
    // 理由(为什么光靠 `agent:prompt-resolved` 不够)写在 `pending.ts` 的 `livePromptIds` 上。
    case 'prompt.live':
      return { ids: (await import('./pending')).livePromptIds() }

    // 答一张 sudo 密码卡。**不走 `prompt.answer`**——密码没有"更严/更松"这个决策维度,
    // 单独给它一条窄入参(见 shared/remote.ts 里 `askpass.answer` 上那条注释)。
    // `password` 和本地 IPC 共用同一份 fail-closed 清洗(`normalizePassword`)。
    case 'askpass.answer': {
      const id = argId(arg)
      if (!id) throw new OpRefusal('没说答的是哪一张。')
      const raw = (arg as Record<string, unknown>)['password']
      const { normalizePassword, resolvePending } = await import('./pending')
      const value = normalizePassword(raw)
      // `remember` 只对密钥卡(kind:'secret')有意义,同桌面那条 IPC 的第三参。
      const remember = (arg as Record<string, unknown>)['remember'] === true && value !== null
      const { noteRememberRequested, takeRememberFlag } = await import('./secret-vault-store')
      if (remember) noteRememberRequested(id)
      const outcome = resolvePending(id, 'askpass', { kind: 'remote', deviceId }, value)
      if (remember && outcome !== 'ok') takeRememberFlag(id)
      if (outcome !== 'ok' && outcome !== 'stale') throw new OpRefusal('这张卡已经不在等回答了。')
      return { ok: true, outcome }
    }

    // ── 秘书 ────────────────────────────────────────────────────────────────
    case 'butler.snapshot':
      return (await import('./butler')).getSnapshot()

    // 跟秘书说话。**和桌面 composer 走同一个函数**(见 ②)—— 全 app 只有一段秘书对话,
    // 所以手机说的话桌面也看得见。图片不给远程传:那要走 base64、要过 20MB 的边车存储,
    // 而手机上真需要它时再单独设计,现在给一条半通的路只会让人以为它能用。
    case 'butler.send': {
      const text = argText(arg).trim()
      const imageIds = argImageIds(arg)
      if (!text && imageIds.length === 0) throw new OpRefusal('说的话是空的。')
      // 图和主对话那条走同一个函数(`imagesFromIds`)—— 边车里那几张的读法只该有一处。
      ;(await import('./butler-ipc')).sendToButler(text, await (await import('./phone-chat')).imagesFromIds(imageIds))
      return { ok: true }
    }

    case 'butler.interrupt':
      return (await import('./butler-ipc')).interruptButler()

    case 'butler.briefing':
      return (await import('./butler-briefing')).getBriefing()

    // 秘书对话的历史 —— 手机进这一屏时用它**打底**(在这之前那一屏只有广播来的行,
    // 所以 PWA 每次启动都是一片空白)。形状由 `ButlerHistoryReply` 说了算。
    //
    // `seq` 是接缝:手机丢掉 `seq <=` 它的实时事件(`pushEvent` 不幂等)。**必须在这里、
    // 和 `butlerHistory()` 同一个同步块里取** —— 中间只要 await 一次,期间新广播的事件就会
    // 既进了历史、又带着更大的序号发给手机,那条被画两遍。
    case 'butler.history': {
      const { BUTLER_RUN_ID } = await import('../shared/butler')
      const { isRunBusy } = await import('./run-busy')
      const { lines, seq } = (await import('./butler-log')).butlerHistory()
      const reply: ButlerHistoryReply = { lines, seq, busy: isRunBusy(BUTLER_RUN_ID) }
      return reply
    }

    case 'butler.attention':
      return (await import('./butler-attention')).listAttention()

    case 'butler.dismiss-attention':
      return (await import('./butler-attention')).dismissAttention(argId(arg) ?? '')

    case 'butler.dismiss-all-attention':
      return (await import('./butler-attention')).dismissAllAttention()

    // 两个 id 都来自网络那头:只认非空字符串、截长度,其余一律当没给。条目和按钮由
    // runAttentionAction 从当前列表里现找,找不到就如实回 {ok:false},不抛。
    case 'butler.attention-action': {
      const a = (arg ?? {}) as { id?: unknown; action?: unknown }
      const id = typeof a.id === 'string' ? a.id.slice(0, 400) : ''
      const action = typeof a.action === 'string' ? a.action.slice(0, 80) : ''
      if (!id || !action) throw new OpRefusal(NO_ID)
      return (await import('./butler-attention')).runAttentionAction(id, action)
    }

    case 'butler.accept-proposal': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./butler')).acceptProposal(id)
    }

    case 'butler.dismiss-proposal': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./butler')).dismissProposal(id)
    }

    // 「手机上这条推送我点了」。**和桌面那三条路是同一个函数**(notify-ack.ts 的 `ackEvent`)——
    // 各抄一遍必漏一件,而漏掉的那件是静默的(比如"点了手机,✦ 那个红点还亮着")。
    //
    // `echoToRenderer: true`:电脑那边的渲染层压根不知道发生过这件事,不回写它 🔔 里那条不会变灰。
    case 'notify.ack': {
      const key = argId(arg) // eventKey 走 `id` 这个字段名 —— 和全表其它 op 一个形状
      if (!key) throw new OpRefusal(NO_ID)
      ;(await import('./notify-ack')).ackEvent(key, { echoToRenderer: true })
      return { ok: true }
    }

    // 真把回复发出去(由登记了发送者的插件发,见 reply-draft-senders)。**和桌面那颗按钮是同一个函数** —— 见 ②。
    case 'butler.send-reply': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./butler-ipc')).sendReplyDraft(id, argText(arg))
    }

    case 'butler.discard-reply': {
      const id = argId(arg)
      if (!id) throw new OpRefusal(NO_ID)
      return (await import('./butler')).removeReplyDraft(id, 'discarded')
    }

    // ── 语音:把火山凭据交给手机,让它自己直连识别 ────────────────────────────
    // 为什么破了"只读非机密"的例,见 shared/remote.ts 里这条 op 的注释。
    // 关掉开关就回 null —— 手机端见 null 会安静退回「录音传电脑」那条老路,不报错。
    // ── 推送 ────────────────────────────────────────────────────────────────
    // 三条的准入理由都在 shared/remote.ts 的 `'push.key'` 那段注释里。

    case 'push.key': {
      const { getVapidKeys } = await import('./phone-store')
      const { mintVapidKeys } = await import('./web-push')
      const keys = getVapidKeys(mintVapidKeys)
      // ⚠️ 只回**公钥**。私钥这辈子都不该离开这台电脑 —— 它就是"能给这台手机推通知"的凭据。
      //    拿不到密钥(safeStorage 不可用 / 解不开)时回 null,手机据此说"这台电脑上开不了推送",
      //    **别说成"你还没允许"**(那是 iOS 权限那一侧的事,两句话让人做的事完全不同)。
      return keys ? { publicKey: keys.publicKey } : null
    }

    case 'push.subscribe': {
      const { coercePushSubscription } = await import('../shared/remote')
      const sub = coercePushSubscription(arg)
      // 认不出就拒 —— 一条形状对但内容是垃圾的订阅会让这台手机**静默**收不到任何通知
      // (理由写在 coercePushSubscription 上)。
      if (!sub) throw new OpRefusal('这份推送订阅认不出来,重新开一次通知试试。')
      const { setPushSubscription } = await import('./phone-store')
      // ⚠️ 挂在 `deviceId` 上 —— 那是**服务端从令牌认出来的**,不是手机报上来的
      //    (同 prompt.answer 那条)。手机构造不出别人的 deviceId,也就没法把订阅挂到别的设备上。
      if (!setPushSubscription(deviceId, sub)) throw new OpRefusal('存不下推送订阅 —— 这台电脑上的加密存储不可用。')
      return { ok: true }
    }

    case 'push.unsubscribe': {
      const { removePushSubscription } = await import('./phone-store')
      // 无入参:删的就是**你自己**那条。不存在也当成功 —— "关掉通知"这件事重复做一次不该报错。
      removePushSubscription(deviceId)
      return { ok: true }
    }

    case 'stt.creds': {
      const { getSttConfig, getSttCredentials } = await import('./stt-secrets')
      const cfg = getSttConfig()
      if (!cfg.mobileDirect) return null
      const creds = getSttCredentials()
      if (!creds) return null
      // 热词和 resourceId 是非机密的,但必须一起给 —— 否则手机识别出来的东西和电脑上
      // 不一样(热词正是"中继/hbbs"这种专有名词能不能对的关键)。
      return { ...creds, resourceId: cfg.resourceId, hotwords: cfg.hotwords }
    }

    // 手机在不在前台(工时统计用,见 shared/remote.ts 里 `presence.report` 那段)。
    // `fg` 只认真布尔:形状不对一律当"不在前台" —— 把一句坏掉的上报办成"在前台"会凭空多出工时,
    // 反过来最多少记一分钟(下一次心跳就补回来)。项目在这儿查好再存,理由见 phone-presence.ts 文件头。
    case 'presence.report': {
      const fg = (arg as { fg?: unknown } | null)?.fg === true
      const chatId = argText(arg, 'chatId', 200)
      const projectId = fg && chatId ? (await import('./phone-chat')).projectIdForTab(chatId) : undefined
      ;(await import('./phone-presence')).notePhonePresence(deviceId, fg, projectId)
      return { ok: true }
    }
  }
  // 白名单在 coerceClientMsg 里已经拦过一道,走到这儿说明加了 op 却忘了实现。
  throw new OpRefusal('这个操作还没接上。')
}
