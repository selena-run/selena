// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→连接→扩展(MCP server 管理,§4.1)。
import { useEffect, useState } from 'react'
import type { Capabilities, McpFlags, McpServerInput, McpServerView, McpTransport, McpTrustTier } from '../../shared/mcp'
import { fieldId, mcpStatusStyle } from './settings-shared'

const MCP_TIERS: Array<{ id: McpTrustTier; name: string }> = [
  { id: 'readonly', name: '只读(查询类)' },
  { id: 'office', name: '办公(会改动/联系外部)' },
  { id: 'ops', name: '运维(高危)' }
]
/** MCP server manager (§4.1) inside Settings: list / toggle / remove / add + secrets. */
export function McpSettings() {
  const [servers, setServers] = useState<McpServerView[]>([])
  const [secure, setSecure] = useState(true)
  const [flags, setFlags] = useState<McpFlags>({ opsMode: false, skillsEnabled: false })
  /** §10 第 11 条:「从 Claude Code 同步」按钮——点一次的结果拼成一句话,不持久、刷新页面就没了。 */
  const [syncing, setSyncing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')
  const [adding, setAdding] = useState(false)
  /** 非空 = 表单在编改这条已有记录(而不是新建);同步进来的("从 Claude Code 同步"那颗按钮
   *  带过来的 `cc:` 前缀记录)和手动加的没有区别 —— 都是 mcp.json 里普通的一条,同一套表单/
   *  同一条 `mcp:update` IPC 就能改。 */
  const [editingId, setEditingId] = useState<string | null>(null)
  /** 点过「删除」、等确认的那一条(两步确认,同插件源删除 / 节点删除):删除会连它的密钥一起删,
   *  点一下就没了而且找不回(optimization-review-2026-12-22 0-12)。 */
  const [askDel, setAskDel] = useState<string | null>(null)
  const [form, setForm] = useState({
    name: '',
    transport: 'stdio' as McpTransport,
    command: '',
    args: '',
    url: '',
    secretEnvNames: '',
    trustTier: 'readonly' as McpTrustTier,
    enabled: true
  })
  /** 编改时原样带回去的非密钥 env/headers —— 这份表单没有逐键编辑它们的 UI(只管密钥名单),
   *  编辑别的字段时不能把它们静默清空(尤其是从 Claude Code 同步来的 stdio 服务器,`env`
   *  里可能带着非密钥的普通变量)。新建时始终是空的。 */
  const [editingEnv, setEditingEnv] = useState<Record<string, string>>({})
  const [editingHeaders, setEditingHeaders] = useState<Record<string, string>>({})
  const [secretDraft, setSecretDraft] = useState<Record<string, string>>({})
  /** 哪个密钥没保存上(`${id}:${name}`)。以前 setSecret 回 false 时这里什么都不说。 */
  const [secretFail, setSecretFail] = useState<string | null>(null)
  // 连接状态(同「设置→诊断→能力总览」那份快照,同一个 IPC、不重新发明一套探测)——挂载时读
  // 缓存(瞬时、零成本),点「刷新」才现查一次(零 token,见 agent.ts refreshCapabilities 的注释)。
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [capsLoading, setCapsLoading] = useState(false)
  const loadCaps = (force: boolean): void => {
    setCapsLoading(true)
    void window.api.mcp
      .capabilities(force)
      .then(setCaps)
      .catch(() => {})
      .finally(() => setCapsLoading(false))
  }
  // ⚠️ `caps.mcpServers[].name` 其实是**注册键**(= 这里的 `s.id`),不是显示名——按 id 关联,
  // 见 shared/mcp.ts `Capabilities.mcpServers` 的字段注释。
  const liveStatus = new Map((caps?.mcpServers ?? []).map((s) => [s.name, s]))

  useEffect(() => {
    void window.api.mcp.list().then(setServers).catch(() => {})
    void window.api.mcp.secretsStatus().then((s) => setSecure(s.available)).catch(() => {})
    void window.api.mcp.getFlags().then(setFlags).catch(() => {})
    loadCaps(false)
  }, [])

  const syncFromClaudeCode = async (): Promise<void> => {
    setSyncing(true)
    setSyncMsg('')
    try {
      const r = await window.api.mcp.syncClaudeCode()
      setServers(r.servers)
      const parts: string[] = []
      if (r.added.length > 0) parts.push(`新加了 ${r.added.length} 台:${r.added.join('、')}`)
      if (r.alreadyPresent.length > 0) parts.push(`${r.alreadyPresent.length} 台已经同步过,跳过`)
      const groups = new Map<string, { by: string; reason: string; n: number }>()
      for (const s of r.skipped) {
        const k = JSON.stringify([s.by, s.reason])
        groups.set(k, { by: s.by, reason: s.reason, n: (groups.get(k)?.n ?? 0) + 1 })
      }
      for (const g of groups.values()) parts.push(`${g.n} 台被「${g.by}」取代${g.reason ? `(${g.reason})` : ''},跳过`)
      setSyncMsg(parts.length > 0 ? parts.join(';') : '本机 ~/.claude.json 里没有找到可同步的 MCP 服务器')
    } finally {
      setSyncing(false)
    }
  }

  const blankForm = { name: '', transport: 'stdio' as McpTransport, command: '', args: '', url: '', secretEnvNames: '', trustTier: 'readonly' as McpTrustTier, enabled: true }
  const closeForm = (): void => {
    setAdding(false)
    setEditingId(null)
    setEditingEnv({})
    setEditingHeaders({})
    setForm(blankForm)
  }
  /** 「+ 添加服务器」——和 `openEdit` 互斥(两边共用同一份 `form` 草稿,不能同时开着两处,
   *  不然改一处另一处的输入框也跟着变,是同一份状态)。 */
  const openAdd = (): void => {
    setEditingId(null)
    setEditingEnv({})
    setEditingHeaders({})
    setForm(blankForm)
    setAdding(true)
  }
  /** 打开编改表单,把这条已有记录(手动加的 / 从 Claude Code 同步来的都一样)的值灌进表单——
   *  **原地在这条记录自己的卡片里展开**(同节点卡片"编辑/收起"那套 `openId` 手风琴写法),
   *  不是滑到列表最下面那个共用的"新建"表单里,不然编辑完想看效果还要往下滑一截去找。 */
  const openEdit = (s: McpServerView): void => {
    setAdding(false)
    setForm({
      name: s.name,
      transport: s.transport,
      command: s.command,
      args: s.args.join(' '),
      url: s.url,
      secretEnvNames: s.secretEnvNames.join(','),
      trustTier: s.trustTier,
      enabled: s.enabled
    })
    setEditingEnv(s.env)
    setEditingHeaders(s.headers)
    setEditingId(s.id)
  }
  /** 名字/传输方式/命令-URL/参数/密钥名单/信任档那一组输入框——新建(列表底部)和编改(原地
   *  展开在对应那一行卡片里)共用同一份 `form` 草稿,这里只是抽出重复的字段,不是独立组件
   *  (写成 `<Foo/>` 会被当成每次渲染都换了个新类型,输入到一半就整个重挂载、光标飞走;
   *  这里是普通函数调用,产出的节点等价于直接写在原地)。 */
  const renderFormFields = (): React.ReactNode => (
    <>
      <input className="settings__input" placeholder="名称(如 我的笔记)" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
      <select className="settings__input" value={form.transport} onChange={(e) => setForm((f) => ({ ...f, transport: e.target.value as McpTransport }))}>
        <option value="stdio">本地(stdio)</option>
        <option value="sse">远程(SSE)</option>
        <option value="http">远程(HTTP)</option>
      </select>
      {form.transport === 'stdio' ? (
        <>
          <input className="settings__input" placeholder="启动命令(如 npx)" value={form.command} onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))} />
          <input className="settings__input" placeholder="参数(空格分隔,可留空)" value={form.args} onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))} />
          <input className="settings__input" placeholder="密钥环境变量名(逗号分隔,可留空)" value={form.secretEnvNames} onChange={(e) => setForm((f) => ({ ...f, secretEnvNames: e.target.value }))} />
        </>
      ) : (
        <>
          <input className="settings__input" placeholder="服务器 URL(https://…)" value={form.url} onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))} />
          <input className="settings__input" placeholder="密钥请求头名(如 Authorization,逗号分隔,可留空)" value={form.secretEnvNames} onChange={(e) => setForm((f) => ({ ...f, secretEnvNames: e.target.value }))} />
        </>
      )}
      <select className="settings__input" value={form.trustTier} onChange={(e) => setForm((f) => ({ ...f, trustTier: e.target.value as McpTrustTier }))}>
        {MCP_TIERS.map((t) => (
          <option key={t.id} value={t.id}>{t.name}</option>
        ))}
      </select>
    </>
  )
  const save = async (): Promise<void> => {
    const stdio = form.transport === 'stdio'
    if (!form.name.trim() || (stdio ? !form.command.trim() : !form.url.trim())) return
    const input: McpServerInput = {
      name: form.name.trim(),
      transport: form.transport,
      command: form.command.trim(),
      args: form.args.split(/\s+/).filter(Boolean),
      url: form.url.trim(),
      env: editingId ? editingEnv : {},
      headers: editingId ? editingHeaders : {},
      secretEnvNames: form.secretEnvNames.split(/[,\s]+/).filter(Boolean),
      trustTier: form.trustTier,
      enabled: form.enabled
    }
    setServers(editingId ? await window.api.mcp.update(editingId, input) : await window.api.mcp.add(input))
    closeForm()
  }
  const updateFlags = async (patch: Partial<McpFlags>): Promise<void> => {
    setFlags(await window.api.mcp.setFlags(patch))
  }
  const saveSecret = async (id: string, name: string): Promise<void> => {
    const key = `${id}:${name}`
    const val = secretDraft[key] ?? ''
    if (!val) return
    const ok = await window.api.mcp.setSecret(id, name, val)
    setSecretFail(ok ? null : key)
    if (ok) {
      setSecretDraft((p) => ({ ...p, [key]: '' }))
      setServers(await window.api.mcp.list())
    }
  }

  return (
    <div className="settings__field" id={fieldId('mcp')}>
      <div className="caps__head">
        <span className="settings__label">MCP 服务器</span>
        <button className="caps__refresh" type="button" disabled={capsLoading} onClick={() => loadCaps(true)}>
          {capsLoading ? '读取中…' : '刷新连接状态'}
        </button>
      </div>
      <span className="settings__hint">
        连接外部工具/数据(如笔记、办公、运维)。它们的每个操作都会经确认后执行,危险/未知一律不放行;密钥加密存于本机,绝不发给页面。
        {!secure && <b style={{ color: 'var(--err)' }}> 本机不支持安全存储,暂无法保存密钥。</b>}
      </span>
      {/* 连没连得上、几个工具——同「诊断→能力总览」那份数据,只是挪到离配置本身更近的地方。
          刚打开设置、还没聊过天、也没点过「刷新」时是空的——不是没连上,是压根没现查过,
          所以这时每一行干脆不出现这截,不瞎报一个"连接失败"吓人。 */}
      <span className="settings__hint">
        点「刷新连接状态」是现查一次(控制协议,不花额度);不点的话下面看到的是最近一次探测(可能是几天前)。
      </span>

      {servers.length === 0 && <div className="mcp__empty empty-state">还没有配置 MCP 服务器。</div>}
      {servers.map((s) => {
        const editingThis = editingId === s.id
        const live = s.enabled ? liveStatus.get(s.id) : undefined
        const liveStyle = live && mcpStatusStyle(live.status)
        return (
          <div key={s.id} className={`mcp__row${editingThis ? ' is-open' : ''}`}>
            <div className="mcp__row-head">
              <label className="mcp__toggle">
                <input
                  type="checkbox"
                  checked={s.enabled}
                  onChange={async (e) => setServers(await window.api.mcp.toggle(s.id, e.target.checked))}
                />
                <span className="mcp__name">{s.name}</span>
              </label>
              <span className={`mcp__tier mcp__tier--${s.trustTier}`}>{MCP_TIERS.find((t) => t.id === s.trustTier)?.name}</span>
              {s.id.startsWith('cc:') && <span className="mcp__tier" title="从本机 Claude Code(~/.claude.json)同步进来的">同步自 CC</span>}
              {live && liveStyle && (
                <span className="mcp__live" title={live.error ? `${liveStyle.label}:${live.error}` : liveStyle.label}>
                  <span className="caps__dot" style={{ background: liveStyle.color }} />
                  {live.status === 'connected' ? (live.toolCount !== undefined ? `${live.toolCount} 个工具` : liveStyle.label) : liveStyle.label}
                </span>
              )}
              <span className="mcp__spacer" />
              <button className="mcp__edit" type="button" onClick={() => (editingThis ? closeForm() : openEdit(s))}>
                {editingThis ? '收起' : '编辑'}
              </button>
              <button className="mcp__del" type="button" data-mcp-del onClick={() => setAskDel(askDel === s.id ? null : s.id)}>
                删除
              </button>
            </div>
            {askDel === s.id && (
              <div className="mcp__add-actions" data-mcp-del-ask>
                <span className="settings__hint">
                  删掉「{s.name}」?{s.secretsSet.length ? `存着的 ${s.secretsSet.length} 个密钥会一起删掉,找不回来。` : ''}
                  {s.id.startsWith('cc:') ? '它是从 Claude Code 同步来的,下次点「从 Claude Code 同步」还会加回来;只想不用它的话关掉开关就行。' : ''}
                </span>
                <button className="btn btn--ghost" type="button" onClick={() => setAskDel(null)}>
                  取消
                </button>
                <button
                  className="btn"
                  type="button"
                  data-mcp-del-yes
                  onClick={async () => {
                    setAskDel(null)
                    if (editingId === s.id) closeForm()
                    setServers(await window.api.mcp.remove(s.id))
                  }}
                >
                  删除
                </button>
              </div>
            )}
            {editingThis ? (
              /* 原地展开(手风琴,同节点卡片"编辑/收起"那套):点「编辑」就在这条自己的卡片里
                 长出表单,不用滑到列表最下面那个共用的"新建"表单去找,改完「保存」就地收起。 */
              <div className="mcp__edit-form">
                {s.id.startsWith('cc:') && (
                  <span className="settings__hint">同步自 Claude Code 的那条,改完照样是这台机器自己的配置,和 ~/.claude.json 没关系了。</span>
                )}
                {renderFormFields()}
                <div className="mcp__add-actions">
                  <button className="btn btn--ghost" type="button" onClick={closeForm}>取消</button>
                  <button className="btn" type="button" onClick={() => void save()}>保存</button>
                </div>
              </div>
            ) : (
              <>
                {/* stdio 看命令,sse/http 看 url —— 之前不分传输类型一律显示 command,远程服务器这一行是空的,
                    等于「导入了却看不到配的什么」;查看配置的诉求里这条最实在。 */}
                <div className="mcp__cmd">{s.transport === 'stdio' ? `${s.command} ${s.args.join(' ')}`.trim() : s.url}</div>
                {s.secretEnvNames.map((n) => {
                  const key = `${s.id}:${n}`
                  const set = s.secretsSet.includes(n)
                  return (
                    <div key={n} className="mcp__secret">
                      <span className="mcp__secret-name">{n}{set ? ' ✓' : ''}</span>
                      <input
                        className="settings__input mcp__secret-input"
                        type="password"
                        placeholder={set ? '已设置(留空不改)' : '输入密钥值'}
                        value={secretDraft[key] ?? ''}
                        disabled={!secure}
                        onChange={(e) => setSecretDraft((p) => ({ ...p, [key]: e.target.value }))}
                      />
                      <button className="mcp__secret-save" type="button" disabled={!secure} onClick={() => void saveSecret(s.id, n)}>
                        保存
                      </button>
                      {secretFail === key && (
                        <span className="settings__hint settings__hint--bad" data-mcp-secret-fail>
                          没保存上:密钥文件读不出来或安全存储不可用,详见日志
                        </span>
                      )}
                    </div>
                  )
                })}
              </>
            )}
          </div>
        )
      })}

      {adding ? (
        <div className="mcp__add">
          {renderFormFields()}
          <div className="mcp__add-actions">
            <button className="btn btn--ghost" type="button" onClick={closeForm}>取消</button>
            <button className="btn" type="button" onClick={() => void save()}>添加</button>
          </div>
        </div>
      ) : (
        <div className="mcp__add-row">
          <button className="mcp__add-btn" type="button" onClick={openAdd}>+ 添加服务器</button>
          <button className="mcp__add-btn" type="button" disabled={syncing} onClick={() => void syncFromClaudeCode()}>
            {syncing ? '同步中…' : '从 Claude Code 同步'}
          </button>
        </div>
      )}

      {syncMsg && <span className="settings__hint settings__hint--accent">{syncMsg}</span>}
      <label className="mcp__flag">
        <input type="checkbox" checked={flags.opsMode} onChange={(e) => void updateFlags({ opsMode: e.target.checked })} />
        <span>运维模式(开启后才允许「运维」级工具,且仍逐次确认;默认关闭 = 一律拒绝)</span>
      </label>
    </div>
  )
}
