// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→连接→扩展 里「自定义子代理 / 用户命令
// 与钩子 / GitHub 技能同步」这一组面板。注意:这里的 `UserSkillsPanel` 归在 `cat === 'mcp'` 下,
// 名字虽然像,但跟 `./memory-settings` 里 `cat === 'memory'` 下的 `LearnedSkillsPanel` 是两码事,
// 别看错文件。
import { useCallback, useEffect, useState } from 'react'
import { fieldId } from './settings-shared'
import { EngineDiffHint, EngineScopeHint } from './engine-scope-hint'
import { fmtBytes } from '../../shared/fs'
import type { GithubSkillCandidate, LearnedSkill, ToolPolicy, UserAgentView, UserCommandView, UserHookView } from '../../shared/api'
import type { AgentShellProbe, AgentShellState } from '../../shared/agent-shell'

/**
 * 自定义子代理(userData/agents.json,P3 第 5 项)——对应 `Options.agents`。布局照抄
 * `UserSkillsPanel`:名字行 + 一句说明,展开看 prompt 正文,动作贴在名字行右边。
 */
export function UserAgentsPanel() {
  const [items, setItems] = useState<UserAgentView[]>([])
  const [openName, setOpenName] = useState('')
  const [editingName, setEditingName] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ name: '', description: '', prompt: '', model: '', tools: '', disallowedTools: '' })
  const [err, setErr] = useState('')
  /** 「从 Claude Code 同步」——同 McpSettings 那颗按钮的写法(§10 第 11 条的先例)。 */
  const [syncing, setSyncing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')

  const reload = useCallback((): void => {
    void window.api.agents.list().then(setItems).catch(() => {})
  }, [])
  useEffect(reload, [reload])

  const syncFromClaudeCode = async (): Promise<void> => {
    setSyncing(true)
    setSyncMsg('')
    try {
      const r = await window.api.agents.syncClaudeCode()
      reload()
      const parts: string[] = []
      if (r.added.length > 0) parts.push(`新加了 ${r.added.length} 个:${r.added.join('、')}`)
      if (r.alreadyPresent.length > 0) parts.push(`${r.alreadyPresent.length} 个已经同步过,跳过`)
      setSyncMsg(parts.length > 0 ? parts.join(';') : '本机 ~/.claude/agents/ 里没有找到可同步的子代理')
    } finally {
      setSyncing(false)
    }
  }

  const closeForm = (): void => {
    setAdding(false)
    setEditingName(null)
    setForm({ name: '', description: '', prompt: '', model: '', tools: '', disallowedTools: '' })
    setErr('')
  }
  const openAdd = (): void => {
    setEditingName(null)
    setForm({ name: '', description: '', prompt: '', model: '', tools: '', disallowedTools: '' })
    setErr('')
    setAdding(true)
  }
  const openEdit = (a: UserAgentView): void => {
    setAdding(false)
    setForm({
      name: a.name,
      description: a.description,
      prompt: a.prompt,
      model: a.model ?? '',
      tools: (a.tools ?? []).join(','),
      disallowedTools: (a.disallowedTools ?? []).join(',')
    })
    setErr('')
    setEditingName(a.name)
  }
  const save = async (): Promise<void> => {
    const res = await window.api.agents.write(form.name, {
      description: form.description,
      prompt: form.prompt,
      model: form.model.trim() || undefined,
      tools: form.tools.split(/[,\s]+/).filter(Boolean),
      disallowedTools: form.disallowedTools.split(/[,\s]+/).filter(Boolean)
    })
    if (!res.ok) {
      setErr(
        res.reason === 'name'
          ? '名字只能用小写字母/数字/短横线(不能以短横线开头或结尾)'
          : res.reason === 'invalid'
            ? '说明和 prompt 都不能是空的'
            : '保存失败,再试一次'
      )
      return
    }
    closeForm()
    reload()
  }
  const remove = (name: string): void => {
    void window.api.agents.remove(name).then(reload)
  }

  const row = (a: UserAgentView): React.ReactNode => {
    const open = openName === a.name
    return (
      <li key={a.name} className="skill">
        <div className="skill__head">
          <button
            className="skill__name"
            type="button"
            title={open ? '收起' : '看看 prompt'}
            aria-expanded={open}
            onClick={() => setOpenName((v) => (v === a.name ? '' : a.name))}
          >
            <span className={`skill__caret${open ? ' is-open' : ''}`} aria-hidden="true">
              ▶
            </span>
            <span className="skill__slug">{a.name}</span>
          </button>
          <span className="skill__actions">
            <button className="pane__header-btn" type="button" onClick={() => openEdit(a)}>
              编辑
            </button>
            <button className="butler__del" type="button" aria-label="删除" onClick={() => remove(a.name)}>
              ×
            </button>
          </span>
        </div>
        <span className={`skill__desc${open ? ' is-open' : ''}`}>{a.description}</span>
        {open && (
          <>
            <pre className="skill__body">{a.prompt}</pre>
            {(a.model || (a.tools && a.tools.length) || (a.disallowedTools && a.disallowedTools.length)) && (
              <span className="settings__hint">
                {a.model && `模型:${a.model}`}
                {a.model && (a.tools?.length || a.disallowedTools?.length) ? ' · ' : ''}
                {a.tools?.length ? `只用:${a.tools.join(', ')}` : ''}
                {a.tools?.length && a.disallowedTools?.length ? ' · ' : ''}
                {a.disallowedTools?.length ? `禁用:${a.disallowedTools.join(', ')}` : ''}
              </span>
            )}
          </>
        )}
      </li>
    )
  }

  const formOpen = adding || editingName !== null
  const formFields = (
    <div className="mcp__add">
      {!editingName && (
        <input
          className="settings__input"
          placeholder="名字(如 test-runner,小写字母/数字/短横线)"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
        />
      )}
      <input
        className="settings__input"
        placeholder="一句说明(主对话靠它判断什么时候把活派给这个子代理)"
        value={form.description}
        onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
      />
      <textarea
        className="settings__input"
        rows={6}
        placeholder="prompt(这个子代理的系统提示词——它是谁、该怎么做事)"
        value={form.prompt}
        onChange={(e) => setForm((f) => ({ ...f, prompt: e.target.value }))}
      />
      <input
        className="settings__input"
        placeholder="模型(可留空,跟主对话一致)"
        value={form.model}
        onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
      />
      <input
        className="settings__input"
        placeholder="只允许用这些工具(逗号分隔,可留空 = 不限制)"
        value={form.tools}
        onChange={(e) => setForm((f) => ({ ...f, tools: e.target.value }))}
      />
      <input
        className="settings__input"
        placeholder="禁用这些工具(逗号分隔,可留空)"
        value={form.disallowedTools}
        onChange={(e) => setForm((f) => ({ ...f, disallowedTools: e.target.value }))}
      />
      {err && <span className="settings__hint settings__hint--accent">{err}</span>}
      <div className="mcp__add-actions">
        <button className="pane__header-btn" type="button" onClick={closeForm}>
          取消
        </button>
        <button className="mcp__add-btn" type="button" onClick={() => void save()}>
          保存
        </button>
      </div>
    </div>
  )

  return (
    <div className="settings__field" id={fieldId('user-agents')}>
      <span className="settings__label">自定义子代理({items.length})</span>
      <span className="settings__hint">
        主对话可以把一件事整段派给这里配置的子代理去跑(独立上下文,办完只带结果回来)。改了要下一次开新会话才生效。
      </span>
      <EngineScopeHint also={['codex', 'cursor']} />
      <EngineDiffHint runtime="codex">子代理的「改文件」关不掉,只能在说明里要求它不改;模型填的是 Claude 的名字时,用当前对话的模型。</EngineDiffHint>
      <EngineDiffHint runtime="cursor">子代理没有自己的工具单子,这里的限制只能写进说明里要求它照做;模型填的是 Claude 的名字时,用当前对话的模型。</EngineDiffHint>
      {items.length > 0 && <ul className="skill-list">{items.map(row)}</ul>}
      {formOpen ? (
        formFields
      ) : (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" onClick={openAdd}>
            + 新建
          </button>
          <button className="mcp__add-btn" type="button" disabled={syncing} onClick={() => void syncFromClaudeCode()}>
            {syncing ? '同步中…' : '从 Claude Code 同步'}
          </button>
        </div>
      )}
      {syncMsg && <span className="settings__hint settings__hint--accent">{syncMsg}</span>}
    </div>
  )
}
/**
 * 自定义 slash 命令(userData/commands-plugin/commands/*.md,P3 第 6 项)。布局跟
 * `UserSkillsPanel` 几乎一样(同一套文件格式,main/user-commands.ts 复用了 learned-skills.ts
 * 的 frontmatter 读写),区别只是没有「从文件夹导入」——命令没有"别人打包好一份"这个场景。
 */
export function UserCommandsPanel() {
  const [items, setItems] = useState<UserCommandView[]>([])
  const [openSlug, setOpenSlug] = useState('')
  const [editingSlug, setEditingSlug] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ slug: '', description: '', body: '' })
  const [err, setErr] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')

  const reload = useCallback((): void => {
    void window.api.commands.list().then(setItems).catch(() => {})
  }, [])
  useEffect(reload, [reload])

  const syncFromClaudeCode = async (): Promise<void> => {
    setSyncing(true)
    setSyncMsg('')
    try {
      const r = await window.api.commands.syncClaudeCode()
      reload()
      const parts: string[] = []
      if (r.added.length > 0) parts.push(`新加了 ${r.added.length} 条:${r.added.map((s) => `/${s}`).join('、')}`)
      if (r.alreadyPresent.length > 0) parts.push(`${r.alreadyPresent.length} 条已经同步过,跳过`)
      setSyncMsg(parts.length > 0 ? parts.join(';') : '本机 ~/.claude/commands/ 里没有找到可同步的命令')
    } finally {
      setSyncing(false)
    }
  }

  const closeForm = (): void => {
    setAdding(false)
    setEditingSlug(null)
    setForm({ slug: '', description: '', body: '' })
    setErr('')
  }
  const openAdd = (): void => {
    setEditingSlug(null)
    setForm({ slug: '', description: '', body: '' })
    setErr('')
    setAdding(true)
  }
  const openEdit = (c: UserCommandView): void => {
    setAdding(false)
    setForm({ slug: c.slug, description: c.description, body: c.body })
    setErr('')
    setEditingSlug(c.slug)
  }
  const save = async (): Promise<void> => {
    const res = await window.api.commands.write(form.slug, form.description, form.body)
    if (!res.ok) {
      setErr(
        res.reason === 'slug'
          ? '名字只能用小写字母/数字/短横线(不能以短横线开头或结尾),比如 standup'
          : res.reason === 'desc'
            ? '得写一句说明'
            : res.reason === 'empty'
              ? '正文不能是空的'
              : '保存失败,再试一次'
      )
      return
    }
    closeForm()
    reload()
  }
  const remove = (slug: string): void => {
    void window.api.commands.remove(slug).then(reload)
  }

  const row = (c: UserCommandView): React.ReactNode => {
    const open = openSlug === c.slug
    return (
      <li key={c.slug} className="skill">
        <div className="skill__head">
          <button
            className="skill__name"
            type="button"
            title={open ? '收起' : '看看正文'}
            aria-expanded={open}
            onClick={() => setOpenSlug((v) => (v === c.slug ? '' : c.slug))}
          >
            <span className={`skill__caret${open ? ' is-open' : ''}`} aria-hidden="true">
              ▶
            </span>
            <span className="skill__slug">/{c.slug}</span>
          </button>
          <span className="skill__actions">
            <button className="pane__header-btn" type="button" onClick={() => openEdit(c)}>
              编辑
            </button>
            <button className="butler__del" type="button" aria-label="删除" onClick={() => remove(c.slug)}>
              ×
            </button>
          </span>
        </div>
        <span className={`skill__desc${open ? ' is-open' : ''}`}>{c.description || '(没写说明)'}</span>
        {open && <pre className="skill__body">{c.body}</pre>}
      </li>
    )
  }

  const formOpen = adding || editingSlug !== null
  const formFields = (
    <div className="mcp__add">
      {!editingSlug && (
        <input
          className="settings__input"
          placeholder="名字(如 standup,小写字母/数字/短横线——这就是 /standup)"
          value={form.slug}
          onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
        />
      )}
      <input
        className="settings__input"
        placeholder="一句说明"
        value={form.description}
        onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
      />
      <textarea
        className="settings__input"
        rows={6}
        placeholder="正文(敲 /名字 之后展开成的那段 prompt)"
        value={form.body}
        onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
      />
      {err && <span className="settings__hint settings__hint--accent">{err}</span>}
      <div className="mcp__add-actions">
        <button className="pane__header-btn" type="button" onClick={closeForm}>
          取消
        </button>
        <button className="mcp__add-btn" type="button" onClick={() => void save()}>
          保存
        </button>
      </div>
    </div>
  )

  return (
    <div className="settings__field" id={fieldId('user-commands')}>
      <span className="settings__label">自定义 slash 命令({items.length})</span>
      <span className="settings__hint">在输入框里敲 /名字 就会展开成这里写的正文。改了要下一次开新会话才生效。</span>
      <EngineScopeHint also={['codex', 'cursor']} />
      {items.length > 0 && <ul className="skill-list">{items.map(row)}</ul>}
      {formOpen ? (
        formFields
      ) : (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" onClick={openAdd}>
            + 新建
          </button>
          <button className="mcp__add-btn" type="button" disabled={syncing} onClick={() => void syncFromClaudeCode()}>
            {syncing ? '同步中…' : '从 Claude Code 同步'}
          </button>
        </div>
      )}
      {syncMsg && <span className="settings__hint settings__hint--accent">{syncMsg}</span>}
    </div>
  )
}
/** 常见的 hook 事件——完整清单见 SDK 的 `HOOK_EVENTS`(main/hook-shell.ts 才是校验的权威;
 *  这里选几个用户真的会想挂脚本的事件做下拉,选别的名字会在保存时被 main 拒掉并提示重选)。 */
const COMMON_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'SessionStart', 'SessionEnd', 'Notification', 'PreCompact']
/**
 * 用户自己的 hooks(userData/hooks.json,P3 第 7 项)。⚠️ 结构性地不能拒绝任何工具调用——
 * 这里的说明文案必须把这条边界讲清楚,别让用户以为能拿它当拦截器用(见 shared/api/p3.ts
 * `HooksApi` 的注释,以及 设计文档 §6 决定 3)。
 */
export function UserHooksPanel() {
  const [items, setItems] = useState<UserHookView[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ event: COMMON_HOOK_EVENTS[0], matcher: '', command: '' })
  const [err, setErr] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')

  const reload = useCallback((): void => {
    void window.api.hooks.list().then(setItems).catch(() => {})
  }, [])
  useEffect(reload, [reload])

  const syncFromClaudeCode = async (): Promise<void> => {
    setSyncing(true)
    setSyncMsg('')
    try {
      const r = await window.api.hooks.syncClaudeCode()
      reload()
      const parts: string[] = []
      if (r.added > 0) parts.push(`新加了 ${r.added} 条`)
      if (r.alreadyPresent > 0) parts.push(`${r.alreadyPresent} 条已经完全一样,跳过`)
      setSyncMsg(parts.length > 0 ? parts.join(';') : '本机 ~/.claude/settings.json 里没有找到可同步的 hooks')
    } finally {
      setSyncing(false)
    }
  }

  const closeForm = (): void => {
    setAdding(false)
    setEditingId(null)
    setForm({ event: COMMON_HOOK_EVENTS[0], matcher: '', command: '' })
    setErr('')
  }
  const openAdd = (): void => {
    setEditingId(null)
    setForm({ event: COMMON_HOOK_EVENTS[0], matcher: '', command: '' })
    setErr('')
    setAdding(true)
  }
  const openEdit = (h: UserHookView): void => {
    setAdding(false)
    setForm({ event: h.event, matcher: h.matcher ?? '', command: h.command })
    setErr('')
    setEditingId(h.id)
  }
  const save = async (): Promise<void> => {
    const res = await window.api.hooks.write(editingId ?? undefined, form.event, form.matcher.trim() || undefined, form.command)
    if (!res.ok) {
      setErr(
        res.reason === 'event'
          ? '事件名不对——用下拉里的那几个'
          : res.reason === 'empty'
            ? '命令不能是空的'
            : res.reason === 'too-long'
              ? '这里只该放一条命令,不是整份脚本正文——太长了'
              : '保存失败,再试一次'
      )
      return
    }
    closeForm()
    reload()
  }
  const remove = (id: string): void => {
    void window.api.hooks.remove(id).then(reload)
  }

  const row = (h: UserHookView): React.ReactNode => (
    <li key={h.id} className="skill">
      <div className="skill__head">
        <span className="skill__name">
          <span className="skill__slug">
            {h.event}
            {h.matcher ? ` · ${h.matcher}` : ''}
          </span>
        </span>
        <span className="skill__actions">
          <button className="pane__header-btn" type="button" onClick={() => openEdit(h)}>
            编辑
          </button>
          <button className="butler__del" type="button" aria-label="删除" onClick={() => remove(h.id)}>
            ×
          </button>
        </span>
      </div>
      <pre className="skill__body">{h.command}</pre>
    </li>
  )

  const formOpen = adding || editingId !== null
  const formFields = (
    <div className="mcp__add">
      <select className="settings__input" value={form.event} onChange={(e) => setForm((f) => ({ ...f, event: e.target.value }))}>
        {COMMON_HOOK_EVENTS.map((ev) => (
          <option key={ev} value={ev}>
            {ev}
          </option>
        ))}
      </select>
      <input
        className="settings__input"
        placeholder="工具名匹配(只对 PreToolUse/PostToolUse 有意义,如 Bash;留空 = 不限)"
        value={form.matcher}
        onChange={(e) => setForm((f) => ({ ...f, matcher: e.target.value }))}
      />
      <input
        className="settings__input"
        placeholder="要跑的命令(一条 shell 命令,输入会以 JSON 从 stdin 喂给它)"
        value={form.command}
        onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))}
      />
      {err && <span className="settings__hint settings__hint--accent">{err}</span>}
      <div className="mcp__add-actions">
        <button className="pane__header-btn" type="button" onClick={closeForm}>
          取消
        </button>
        <button className="mcp__add-btn" type="button" onClick={() => void save()}>
          保存
        </button>
      </div>
    </div>
  )

  return (
    <div className="settings__field" id={fieldId('user-hooks')}>
      <span className="settings__label">用户 hooks({items.length})</span>
      {/* settings__hint 是纯文本渲染——写 ** 只会把字面星号漏给用户看(设计文档 记着这条),
          要强调就用真的 <b>,别用 markdown 语法。 */}
      <span className="settings__hint">
        事件触发时跑一条命令,它的 stdout 会作为一句旁白进模型上下文。⚠️
        这里的命令<b>不能拒绝或拦截任何工具调用</b>——不管它打印什么,都只是给模型看一眼,真正的权限控制不受它影响。改了要下一次开新会话才生效。
      </span>
      <EngineScopeHint also={['codex']} />
      <EngineDiffHint runtime="codex">
        没有 Notification 这类事件,配了不会跑。能用的是 PreToolUse、PostToolUse、UserPromptSubmit、SessionStart、SessionEnd、Stop、SubagentStart、SubagentStop、PreCompact、PostCompact。读文件和搜索在
        Codex 里也是跑命令,要按 Bash 匹配。
      </EngineDiffHint>
      {items.length > 0 && <ul className="skill-list">{items.map(row)}</ul>}
      {formOpen ? (
        formFields
      ) : (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" onClick={openAdd}>
            + 新建
          </button>
          <button className="mcp__add-btn" type="button" disabled={syncing} onClick={() => void syncFromClaudeCode()}>
            {syncing ? '同步中…' : '从 Claude Code 同步'}
          </button>
        </div>
      )}
      {syncMsg && <span className="settings__hint settings__hint--accent">{syncMsg}</span>}
    </div>
  )
}
/**
 * 工具集白名单(userData/tool-policy.json,P3 第 8 项)——对应 `Options.tools`/
 * `disallowedTools`/`toolAliases` 三个独立字段。不是列表增删,是一份直接编辑的设置——三个
 * 字段全空 = SDK 默认行为(逐字节等同这功能上线前)。
 */
export function ToolPolicyPanel() {
  const [policy, setPolicy] = useState<ToolPolicy>({})
  const [tools, setTools] = useState('')
  const [disallowedTools, setDisallowedTools] = useState('')
  const [aliases, setAliases] = useState('')
  const [saved, setSaved] = useState(false)
  const [err, setErr] = useState('')

  const load = useCallback((p: ToolPolicy): void => {
    setPolicy(p)
    setTools((p.tools ?? []).join(','))
    setDisallowedTools((p.disallowedTools ?? []).join(','))
    setAliases(Object.entries(p.toolAliases ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))
  }, [])
  useEffect(() => {
    void window.api.toolPolicy.get().then(load).catch(() => {})
  }, [load])

  const save = async (): Promise<void> => {
    setErr('')
    const toolAliases: Record<string, string> = {}
    for (const line of aliases.split('\n')) {
      const [k, v] = line.split('=').map((s) => s.trim())
      if (k && v) toolAliases[k] = v
      else if (line.trim()) {
        setErr(`这一行格式不对,应该是「旧名=新名」:${line}`)
        return
      }
    }
    const next = await window.api.toolPolicy.set({
      tools: tools.split(/[,\s]+/).filter(Boolean),
      disallowedTools: disallowedTools.split(/[,\s]+/).filter(Boolean),
      toolAliases
    })
    load(next)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const dirty =
    tools !== (policy.tools ?? []).join(',') ||
    disallowedTools !== (policy.disallowedTools ?? []).join(',') ||
    aliases !== Object.entries(policy.toolAliases ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')

  return (
    <div className="settings__field" id={fieldId('tool-policy')}>
      <span className="settings__label">工具集白名单</span>
      <span className="settings__hint">三项全留空 = 用默认工具集(不设限)。改了要下一次开新会话才生效。</span>
      <EngineScopeHint also={['codex', 'cursor']}>
        {(others) => (
          <>
            <b>在这里禁用的工具,{others} 的对话照样能用</b>;它来请求批准的命令和改文件,可以用「设置 → 模型」里的「永不允许的工具」拦。
          </>
        )}
      </EngineScopeHint>
      <EngineDiffHint runtime="codex">
        改文件和跑命令的工具拿不掉,改成它要用的时候直接拒绝;它读文件也是跑命令,所以禁了 Bash、没禁 Read 时,只读的命令照样能跑。「工具改名」不生效。
      </EngineDiffHint>
      <EngineDiffHint runtime="cursor">关掉读文件、搜索或联网时,派子代理也会一起关掉,不然子代理还能用。「工具改名」不生效。</EngineDiffHint>
      <span className="settings__label">只允许用这些工具(逗号分隔,留空 = 不限制)</span>
      <input className="settings__input" value={tools} onChange={(e) => setTools(e.target.value)} placeholder="如 Read,Grep,Bash" />
      <span className="settings__label">禁用这些工具(逗号分隔,留空 = 不禁用)</span>
      <input className="settings__input" value={disallowedTools} onChange={(e) => setDisallowedTools(e.target.value)} placeholder="如 WebSearch" />
      <span className="settings__label">工具改名(一行一条,格式「旧名=新名」,留空 = 不改)</span>
      <textarea className="settings__input" rows={3} value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder={'WebSearch=MySearch'} />
      {err && <span className="settings__hint settings__hint--accent">{err}</span>}
      <div className="mcp__add-actions">
        <button className="mcp__add-btn" type="button" disabled={!dirty} onClick={() => void save()}>
          保存
        </button>
        {saved && <span className="settings__hint settings__hint--accent">已保存</span>}
      </div>
    </div>
  )
}
/**
 * agent 命令用的 shell(userData/agent-shell.json,shared/agent-shell.ts)。一个值两个读者:
 * 本机项目的 Bash 工具(`CLAUDE_CODE_SHELL`)、run_on_host 在宿主上的执行 shell。
 * 留空 = 逐字节等同这功能上线前。
 *
 * 「检测」对**输入框里的值**跑 `--version`,不必先保存 —— 配错了在保存前就看得到。
 * 已保存的值不可用时(brew 卸了 bash),那行红字一直挂着:两个读者那时都退回 `$SHELL`,
 * 这里是人唯一看得到"没生效"的地方。
 */
export function AgentShellPanel() {
  const [saved, setSaved] = useState<AgentShellState>({ path: '', resolved: null, problem: null })
  const [draft, setDraft] = useState('')
  const [probe, setProbe] = useState<AgentShellProbe | null>(null)
  const [probing, setProbing] = useState(false)
  const [justSaved, setJustSaved] = useState(false)

  useEffect(() => {
    void window.api.agentShell
      .get()
      .then((s) => {
        setSaved(s)
        setDraft(s.path)
      })
      .catch(() => {})
  }, [])

  const runProbe = async (): Promise<void> => {
    setProbing(true)
    try {
      setProbe(await window.api.agentShell.probe(draft))
    } finally {
      setProbing(false)
    }
  }

  const save = async (): Promise<void> => {
    const s = await window.api.agentShell.set(draft)
    setSaved(s)
    setDraft(s.path)
    setJustSaved(true)
    setTimeout(() => setJustSaved(false), 2000)
  }

  const dirty = draft.trim() !== saved.path
  // 检测结果只对"检测那一刻的输入"有效 —— 改了一个字就不该再挂着旧的绿字。
  const probeFresh = probe && probe.state.path === draft.trim() ? probe : null

  return (
    <div className="settings__field" id={fieldId('agent-shell')}>
      <span className="settings__label">agent 命令用的 shell</span>
      <span className="settings__hint">
        本机项目里 agent 的 Bash 工具、以及节点项目的 run_on_host 在这台 mac 上执行命令时用它。留空 = 跟随 $SHELL(不改任何行为)。
        只支持 bash / zsh;写绝对路径,或 PATH 上的程序名。环境变量(PATH 等)仍取自你的登录 shell。
        终端面板、「运行」按钮、hooks 不受影响。本机项目改了要新开会话才生效,run_on_host 下一次调用就生效。
      </span>
      <EngineScopeHint also={['codex', 'cursor']}>{(others) => `${others} 执行命令时用它自己选的 shell。`}</EngineScopeHint>
      <EngineDiffHint runtime="codex">
        没有固定 shell 的设置,Selena 只能要求它每次都用这个,偶尔可能没照做。只有装在 /bin、/usr/bin、/usr/local/bin、/opt/homebrew/bin 下的才会要求。
      </EngineDiffHint>
      <input
        className="settings__input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="留空 = 跟随 $SHELL;如 /opt/homebrew/bin/bash"
        spellCheck={false}
      />
      {probeFresh?.state.problem && <span className="settings__hint settings__hint--accent">{probeFresh.state.problem}</span>}
      {probeFresh?.version && <span className="settings__hint">{`${probeFresh.state.resolved} · ${probeFresh.version}`}</span>}
      {probeFresh?.error && <span className="settings__hint settings__hint--accent">{`跑 --version 失败:${probeFresh.error}`}</span>}
      {probeFresh && !probeFresh.state.path && <span className="settings__hint">留空:跟随 $SHELL</span>}
      {!dirty && saved.problem && (
        <span className="settings__hint settings__hint--accent">{`已保存的值现在不可用,两处都退回 $SHELL:${saved.problem}`}</span>
      )}
      <div className="mcp__add-actions">
        <button className="mcp__add-btn" type="button" disabled={probing} onClick={() => void runProbe()}>
          {probing ? '检测中…' : '检测'}
        </button>
        <button className="mcp__add-btn" type="button" disabled={!dirty} onClick={() => void save()}>
          保存
        </button>
        {justSaved && <span className="settings__hint settings__hint--accent">已保存</span>}
      </div>
    </div>
  )
}

/**
 * 「从 GitHub 安装」没装上的那份,为什么没装上——归因逐条翻成人话。**不许合并成一句"安装失败"**:
 * 「限流」等一会儿就好、「太大」是这份技能本身超上限、「下到一半断了」是网络,三种下一步完全不同。
 */
function ghFailText(reason: string): string {
  if (reason === 'rate-limited') return 'GitHub 限流了,等一会儿再试'
  if (reason === 'network') return '连不上 GitHub'
  if (reason === 'not-found') return '仓库里找不到这个技能目录了'
  if (reason === 'too-big') return `文件数或体积超过上限(最多 500 个文件 / ${fmtBytes(32 * 1024 * 1024)})`
  if (reason === 'partial') return '有文件没下下来,整份没装(不留半份)'
  if (reason === 'io') return '写不进技能目录'
  return reason
}

/**
 * 用户自己的技能(userData/skills-plugin/skills/,P1(a)(b))——结构化列出 + 增删改导入。
 * **跟 MCP 服务器是并列的独立一节**,不是它的子项——只是碰巧和 MCP 服务器同挂在「扩展」这个
 * 分类 tab 下面,和渲染进哪个组件、算不算谁的从属没有关系(历史上 `skillsEnabled` 这颗开关
 * 曾经长在 `McpSettings` 里、这个面板则是它下面条件渲染的子节点,视觉和 DOM 都在暗示"技能
 * 从属于 MCP",这份状态改成自己管理就是为了纠正这一点)。
 *
 * 布局照抄 `LearnedSkillsPanel` 的 `row()`(名字行 + 一句说明 + 展开后的正文,动作贴在名字行
 * 右边),这样两处技能列表长得像同一个东西,不是两套风格。区别只在这批没有「待过目」那一档、
 * 且多了一份可编辑的新建/编辑表单——用户自己的技能是"自己写",不是"看她写的"。
 */
export function UserSkillsPanel() {
  const [items, setItems] = useState<LearnedSkill[]>([])
  const [openSlug, setOpenSlug] = useState('')
  /** 非空 = 表单在编改这一份(而不是新建)。编改时 slug 不可改——它是文件夹名,改名是另一件事
   *  (删掉重建),这个表单不做。 */
  const [editingSlug, setEditingSlug] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ slug: '', description: '', body: '' })
  const [err, setErr] = useState('')
  const [importing, setImporting] = useState(false)
  // 「启用本地技能」这颗总开关本来长在 `McpSettings` 里、把这个面板当条件渲染的子节点——
  // 这里自己管这份状态,是因为它跟 MCP 服务器是不是开着毫无关系,不该靠一个外部组件替它决定
  // 「渲不渲染」。
  const [skillsEnabled, setSkillsEnabled] = useState(false)
  useEffect(() => {
    void window.api.mcp.getFlags().then((f) => setSkillsEnabled(f.skillsEnabled)).catch(() => {})
  }, [])
  const toggleSkillsEnabled = async (v: boolean): Promise<void> => {
    setSkillsEnabled((await window.api.mcp.setFlags({ skillsEnabled: v })).skillsEnabled)
  }

  // ── 从 GitHub 安装(对齐 `npx skills add owner/repo --skill <name>` 的两步走)───────────
  const [ghRef, setGhRef] = useState('')
  const [ghBusy, setGhBusy] = useState<'idle' | 'finding' | 'installing'>('idle')
  const [ghErr, setGhErr] = useState('')
  const [ghResults, setGhResults] = useState<GithubSkillCandidate[] | null>(null)
  const [ghSelected, setGhSelected] = useState<Set<string>>(new Set())
  const [ghMsg, setGhMsg] = useState('')

  const reload = useCallback((): void => {
    void window.api.skills.list().then(setItems).catch(() => {})
  }, [])
  useEffect(reload, [reload])

  const installedSlugs = new Set(items.map((s) => s.slug))

  const ghFind = async (): Promise<void> => {
    setGhBusy('finding')
    setGhErr('')
    setGhMsg('')
    try {
      const res = await window.api.skills.githubDiscover(ghRef)
      if (!res.ok) {
        setGhResults(null)
        setGhErr(
          res.reason === 'ref'
            ? '看不出这是个仓库——写 owner/repo,比如 vercel-labs/agent-skills'
            : res.reason === 'rate-limited'
              ? 'GitHub 那边限流了,等一会儿再试'
              : res.reason === 'network'
                ? '连不上 GitHub,检查一下网络'
                : '没找到这个仓库,或者它是私有的'
        )
        return
      }
      setGhResults(res.skills)
      setGhSelected(new Set(res.skills.filter((s) => !installedSlugs.has(s.slug)).map((s) => s.slug)))
      if (res.skills.length === 0) setGhErr('这个仓库里没找到任何 SKILL.md')
    } finally {
      setGhBusy('idle')
    }
  }
  const ghToggle = (slug: string): void => {
    setGhSelected((prev) => {
      const next = new Set(prev)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }
  const ghInstall = async (): Promise<void> => {
    if (!ghResults) return
    setGhBusy('installing')
    setGhMsg('')
    try {
      const picked = ghResults.filter((s) => ghSelected.has(s.slug))
      const res = await window.api.skills.githubInstall(picked)
      reload()
      const parts: string[] = []
      // 报**实际落了几个文件**,不只报"装好了"——第一版就是只写了个 SKILL.md 却报成功,
      // 用户要等技能真跑挂了才知道。数字摆出来,"只装了 1 个文件"当场就是可疑的。
      if (res.added.length > 0) {
        parts.push(
          `装好了 ${res.added.length} 个:` +
            res.added.map((s) => `${s}(${res.installed[s]?.files ?? 0} 个文件,${fmtBytes(res.installed[s]?.bytes ?? 0)})`).join('、')
        )
      }
      if (res.skipped.length > 0) parts.push(`${res.skipped.length} 个已经有同名技能,跳过:${res.skipped.join('、')}`)
      if (res.failed.length > 0) parts.push(`${res.failed.length} 个没装上:${res.failed.map((f) => `${f.slug}(${ghFailText(f.reason)})`).join('、')}`)
      setGhMsg(parts.length > 0 ? parts.join(';') : '没有勾选任何技能')
    } finally {
      setGhBusy('idle')
    }
  }

  const closeForm = (): void => {
    setAdding(false)
    setEditingSlug(null)
    setForm({ slug: '', description: '', body: '' })
    setErr('')
  }
  const openAdd = (): void => {
    setEditingSlug(null)
    setForm({ slug: '', description: '', body: '' })
    setErr('')
    setAdding(true)
  }
  const openEdit = (s: LearnedSkill): void => {
    setAdding(false)
    setForm({ slug: s.slug, description: s.description, body: s.body })
    setErr('')
    setEditingSlug(s.slug)
  }
  const save = async (): Promise<void> => {
    const res = await window.api.skills.write(form.slug, form.description, form.body)
    if (!res.ok) {
      setErr(
        res.reason === 'slug'
          ? '名字只能用小写字母/数字/短横线(不能以短横线开头或结尾),比如 book-room'
          : res.reason === 'desc'
            ? '得写一句说明(模型靠它判断要不要用这份技能)'
            : res.reason === 'empty'
              ? '正文不能是空的'
              : '保存失败,再试一次'
      )
      return
    }
    closeForm()
    reload()
  }
  const remove = (slug: string): void => {
    void window.api.skills.removeUser(slug).then(reload)
  }
  const doImport = async (): Promise<void> => {
    setImporting(true)
    try {
      const res = await window.api.skills.import()
      if (!res.ok && res.reason && res.reason !== 'canceled') {
        setErr(
          res.reason === 'no-skill-md'
            ? '那个文件夹里没有 SKILL.md,不是一份技能'
            : res.reason === 'slug'
              ? 'SKILL.md 里的 name 和文件夹名都不是合法的技能名'
              : res.reason === 'exists'
                ? '已经有一份同名的技能了——先删掉那份,或者手动改一下再导入'
                : '导入失败,再试一次'
        )
      } else if (res.ok) {
        reload()
      }
    } finally {
      setImporting(false)
    }
  }

  const row = (s: LearnedSkill): React.ReactNode => {
    const open = openSlug === s.slug
    return (
      <li key={s.slug} className="skill">
        <div className="skill__head">
          <button
            className="skill__name"
            type="button"
            title={open ? '收起' : '看看正文'}
            aria-expanded={open}
            onClick={() => setOpenSlug((v) => (v === s.slug ? '' : s.slug))}
          >
            <span className={`skill__caret${open ? ' is-open' : ''}`} aria-hidden="true">
              ▶
            </span>
            <span className="skill__slug">{s.slug}</span>
          </button>
          <span className="skill__actions">
            <button className="pane__header-btn" type="button" onClick={() => openEdit(s)}>
              编辑
            </button>
            <button className="butler__del" type="button" aria-label="删除" onClick={() => remove(s.slug)}>
              ×
            </button>
          </span>
        </div>
        <span className={`skill__desc${open ? ' is-open' : ''}`}>{s.description || '(没写说明)'}</span>
        {open && <pre className="skill__body">{s.body}</pre>}
      </li>
    )
  }

  const formOpen = adding || editingSlug !== null
  const formFields = (
    <div className="mcp__add">
      {!editingSlug && (
        <input
          className="settings__input"
          placeholder="名字(如 book-room,小写字母/数字/短横线)"
          value={form.slug}
          onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
        />
      )}
      <input
        className="settings__input"
        placeholder="一句说明(模型靠它判断什么时候用这份技能)"
        value={form.description}
        onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
      />
      <textarea
        className="settings__input"
        rows={8}
        placeholder="正文(这类事具体怎么做,步骤/坑点)"
        value={form.body}
        onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
      />
      {err && <span className="settings__hint settings__hint--accent">{err}</span>}
      <div className="mcp__add-actions">
        <button className="pane__header-btn" type="button" onClick={closeForm}>
          取消
        </button>
        <button className="mcp__add-btn" type="button" onClick={() => void save()}>
          保存
        </button>
      </div>
    </div>
  )

  return (
    <div className="settings__field" id={fieldId('user-skills')}>
      <span className="settings__label">你自己的技能({items.length})</span>
      <span className="settings__hint">用户数据目录/skills-plugin/skills/ 下的技能,你可以直接在这里写,也可以放文件管理器里手动编辑。</span>
      <EngineScopeHint>{(others) => `${others} 的对话用不到这里的技能,它用自己的技能目录。`}</EngineScopeHint>
      <label className="mcp__flag">
        <input type="checkbox" checked={skillsEnabled} onChange={(e) => void toggleSkillsEnabled(e.target.checked)} />
        <span>启用本地技能(skills):下面新建的技能才会被 AI 使用</span>
      </label>
      {skillsEnabled && (
        <>
          {items.length > 0 && <ul className="skill-list">{items.map(row)}</ul>}
          {formOpen ? (
            formFields
          ) : (
            <div className="mcp__add-row">
              <button className="mcp__add-btn" type="button" onClick={openAdd}>
                + 新建
              </button>
              <button className="mcp__add-btn" type="button" disabled={importing} onClick={() => void doImport()}>
                {importing ? '导入中…' : '从文件夹导入…'}
              </button>
            </div>
          )}
          {!formOpen && (
            <div className="mcp__add" style={{ marginTop: '0.5rem' }}>
              <span className="settings__label">从 GitHub 安装</span>
              <span className="settings__hint">
                对齐社区 <code>npx skills add</code> 的约定:填一个仓库(如 <code>vercel-labs/agent-skills</code>),先查找里面所有的
                SKILL.md,看过内容再勾选要装哪些——不是查完就自动全装。装的是<strong>整个技能目录</strong>(SKILL.md
                连同它同目录的 <code>bin/</code>、<code>assets/</code>、<code>schemas/</code> 等附件),所以每条后面标着这一下要下多少东西;
                里面可能含可执行脚本,勾之前先看清楚是谁的仓库。
              </span>
              <div className="mcp__add-row">
                <input
                  className="settings__input"
                  placeholder="owner/repo,或完整 GitHub 链接"
                  value={ghRef}
                  onChange={(e) => setGhRef(e.target.value)}
                />
                <button className="mcp__add-btn" type="button" disabled={ghBusy !== 'idle' || !ghRef.trim()} onClick={() => void ghFind()}>
                  {ghBusy === 'finding' ? '查找中…' : '查找'}
                </button>
              </div>
              {ghErr && <span className="settings__hint settings__hint--accent">{ghErr}</span>}
              {ghResults && ghResults.length > 0 && (
                <>
                  <ul className="skill-list">
                    {ghResults.map((s) => {
                      const already = installedSlugs.has(s.slug)
                      return (
                        <li key={s.path} className="skill">
                          <div className="skill__head">
                            <label className="skill__name" style={{ cursor: already ? 'default' : 'pointer' }}>
                              <input type="checkbox" checked={ghSelected.has(s.slug)} disabled={already} onChange={() => ghToggle(s.slug)} />
                              <span className="skill__slug">{s.slug}</span>
                            </label>
                            <span className="skill__actions">
                              {already ? '已装过' : `${s.fileCount} 个文件 · ${fmtBytes(s.byteCount)}`}
                            </span>
                          </div>
                          <span className="skill__desc">{s.description}</span>
                        </li>
                      )
                    })}
                  </ul>
                  <div className="mcp__add-actions">
                    <button
                      className="mcp__add-btn"
                      type="button"
                      disabled={ghBusy !== 'idle' || ghSelected.size === 0}
                      onClick={() => void ghInstall()}
                    >
                      {ghBusy === 'installing' ? '安装中…' : `安装选中的(${ghSelected.size})`}
                    </button>
                  </div>
                </>
              )}
              {ghMsg && <span className="settings__hint settings__hint--accent">{ghMsg}</span>}
            </div>
          )}
        </>
      )}
    </div>
  )
}
