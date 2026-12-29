// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→记忆(沉淀的技能 + 长期记忆)。
// LearnedSkillsPanel 和 MemorySettings 同属 `cat === 'memory'`,不是名字相近但归属不同的
// UserSkillsPanel(那个在 mcp 分类,见 user-agents-settings.tsx)。
import { useCallback, useEffect, useState } from 'react'
import type { LearnedSkill } from '../../shared/api'
import type { MemoryItem } from '../../shared/memory'
import { MAX_INJECTED_MEMORIES, MEMORY_KIND_NAMES } from '../../shared/memory'
import { matchesPinyin } from '../../shared/pinyin'
import { fieldId } from './settings-shared'

/**
 * 沉淀的技能(procedural memory):她办完一件多步的事之后自己写下的操作手册。
 *
 * 这一节的存在意义是**把"她学到了什么"变成看得见、能改、能撤的东西** —— 一份技能会被塞进以后
 * 每次会话的技能清单,写错了会一直误导她,所以草稿必须由你点头才生效(草稿存在 pending/ 里,
 * SDK 压根发现不了;见 main/learned-skills.ts 文件头)。
 *
 * 刻意**不做**在这儿编辑正文:那是个 markdown 编辑器的活,而技能文件就在 用户数据目录/
 * learned-skills/skills/<名字>/SKILL.md —— 要改就用代码 tab 或任何编辑器打开,别在设置里再造一个。
 */
export function LearnedSkillsPanel() {
  const [items, setItems] = useState<LearnedSkill[]>([])
  const [openSlug, setOpenSlug] = useState('')

  const reload = useCallback((): void => {
    void window.api.skills.learned().then(setItems).catch(() => {})
  }, [])
  useEffect(reload, [reload])

  const pending = items.filter((s) => s.status === 'pending')
  const active = items.filter((s) => s.status === 'active')

  /**
   * 一条技能。三层内容(名字 / 一句说明 / 展开后的正文)竖着排,动作贴在名字行右边 ——
   * 原来塞在 `.butler__item`(单行、居中对齐)里,于是动作按钮浮在包裹文字的中间、说明贴着
   * 名字横着流,而展开的正文用了个**压根不存在**的 `.mcp__raw`,等于裸 `<pre>`:不换行、
   * 横向溢出整个面板。样式收在 styles.css 的 `.skill*` 一组里。
   */
  const row = (s: LearnedSkill, actions: React.ReactNode): React.ReactNode => {
    const open = openSlug === s.slug
    return (
      <li key={`${s.status}:${s.slug}`} className="skill">
        <div className="skill__head">
          {/* 整行都是展开开关 —— 只让那个小三角可点太难按了。 */}
          <button
            className="skill__name"
            type="button"
            title={open ? '收起' : '看看她写了什么'}
            aria-expanded={open}
            onClick={() => setOpenSlug((v) => (v === s.slug ? '' : s.slug))}
          >
            <span className={`skill__caret${open ? ' is-open' : ''}`} aria-hidden="true">
              ▶
            </span>
            <span className="skill__slug">{s.slug}</span>
          </button>
          <span className="skill__actions">{actions}</span>
        </div>
        <span className={`skill__desc${open ? ' is-open' : ''}`}>{s.description || '(没写说明)'}</span>
        {open && <pre className="skill__body">{s.body}</pre>}
      </li>
    )
  }

  // 一份都没有时整节不渲染 —— 这功能要她先真的沉淀过一次才有内容,空面板只是在解释一个还没
  // 发生的概念(同秘书面板那条「空了就整节不渲染」的规矩)。
  if (items.length === 0) return null

  return (
    <div className="settings__field" id={fieldId('skills')}>
      <span className="settings__label">沉淀的技能</span>
      <span className="settings__hint">
        她办完一件以后还会重来的事之后,会把那套做法和踩过的坑写成一份技能文档;下次遇到同类的事会自动读回来。
        草稿要你点「用起来」才生效。
      </span>

      {pending.length > 0 && (
        <>
          <span className="settings__label settings__label--group">刚学到的(还没生效)</span>
          <ul className="skill-list">
            {pending.map((s) =>
              row(
                s,
                <>
                  <button className="pane__header-btn" type="button" onClick={() => void window.api.skills.approve(s.slug).then(reload)}>
                    用起来
                  </button>
                  <button
                    className="butler__del butler__del--text"
                    type="button"
                    onClick={() => void window.api.skills.remove(s.slug).then(reload)}
                  >
                    不用
                  </button>
                </>
              )
            )}
          </ul>
        </>
      )}

      {active.length > 0 && (
        <>
          <span className="settings__label settings__label--group">已经在用的({active.length})</span>
          <ul className="skill-list">
            {active.map((s) =>
              row(
                s,
                <button
                  className="butler__del"
                  type="button"
                  aria-label="删除"
                  onClick={() => void window.api.skills.remove(s.slug).then(reload)}
                >
                  ×
                </button>
              )
            )}
          </ul>
        </>
      )}
    </div>
  )
}
/**
 * 记住的密钥(设计文档):密钥卡上勾了「记住」的那几个。
 * 只列名字 —— 值从来不回渲染层,这里也就没有「查看」。按名字全局生效(任何对话里引用同名
 * 密钥都会自动启用),所以必须能在这儿看见、删掉。一个都没有时整节不渲染(同上面那节)。
 */
export function RememberedSecretsPanel() {
  const [names, setNames] = useState<string[]>([])
  useEffect(() => {
    void window.api.agent.listRememberedSecrets().then(setNames).catch(() => {})
  }, [])
  if (names.length === 0) return null
  return (
    <div className="settings__field" id={fieldId('secrets')}>
      <span className="settings__label">记住的密钥</span>
      <span className="settings__hint">
        密钥卡上勾了「记住」的,加密存在这台电脑上;任何对话里用到同名密钥会直接启用。AI 只看得到名字。
      </span>
      <ul className="skill-list">
        {names.map((n) => (
          <li key={n} className="skill">
            <div className="skill__head">
              <code className="skill__slug">{n}</code>
              <span className="skill__actions">
                <button
                  className="butler__del"
                  type="button"
                  aria-label={`删除 ${n}`}
                  title="删掉存下的值(已经在用它的对话不受影响,关掉就没了)"
                  onClick={() => void window.api.agent.forgetRememberedSecret(n).then(setNames)}
                >
                  ×
                </button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * 记忆(设置→记忆):她长期记住的事实/偏好,注入之后**新开**的每个会话的系统提示
 * (main/agent.ts 的 systemAppend + butler-session.ts)。
 *
 * **自取数据(Pattern B)**:权威状态在 main 的 sidecar(userData/memory.json),不再走 App 的
 * state blob —— 因为写入端现在有三个(用户在这儿、她的 `remember` 工具、以后的技能沉淀),而那个
 * blob 只有渲染层能写、还会整块覆写(main 写进去会被抹掉;同 tasks/butler 用 sidecar 的理由)。
 *
 * 这个面板是**唯一能硬删**的地方:她的 `forget` 只归档,所以她的每个动作都可逆。
 */
/** 一次最多渲染多少条记忆行。一万个 <li> 没有虚拟化就是卡;超出的靠搜索找。 */
const RENDER_CAP = 60

export function MemorySettings() {
  const [items, setItems] = useState<MemoryItem[]>([])
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)

  useEffect(() => {
    let alive = true
    window.api.memory.list().then((m) => alive && setItems(m)).catch(() => {})
    const off = window.api.memory.onChange((m) => setItems(m))
    return () => {
      alive = false
      off()
    }
  }, [])

  const add = (): void => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    void window.api.memory.add(text)
  }

  // 上限是一万条,所以**不能全渲染**(一万个 <li> 没有虚拟化就是卡)。搜索 + 限渲染。
  const q = query.trim().toLowerCase()
  // 拼音兜底(见 shared/pinyin.ts)——记忆正文几乎全是中文,打 `hy` 找「会议」那几条。
  // ⚠️ 只有**人手打**的这处加拼音。`recall` 工具那侧(main/memory-view.ts 的 searchMemories)
  //    刻意不加:那是她自己在检索,模型打的是中文词、不会打拼音,加了只是让她把不相干的记忆
  //    捞回来喂进对话。
  const match = (m: MemoryItem): boolean => !q || m.text.toLowerCase().includes(q) || matchesPinyin(m.text, q)
  const active = items.filter((m) => m.status === 'active' && match(m))
  const pending = items.filter((m) => m.status === 'pending' && match(m))
  const archived = items.filter((m) => m.status === 'archived' && match(m))
  const activeAll = items.filter((m) => m.status === 'active').length
  // 生效但带不进对话的条数(只报最常见的 global 那一档;项目/秘书作用域各自另算)。
  const globalLive = items.filter((m) => m.status === 'active' && m.scope === 'global')
  const overflow = Math.max(0, globalLive.length - MAX_INJECTED_MEMORIES)
  const pinned = globalLive.filter((m) => m.pinned).length

  const row = (m: MemoryItem, actions: React.ReactNode): React.ReactNode => (
    <li key={m.id} className="butler__item">
      {/* 常驻 = 永远带进对话。放在最前面是因为它是这一行里**你唯一能主动施加影响**的地方。 */}
      {m.status === 'active' && (
        <button
          className={`mem__pin${m.pinned ? ' is-on' : ''}`}
          type="button"
          title={m.pinned ? '常驻中:永远带进对话。点一下取消' : '设为常驻:永远带进对话,不参与名额轮换'}
          // 开/关由 aria-pressed 报,名字就固定一个 —— 跟着状态换名字读屏会念成两颗按钮。
          aria-label="常驻"
          aria-pressed={m.pinned ? 'true' : 'false'}
          onClick={() => void window.api.memory.pin(m.id, !m.pinned)}
        >
          📌
        </button>
      )}
      <span className="butler__text">
        {m.text}
        {/* ⚠️ 必须有左间距:正文和元信息是两个相邻的 inline 元素,长文本恰好换行时看着像有间隔,
            短文本就会粘成「我叫 Ada习惯做法」(用户截图)。`nowrap` 让这一小串不被拆断。 */}
        <span className="settings__hint mem__meta">
          {MEMORY_KIND_NAMES[m.kind]}
          {m.scope === 'butler' ? ' · 只助理知道' : m.scope.startsWith('project:') ? ' · 仅此项目' : ''}
          {/* 「你说的」= 你在这儿手打的,或你让她记的;「她推断的」= 她自己从对话里悟出来的
              (那类必然经过你在秘书面板点「记下」)。回头审一条可疑记忆时,要分的就是这两者。 */}
          {m.source === 'user' ? ' · 你说的' : ' · 她推断的'}
          {m.expiresAt ? ` · ${new Date(m.expiresAt).toLocaleDateString()} 前有效` : ''}
        </span>
      </span>
      {actions}
    </li>
  )

  return (
    <div className="settings__field" id={fieldId('memory')}>
      <span className="settings__label">记忆(AI 会记住)</span>
      <span className="settings__hint">
        长期有效的偏好/事实(例如「我叫 Ada」「前端项目统一用 pnpm」)。对之后新开的对话生效 ——
        她自己也会往这里记,推断来的那些会先问过你。
      </span>
      {/* 注入上限是硬墙:超出的记忆对模型零影响,而它们在这个列表里和生效的长得一模一样。
          不把这个数字说出来,用户会以为"我记了 200 条她都知道"。 */}
      {overflow > 0 && (
        <span className="settings__hint settings__hint--accent">
          一次最多带 {MAX_INJECTED_MEMORIES} 条进对话,你现在有 {globalLive.length} 条生效 ——
          带上的是「常驻({pinned} 条)+ 最近用到的 + 最近记的」,其余 {overflow} 条这次带不上,但她可以现查。
          想让某条永远带上,点它的 📌。
        </span>
      )}

      {/* 「添加 + 搜索」这两样操作时一直要用,所以它们**粘在滚动区顶上**(见 styles.css
          `.mem__head`)—— 而不是让这一块自己开一个内层滚动条:这一页下面还有「沉淀的技能」,
          两块抢高度时被压扁的那块会把内容画到另一块身上(用户 2026-08-06 的截图)。
          说明文字不粘 —— 它读一遍就够了,粘住只是白占滚动区顶上一百多像素。 */}
      <div className="mem__head">
        <div className="butler__addrow">
          <input
            className="settings__input butler__input"
            placeholder="让 AI 记住一条,回车添加"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') add()
            }}
          />
          <button className="pane__header-btn" type="button" onClick={add}>
            添加
          </button>
        </div>

        {/* 一万条不可能全渲染,也不可能全看完 —— 搜索是这个规模下唯一有用的入口。
            排在「添加」**之后**:添加是这个面板的主操作,搜索是在已有条目里找。 */}
        {activeAll > 12 && (
          <input
            className="settings__input"
            placeholder={`在 ${activeAll} 条记忆里搜…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
      </div>

      <div className="mem__body">
      {/* 她推断出来、还等着过目的 —— 这些**还没生效**。秘书面板里也有同一批,两处都能点。 */}
      {pending.length > 0 && (
        <>
          <span className="settings__label settings__label--group">她想记住的(还没生效)</span>
          <ul className="butler__list butler__list--mem">
            {pending.map((m) =>
              row(
                m,
                <span className="butler__proposal-actions">
                  <button className="pane__header-btn" type="button" onClick={() => void window.api.memory.approve(m.id)}>
                    记下
                  </button>
                  <button className="butler__del butler__del--text" type="button" onClick={() => void window.api.memory.remove(m.id)}>
                    不用
                  </button>
                </span>
              )
            )}
          </ul>
        </>
      )}

      <ul className="butler__list butler__list--mem">
        {active.slice(0, RENDER_CAP).map((m) =>
          row(
            m,
            <button className="butler__del" type="button" aria-label="删除" onClick={() => void window.api.memory.remove(m.id)}>
              ×
            </button>
          )
        )}
        {active.length === 0 && <li className="mcp__empty empty-state">{q ? '没有匹配的记忆。' : '暂无记忆。'}</li>}
        {active.length > RENDER_CAP && (
          <li className="mcp__empty empty-state">还有 {active.length - RENDER_CAP} 条 —— 用上面的搜索框找。</li>
        )}
      </ul>

      {/* 归档的(她的 forget 走到这里)。默认收起 —— 平时没人关心,但"她为什么忘了"要查得到。 */}
      {archived.length > 0 && (
        <>
          {/* `.butler__del--text` 只设了字号 —— 不带 `.butler__del` 的裸 <button> 会挂上浏览器
              默认外框。纯文字折叠开关走 `.settings__disclose`。 */}
          <button className="settings__disclose" type="button" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? '收起' : `已经不记着的(${archived.length})`}
          </button>
          {showArchived && (
            <ul className="butler__list butler__list--mem">
              {archived.slice(0, RENDER_CAP).map((m) =>
                row(
                  m,
                  <span className="butler__proposal-actions">
                    <button className="pane__header-btn" type="button" onClick={() => void window.api.memory.approve(m.id)}>
                      重新记住
                    </button>
                    <button className="butler__del" type="button" aria-label="彻底删除" onClick={() => void window.api.memory.remove(m.id)}>
                      ×
                    </button>
                  </span>
                )
              )}
            </ul>
          )}
        </>
      )}
      </div>
    </div>
  )
}
