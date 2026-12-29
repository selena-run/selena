// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→秘书/账号/节点(Harness)——
// 节点清单 + 编辑卡(账号覆盖/git 凭据/能力矩阵/危险区)、本机会话记录迁移、colima 建节点向导。原逻辑一字未动,搬运 verbatim。
import { useCallback, useEffect, useRef, useState } from 'react'
import { fmtBytes } from '../../shared/fs'
import type { ClaudeHomeMigrationReport, ClaudeHomeStatus } from '../../shared/claude-home'
import type { Account, HarnessCaps, HarnessMutateOutcome, ProvisionResult, ProvisionStep } from '../../shared/api'
import {
  DEFAULT_HARNESS_LOCAL_PORT,
  DEFAULT_PROVISION_VM,
  HARNESS_ID_RE,
  HARNESS_VM_PORT,
  HARNESS_VM_SPEC_RANGE,
  MAX_HARNESS_NAME_LEN,
  harnessWhere,
  vmKeyOf
} from '../../shared/harness'
import type { Harness, HarnessLayer, HarnessPatch, HarnessRuntime, ProvisionVmSpec } from '../../shared/harness'
import type { NodeSdkInstall, NodeVersionReport, UpstreamReport } from '../../shared/harness-version'
import { mergeNodeLayer } from '../../shared/harness'
import { ENGINES, creatableRuntimes, ownLoginName } from '../../shared/engines'
import { engineAccountId, isOwnLogin } from '../../shared/engine-binding'
import type { McpServerView } from '../../shared/mcp'
import type { ModelConfig } from '../../shared/model-config'
import { COMPACT_WINDOW_MAX, COMPACT_WINDOW_STEP, DEFAULT_MODEL_CONFIG } from '../../shared/model-config'
import { fieldId, fmtK, rulesToText, textToRules } from './settings-shared'
import { Segmented } from './settings-controls'
import { EngineMark } from './icons/engine-marks'
import { EngineDetectRow } from './engine-detect-row'
import { EngineLoginRow } from './engine-login-row'
import { MCP_VM_REACH } from './harness-degrade'
import { NodeEnginePanel } from './node-engine-panel'

// 能力位 → 给人看的名字。顺序 = shared/harness.ts `HarnessCaps` 的声明序,别打乱(要和
// driver 声明的一一对上,读起来才和那份类型是同一张表)。
//
// ⚠️ 这张表**必须列全**(两位例外:mcpUsable 是个数不是 ✓/✗,另有一行;engineUsage 并进
//    usage 那一行,都见下面渲染处)。少列一位的后果不是"少显示一行",而是「那台节点其实给不了
//    某样东西,而这一页看起来全绿」—— 这一页存在的意义就是把降级摆出来。中间六位(文件读写/
//    Git/终端/运行/预览)正是远程节点今天最大的缺口(设计文档 §8.2 的 H7);`skills` 是
//    2026-09-02 补的(设计文档 §3.P0′)——起初 colima 执行节点恒 false
//    (远程项目的技能一个都不加载),当天晚些时候 P0′ 主体落地后两台引擎都恒 true;这一位留在
//    矩阵里不是因为还缺什么,是因为"看不看得见"和"给不给得了"是两件事,补过的位不撤。
//
// ⚠️ 最后一位 `hostExec` 和其余各位**读法相反**:那些是"给不了 = 坏消息",它是"开着 = 这台
//    节点能往你的桌面上打命令"。所以它也标 safety —— 这一行要显眼,不能混在一片绿勾里被略过。
//
// ⚠️ 第三档:**不适用**(`na`)。有些位在某类节点上不是"没做/给不了",而是**问题本身不成立** ——
//    本机节点的 `hostExec` 就是唯一一例:它的"宿主"就是它自己(见 `HarnessCaps.hostExec` 那段
//    「`location:'local'` 上这一位恒 false」)。这种位画成灰叉的后果是**读成功能缺失**:人会去
//    找那个"打开它"的开关,而那个开关对本机节点压根不存在(harness-store 那边直接拒:
//    「本机节点不需要宿主执行通道」)。所以它有自己的样子 + 一句为什么。
const HARNESS_CAP_LABELS: ReadonlyArray<{
  key: keyof HarnessCaps
  name: string
  /** 给不了这一位 = 要显眼(今天只有 perToolApproval)。 */
  safety?: boolean
  /** 读法反过来:**开着**才要显眼(今天只有 hostExec)。 */
  inverted?: boolean
  /**
   * 这一位在**这台**节点上不适用 —— 回一句"为什么不成立"(直接给人看),`false` = 照常读。
   * 判据吃整条记录而不是 `location` 一格:以后按承载/运行时分岔时不用改这里的形状。
   */
  na?: (h: Harness) => string | false
}> = [
  { key: 'resume', name: '续接历史会话' },
  { key: 'fork', name: '分叉对话' },
  { key: 'rewind', name: '回退项目文件' },
  { key: 'setModel', name: '实时换模型' },
  { key: 'setEffort', name: '实时换思考力度' },
  { key: 'setMode', name: '实时换权限模式' },
  { key: 'thinking', name: '流式思考(思考面板)' },
  // 唯一的**安全**能力:一台 harness 给不了逐工具审批,不能默默放行,要标红要求单独确认(§3 不变式)。
  { key: 'perToolApproval', name: '逐工具审批', safety: true },
  { key: 'images', name: '收发图片' },
  { key: 'usage', name: '账号用量' },
  { key: 'supportedModels', name: '可选模型清单' },
  { key: 'sideQuestion', name: '岔开问一句(侧问)' },
  { key: 'stopTask', name: '单独停一个子代理' },
  { key: 'fileRead', name: '代码面板读文件' },
  { key: 'fileWrite', name: '代码面板写文件' },
  { key: 'vcs', name: 'Git 面板' },
  { key: 'terminal', name: '终端' },
  { key: 'run', name: '运行命令' },
  { key: 'preview', name: '预览' },
  // 技能(用户自己的 skills-plugin + 她沉淀的 learned-skills)。2026-09-02 起两台引擎都恒
  // true——`mcp.ts` 的 `buildSkillsForWire()` 把内容随 `SessionConfig.skills` 过 wire 给
  // colima 执行节点,节点侧落临时目录再指给 `plugins:`(设计文档 §3.P0′)。
  { key: 'skills', name: '技能(Skill)' },
  {
    key: 'hostExec',
    name: '可请本机执行命令(宿主执行通道)',
    inverted: true,
    na: (h) => h.location === 'local' && '本机节点就跑在这台机器上 —— 没有"宿主"可请,这条通道对它不成立'
  }
]

// `harnessWhere()`(节点的运行时轴+位置轴那一行字)搬去了 `shared/harness.ts` —— B6 的工具条
// 药丸要说同一句话,抄一份的下场是同一台节点在两处读起来像两台机器。

/** 「新建节点」表单的空白初值。引擎默认取第一个可建的(今天就是 Claude Code)。 */
function blankNewEngine(): { id: string; name: string; runtime: HarnessRuntime; remote: boolean; profile: string; port: number } {
  return { id: '', name: '', runtime: creatableRuntimes()[0] ?? 'claude-code', remote: false, profile: 'default', port: 0 }
}

/** 一台新机器的本地端口:比现有那些都大一格。撞端口的症状是「连的是 B、活全在 A 上」(§3.5)。 */
function nextFreePort(harnesses: Harness[]): number {
  const used = harnesses.map((h) => h.transport?.localPort ?? 0)
  return Math.max(DEFAULT_HARNESS_LOCAL_PORT, ...used) + 1
}
/**
 * 设置→连接→节点 —— 「这台机器上有哪些执行面,每台是什么、能给什么、怎么改」。
 *
 * ⚠️ 2026-08-31:这一页从「引擎」改叫「节点」(设计文档 §10 第 8 条)——
 * 底下还是同一条 `Harness` 记录,类型名 / IPC(`window.api.harness.*`)/ 组件名一个字没动,
 * 只是用户可见的文案对齐 §8「明确不拆 Node/Engine」这句话。一条 `Harness` 记录 = 一个引擎 + 它跑在哪;
 * 同一台 VM 上可以有几条(Claude Code 一条、Codex 一条),它们共用一条隧道和一个节点进程,
 * 所以端口 / git / VM 规格是那台机器的,改一条全变(harness-store 保证)。
 *
 * 这一页是 §5.1 #3「UI 从能力矩阵读」第一处**看得见**的兑现:每台节点显示什么能力,全部来自
 * 它 driver 声明的 caps(经 window.api.harness.caps),不是写死的。
 *
 * 一格:**节点清单**(名字 / 在哪 / 默认)+ 每台一张展开的编辑卡 + 「＋新建节点」。
 *
 * ⚠️ 这里**不管项目**。「这个项目在哪台节点上跑」「它的目录在哪台机器上」搬去了顶部的项目管理区
 *    (§6)—— 那是**按项目**的事,放在一个全局设置页里,人得先在设置页选中一个"当前项目"才能
 *    改它,而当前项目本来就在屏幕最上面。原来那两格(切节点 / 登记远端项目)因此删掉了,
 *    顶部留一句指路。「登记远端项目」另有 `new-project.tsx` 那条更好的路(能列远端目录)。
 *    ⚠️ 2026-08-31 用户指出:这条原则之前没贯彻到底——卡片标题行还留着一枚「当前项目在用」
 *    的药丸(读的是 `project.list()` 现取的当前项目),是本该跟着那两格一起删掉、却漏掉的
 *    项目状态。这一页现在**彻底不取项目数据**,纯粹按节点本身的属性显示。
 */
export function HarnessSettings(): React.JSX.Element {
  const [harnesses, setHarnesses] = useState<Harness[]>([])
  const [caps, setCaps] = useState<Record<string, HarnessCaps>>({})
  // 全局那份模型配置 —— 编辑卡要显示**合并后的实际生效值**(§3.2:不显示的话,「我改了全局
  // 怎么没生效」是必然会来的一条报障)。
  const [base, setBase] = useState<ModelConfig>(DEFAULT_MODEL_CONFIG)
  const [accounts, setAccounts] = useState<Account[]>([])
  /** 只用来算「这台节点上可用的 MCP = N/M」的分母(§6.5.3/§6.6④,和项目药丸同一句话)。 */
  const [servers, setServers] = useState<McpServerView[]>([])
  const [busy, setBusy] = useState(false)
  /** 展开的那台节点(一次只开一张卡:两张卡同屏时"我在改哪台"会看错)。 */
  const [openId, setOpenId] = useState('')
  /** 上一次增删改的结果(错误照原文显示 —— 那些拒绝理由只有 main 侧知道)。 */
  const [msg, setMsg] = useState('')
  /** 删不掉时还绑在它上面的项目。给名字,不然人得一个个项目翻。 */
  const [blocked, setBlocked] = useState<Array<{ id: string; name: string }>>([])
  /** 「＋新建节点」那张表单(不展开时整块不渲染)。 */
  const [adding, setAdding] = useState(false)
  const [nw, setNw] = useState(blankNewEngine)

  const loadCaps = (hs: Harness[]): void => {
    void Promise.all(hs.map(async (h) => [h.id, await window.api.harness.caps(h.id)] as const)).then((entries) =>
      setCaps(Object.fromEntries(entries))
    )
  }
  useEffect(() => {
    void window.api.harness.list().then((hs) => {
      setHarnesses(hs)
      loadCaps(hs)
    })
    void window.api.model.status().then((s) => setBase(s.config))
    void window.api.account.list().then(setAccounts)
    void window.api.mcp.list().then(setServers)
  }, [])

  /** 增/改/删的公共收尾:表原样换成 main 回的那份(失败时它就是"一个字节都没动"的现状)。 */
  const settle = (r: HarnessMutateOutcome): boolean => {
    setHarnesses(r.harnesses)
    loadCaps(r.harnesses)
    setBlocked(r.blockedBy ?? [])
    setMsg(r.error ?? '')
    return r.ok
  }
  const update = async (id: string, patch: HarnessPatch): Promise<boolean> => {
    setBusy(true)
    try {
      return settle(await window.api.harness.update(id, patch))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (id: string): Promise<void> => {
    setBusy(true)
    try {
      if (settle(await window.api.harness.remove(id))) {
        setOpenId('')
        setMsg('删了 —— 只删了这条记录:VM 本身、那台机器上的项目文件和会话历史一个字节都没动,同一台机器上别的引擎也照常。')
      }
    } finally {
      setBusy(false)
    }
  }
  const create = async (): Promise<void> => {
    setBusy(true)
    try {
      const ok = settle(
        await window.api.harness.create({
          id: nw.id.trim(),
          name: nw.name.trim(),
          // 引擎只给已接通的那几个选(描述表的 `implemented`),给一个选了就跑不起来的选项不诚实。
          // 能不能上 VM 也看描述表(`remote`),上不了的一律就地。
          runtime: nw.runtime,
          location: remoteOk ? 'remote' : 'local',
          ...(remoteOk ? { transport: { kind: 'colima' as const, profile, localPort: port } } : {})
        })
      )
      if (ok) {
        setAdding(false)
        setOpenId(nw.id.trim())
        setNw(blankNewEngine())
        setMsg(
          remoteOk
            ? '登记好了。它只是一条记录 —— 能不能真跑,看那台 VM 在不在、上面的引擎装没装、登没登录(下面这张卡里都能查、能做)。'
            : '登记好了。'
        )
      }
    } finally {
      setBusy(false)
    }
  }

  const idOk = HARNESS_ID_RE.test(nw.id.trim())
  const runtimes = creatableRuntimes()
  const remoteOk = nw.remote && ENGINES[nw.runtime].remote
  // 填的 profile 已经有别的引擎在用:同一台机器只有一条隧道,端口就是那边的,不给另填(store 也会拒)。
  const profile = nw.profile.trim() || 'default'
  const sameMachine = remoteOk ? harnesses.find((h) => vmKeyOf(h) === `colima:${profile}`) : undefined
  const port = sameMachine?.transport?.localPort ?? (nw.port || nextFreePort(harnesses))

  return (
    <>
      <div className="settings__field" id={fieldId('harness-list')}>
        <span className="settings__label">这台机器上有哪些节点</span>
        <span className="settings__hint">
          「节点」(harness)= 真正跑 agent 回合的执行面。<b>本机 Claude Code</b> 是内建那台 —— 就地、在这台
          Mac 上,和一直以来的行为逐字节一样,删不掉(所有兜底路径都落在它身上)。远程节点把回合跑在一台
          colima VM 里:项目文件留在 VM 内部磁盘上,宿主上的文件扫描和索引碰不到它们,更省 CPU。一台 VM 上可以有
          几个引擎,各是一条;它们共用同一条隧道、同一个执行节点。
        </span>
        <span className="settings__hint settings__hint--accent">
          换某个项目的节点、看它此刻在哪台机器的哪个目录 → 在<b>顶部的项目管理区</b>(工具条上项目名旁边那颗)。
          这一页只管节点本身:名字、模型覆盖、凭证、能力、删除。
        </span>
        {harnesses.map((h) => (
          <div key={h.id} className={`harness__record${openId === h.id ? ' is-open' : ''}`}>
            {/* 标题行:图标 + 名字 + 事实药丸。图标走 `EngineMark` —— 和工具条药丸、节点浮层
                同一颗,同一台节点在三处长同一个样(§6 那条注释)。两个标记原先拼成一句
                `名字 · 新项目默认落在它上面 · 内建`,同时成立时读不断。
                ⚠️ 2026-08-31 去掉了「当前项目在用」那枚药丸:这一页是全局配置(有哪些节点、
                每台节点自己的属性),不该混进"当前项目绑的是哪台"这种项目态——那件事已经在
                顶部项目管理区答过一次,这里再答一遍就是两处真相,项目一多容易对不上。 */}
            <div className="harness__head">
              <EngineMark here={h} />
              <span className="harness__name">{h.name}</span>
              {h.isDefault && (
                <span
                  className="harness__tag harness__tag--default"
                  title="新项目落在这台上;没单独选过引擎的后台功能(助理、建议卡、分类这些)也由它的引擎跑"
                >
                  默认
                </span>
              )}
              {h.builtin && <span className="harness__tag">内建</span>}
            </div>
            <span className="harness__meta">
              {harnessWhere(h)} · id <code>{h.id}</code>
            </span>
            <div className="harness__actions">
              <button
                className="settings__btn"
                type="button"
                onClick={() => setOpenId(openId === h.id ? '' : h.id)}
              >
                {openId === h.id ? '收起' : '编辑'}
              </button>
              {!h.isDefault && (
                <button
                  className="settings__btn"
                  type="button"
                  disabled={busy}
                  onClick={() => void update(h.id, { isDefault: true })}
                >
                  设为默认
                </button>
              )}
            </div>
            {openId === h.id && (
              <HarnessCard
                h={h}
                caps={caps[h.id]}
                base={base}
                accounts={accounts}
                mcpTotal={servers.length}
                busy={busy}
                onPatch={(patch) => update(h.id, patch)}
                onDelete={() => void remove(h.id)}
              />
            )}
          </div>
        ))}
        {/* 增删改的结果统一在清单底部说一句。错误照 main 的原文显示 —— 那些拒绝理由(端口被谁占了、
            还有哪几个项目绑着)只有它看得见整张表,UI 编不出来。 */}
        {msg && <span className={`settings__hint${blocked.length > 0 ? ' settings__hint--bad' : ' settings__hint--accent'}`}>{msg}</span>}
        {blocked.length > 0 && (
          <span className="settings__hint settings__hint--bad">
            还绑着它的项目:{blocked.map((p) => p.name).join('、')} —— 在顶部项目管理区把它们迁到别的节点,再回来删。
          </span>
        )}
        <div className="harness__actions">
          {/* 「＋ 新建节点」用强调色描边(同 MCP 页那颗「＋ 添加服务器」):它是这一格里唯一一个
              **新增**动作,和每张卡上的"编辑/设为默认"不是一层。切成「算了」之后回到中性色。 */}
          <button
            className={`settings__btn${adding ? '' : ' settings__btn--accent'}`}
            type="button"
            onClick={() => setAdding(!adding)}
          >
            {adding ? '算了' : '＋ 新建节点'}
          </button>
        </div>
        {adding && (
          // 新建表单用 `.mcp__add` 那套**虚线**卡:同一页里"待提交的草稿"已经是这个形状(加 MCP
          // 服务器那格),和下面几张实线的"已存在的节点"卡一眼分得开。
          <div className="mcp__add">
            <span className="settings__label">新建一台节点</span>
            <span className="settings__hint">
              这一步<b>只登记一条记录</b>:不会去起 VM、也不会装执行节点。所以新建完的远程节点能不能真跑,
              取决于那个 colima profile 的 VM 在不在(<code>colima start -p 名字</code>)。id 之后<b>改不了</b>
              (它是项目绑定、会话键前缀和令牌分桶的键),只能删了重建 —— 起名时想一下。
            </span>
            <div className="mcp__secret">
              <span className="mcp__secret-name">id</span>
              <input
                className="settings__input mcp__secret-input"
                type="text"
                spellCheck={false}
                placeholder="colima-b"
                value={nw.id}
                onChange={(e) => setNw({ ...nw, id: e.target.value })}
              />
            </div>
            <div className="mcp__secret">
              <span className="mcp__secret-name">名字</span>
              <input
                className="settings__input mcp__secret-input"
                type="text"
                placeholder="Colima 执行节点(第二台)"
                value={nw.name}
                onChange={(e) => setNw({ ...nw, name: e.target.value })}
              />
            </div>
            {/* 只有一种可选时不画:一个只有一项的下拉是噪音。 */}
            {runtimes.length > 1 && (
              <div className="mcp__secret">
                <span className="mcp__secret-name">引擎</span>
                <select
                  className="settings__input mcp__secret-input"
                  value={nw.runtime}
                  onChange={(e) => setNw({ ...nw, runtime: e.target.value as HarnessRuntime })}
                >
                  {runtimes.map((r) => (
                    <option key={r} value={r}>
                      {ENGINES[r].label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {/* 非 Claude 引擎就地跑要靠本机装的命令行:选上就当场查一次,别等建完开会话才知道没装。
                跑在 VM 里的看 VM 上那份,建完在卡里查。 */}
            {nw.runtime !== 'claude-code' && !remoteOk && <EngineDetectRow runtime={nw.runtime} />}
            {ENGINES[nw.runtime].remote && (
              <label className="mcp__flag">
                <input type="checkbox" checked={nw.remote} onChange={(e) => setNw({ ...nw, remote: e.target.checked })} />
                <span>跑在一台 colima VM 里(不勾 = 就地跑在这台 Mac 上)</span>
              </label>
            )}
            {remoteOk && (
              <>
                <div className="mcp__secret">
                  <span className="mcp__secret-name">colima profile</span>
                  <input
                    className="settings__input mcp__secret-input"
                    type="text"
                    spellCheck={false}
                    placeholder="default"
                    value={nw.profile}
                    onChange={(e) => setNw({ ...nw, profile: e.target.value })}
                  />
                </div>
                <div className="mcp__secret">
                  <span className="mcp__secret-name">本地端口</span>
                  <input
                    className="settings__input mcp__secret-input"
                    type="number"
                    value={port}
                    disabled={sameMachine !== undefined}
                    onChange={(e) => setNw({ ...nw, port: Number(e.target.value) || 0 })}
                  />
                </div>
                {sameMachine ? (
                  <span className="settings__hint">
                    「{sameMachine.name}」也在这台 VM 上,两条共用一条隧道,端口跟它一样;git 和 VM 规格也照那台现有的来。
                  </span>
                ) : (
                  <span className="settings__hint">
                    端口是<b>宿主这一侧</b>的隧道落点,每台机器一个 —— 两台撞同一个的症状是「连的是 B,活全在
                    A 上跑」,而且不报错(健康探针打的是第一条隧道并返回 200)。撞了会被拒,不会静默。
                  </span>
                )}
              </>
            )}
            <div className="harness__actions">
              <button
                className="settings__btn settings__btn--primary"
                type="button"
                disabled={busy || !idOk || !nw.name.trim()}
                onClick={() => void create()}
              >
                登记
              </button>
              {!idOk && nw.id.trim() !== '' && (
                <span className="settings__hint settings__hint--bad">
                  id 只能是字母 / 数字 / 下划线 / 连字符,1–64 个字符(<b>不能有 <code>:</code></b> —— 它是令牌分桶的分隔符)。
                </span>
              )}
            </div>
          </div>
        )}
      </div>
      <ClaudeHomeMigrateField />
    </>
  )
}
/**
 * 「把系统 `~/.claude` 里的旧会话接过来」—— P2 配置根搬家留下的那个缺口的收尾。
 *
 * ── 为什么这一格在「节点」这一页 ────────────────────────────────────────────────
 * 它答的是**本机这台节点上「会话记录躺在哪」**,而这一页讲的就是"哪台机器跑 agent、它的记录
 * 和凭据在哪"(远程节点那几张卡里已经在说"VM 里有它自己的 `~/.claude`")。放「诊断」页更像
 * 一个修复工具,但那页的定位是**只读的现状**(见 SETTINGS_CATS 上那条注释),塞一颗会动盘的
 * 按钮进去会把那条定位破掉。
 *
 * ── 为什么必须显示目标目录的绝对路径 ────────────────────────────────────────────
 * `devProfile` 时同一颗按钮搬去的是 `<appData>/selena-dev/claude-home` —— 而人想搬进的几乎
 * 一定是正式那份。这件事渲染层判不出来(看不到 userData 路径),所以主进程把 `devProfile` 和
 * `to` 一起过桥,这里照着大声说出来。少这一句的代价是几百 MB 搬进一个调试目录。
 */
function ClaudeHomeMigrateField(): React.JSX.Element | null {
  const [st, setSt] = useState<ClaudeHomeStatus | null>(null)
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<ClaudeHomeMigrationReport | null>(null)

  const load = useCallback((): void => {
    void window.api.auth
      .claudeHomePlan()
      .then(setSt)
      .catch(() => setSt(null))
  }, [])
  useEffect(load, [load])

  // 还没问出来 / 问不出来:这一格整个不出现。它是个"有旧数据才有意义"的入口,
  // 拿不到账时给一颗按钮等于让人对着一个未知数动盘。
  if (!st) return null

  // 两个根就是同一个(没设 CLAUDE_CONFIG_DIR)⇒ 说一句就够,别给一颗什么都不干的按钮。
  if (st.sameRoot) {
    return (
      <div className="settings__field" id={fieldId('claude-home')}>
        <span className="settings__label">本机的会话记录目录</span>
        <span className="settings__hint">
          就是系统那份 <code>{st.to}</code> —— Selena 和你在终端里跑的 <code>claude</code> 共用同一棵历史树,没有分家。
        </span>
      </div>
    )
  }

  const nothing = st.files === 0
  return (
    <div className="settings__field" id={fieldId('claude-home')}>
      <span className="settings__label">本机的会话记录目录</span>
      <span className="settings__hint">
        Selena 自己那份在 <code>{st.to}</code>,你在终端里直接跑 <code>claude</code> 用的是系统那份{' '}
        <code>{st.from}</code>。历史侧栏、手机端的会话列表、助理的 episodic 索引读的<b>只有前者</b>。
      </span>
      {st.devProfile && (
        <span className="settings__hint settings__hint--bad">
          ⚠️ 这是<b>调试实例</b>(userData 走 <code>selena-dev</code>)—— 这一格现在会把东西搬进上面那个
          <code>selena-dev</code> 路径,<b>不是</b>正式 Selena 用的那个。要给正式实例接历史,去正式实例里点。
        </span>
      )}
      {nothing ? (
        <span className="settings__hint">系统那份里没有可接的旧记录 —— 不用做任何事。</span>
      ) : (
        <>
          <span className="settings__hint settings__hint--accent">
            系统那份里还躺着 <b>{st.sessions} 段</b>会话({st.files} 个文件 · {fmtBytes(st.bytes)}),Selena 读不到它们。
            这是 2026-09-02 把配置根搬进 Selena 自己目录时留下的缺口 —— 表现是历史侧栏只剩那之后新建的几段,而且不报错。
          </span>
          {/* 三项各自一行 —— 用 `settings__hint` 堆叠(这一格本来就是一叠 hint),不为三行字
              新造一个列表样式。 */}
          {st.items.map((it) => (
            <span className="settings__hint" key={it.name}>
              <code>{it.name}</code> ——{' '}
              {!it.exists ? (
                <>系统那份里没有这一项</>
              ) : (
                <>
                  {it.name === 'projects' ? `${it.sessions} 段 / ` : ''}
                  {it.files} 个文件 · {fmtBytes(it.bytes)}
                  {it.collides && <b>(目标已有同名的,会合并进去、同名一律不覆盖)</b>}
                </>
              )}
              。{it.what}
            </span>
          ))}
          <span className="settings__hint">
            <b>搬过来之后</b>:这些历史归 Selena;系统那份里对应的目录会空掉(下次你在终端里跑{' '}
            <code>claude</code> 时它会重建,但那些旧会话在终端侧就看不到了 —— 你 2026-09-03 知情后选的就是这条)。
            <b>不碰</b>你终端的配置:<code>settings*.json</code>、<code>CLAUDE.md</code>、<code>hooks/</code>、
            <code>commands/</code>、<code>skills/</code>、<code>plugins/</code> 一个字节都不动(Selena 恒{' '}
            <code>settingSources: []</code>,压根不读它们)。凭据也不在这棵树里(macOS 走 Keychain),搬家碰不到登录态。
          </span>
          <span className="settings__hint">别在终端里正跑着 <code>claude</code> 的时候点 —— 那段对话的记录会中途落到新目录里。</span>
          <div className="harness__actions">
            {armed ? (
              <>
                {/* 实心红只给**第二颗**(真正下手那颗)—— 同上面删节点那两颗的理由。 */}
                <button
                  className="settings__btn settings__btn--danger"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true)
                    setReport(null)
                    void window.api.auth
                      .claudeHomeMigrate()
                      // 搬完只重读**这一格自己的账**(`load()`)。
                      // ⚠️ 刻意**不去**顺手刷历史侧栏:那份列表由 `useHistory` 持有,而它离这里
                      //    隔着 SettingsView 十几层 props —— 为一次性的修复动作在那条链上加一个
                      //    回调,是把一个 10k 行文件的接口改宽去换一次刷新。所以改成**在报告里
                      //    说出口**(下面那句「合上再展开历史栏」):侧栏一展开就会重读
                      //    (`useHistory` 的 `historyOpen` effect),切项目也会。
                      .then((r) => {
                        setReport(r)
                        setArmed(false)
                        load()
                      })
                      .catch(() => setReport({ moved: 0, fast: 0, kept: 0, failed: 0, skipped: 0, bytes: 0, note: '没搬成 —— 主进程那侧抛了。' }))
                      .finally(() => setBusy(false))
                  }}
                >
                  {busy ? '正在搬…' : `确定,把 ${st.sessions} 段接过来`}
                </button>
                <button className="settings__btn" type="button" disabled={busy} onClick={() => setArmed(false)}>
                  算了
                </button>
              </>
            ) : (
              <button className="settings__btn" type="button" onClick={() => setArmed(true)}>
                接过来…
              </button>
            )}
          </div>
        </>
      )}
      {report && (
        <span className={`settings__hint ${report.failed > 0 || report.note ? 'settings__hint--bad' : 'settings__hint--accent'}`}>
          {report.note ??
            `搬好了:${report.moved} 个文件(${fmtBytes(report.bytes)}),其中 ${report.fast} 个是整目录一次搬完的。` +
              `${report.kept > 0 ? ` ${report.kept} 个目标侧已有同名的,没覆盖、源留在原处。` : ''}` +
              `${report.skipped > 0 ? ` ${report.skipped} 个跳过了(不是普通文件/目录,或两侧形状冲突)。` : ''}` +
              `${report.failed > 0 ? ` ⚠️ ${report.failed} 个没搬成(权限或磁盘)—— 源那份还在,可以再点一次。` : ''}` +
              ' 历史侧栏合上再展开一次就会重读(切一下项目也行)。'}
        </span>
      )}
    </div>
  )
}
/** 一格的结论:给人的那枚标记 + 那一句话 + (有的话)可以一键装到哪个版本。 */
interface CellView {
  /** 标记的色档。`bad` 给"问不出来"——**读不到绝不能画成中性**,那会让人停止检查。 */
  tone: 'ok' | 'act' | 'bad'
  /** 标记上的字。四五个字以内,扫一眼就能分出档。 */
  pill: string
  /** 正文一句话。带上两边的数 —— 人排查时要看的是数本身,不是结论。 */
  line: React.ReactNode
  /** 这一格能一键装到哪个版本。没有 = 不出按钮(没事可做,或者不是装得动的事)。 */
  target?: string
  /**
   * 这一格的下一步是**重启那个节点进程**(不是装东西)。
   *
   * 和 `target` 可以同时有:「落后」那一格按完按钮就会变成「要重启」,两颗按钮是一条流水线的
   * 两段,不是二选一。
   */
  restart?: boolean
}

/** 第一格(和控制面对得上吗)→ 画什么。判据本身在 shared,这里只负责翻译成话。 */
function nodeCell(r: NodeVersionReport): CellView {
  const v = r.verdict
  switch (v.kind) {
    case 'unknown':
      return { tone: 'bad', pill: '问不出来', line: v.why }
    case 'needs-restart':
      return {
        tone: 'act',
        pill: '要重启',
        line: (
          <>
            磁盘上已经是 <code>{v.onDisk}</code>,而这个节点进程启动时是 <code>{v.atBoot}</code> ——
            <b>装完了但没重启</b>,此刻跑着的仍然是旧代码(Node 的 require 缓存在进程里,换磁盘上的
            文件动不了它)。
          </>
        ),
        restart: true
      }
    case 'behind':
      return {
        tone: 'act',
        pill: '落后',
        line: (
          <>
            节点 <code>{v.node}</code> · 控制面 <code>{v.control}</code> —— 两棵依赖树是独立的,
            升级这边不会带上那边。
          </>
        ),
        target: v.control
      }
    case 'ahead':
      // 刻意**不给**按钮:这一格的按钮只会把节点往控制面的版本**降**,而那几乎总是错的下一步。
      // 该动的是 Selena 这边的仓库,那件事不在这张卡里。
      return {
        tone: 'act',
        pill: '比控制面新',
        line: (
          <>
            节点 <code>{v.node}</code> · 控制面 <code>{v.control}</code> —— 要对齐的是
            <b>Selena 这边</b>(在仓库里 npm install),不是把节点降回去。
          </>
        )
      }
    case 'match':
      return {
        tone: 'ok',
        pill: '对得上',
        line: (
          <>
            两边都是 <code>{v.version}</code>。
          </>
        )
      }
  }
}

/** 第二格(registry 上有没有更新的)→ 画什么。 */
function upstreamCell(r: UpstreamReport): CellView {
  const v = r.verdict
  const reg = r.upstream?.registry
  switch (v.kind) {
    case 'unknown':
      return { tone: 'bad', pill: '问不出来', line: v.why }
    case 'upgradable':
      return {
        tone: 'act',
        pill: '有新版',
        line: (
          <>
            节点 <code>{v.node}</code> · {reg ? <code>{reg}</code> : '它的 registry'} 上最新是{' '}
            <code>{v.latest}</code>。
          </>
        ),
        target: v.latest
      }
    case 'ahead':
      // 这一支看着像 bug,其实是镜像滞后。`registry` 是唯一能解释它的东西,所以必须跟着显示。
      return {
        tone: 'act',
        pill: '比 registry 还新',
        line: (
          <>
            节点 <code>{v.node}</code>,而 {reg ? <code>{reg}</code> : '它的 registry'} 上的 latest 还是{' '}
            <code>{v.latest}</code> —— <b>这个源落后了</b>,从这儿升不上去。要么等它同步,要么给那台机器
            换个 registry。
          </>
        )
      }
    case 'current':
      return {
        tone: 'ok',
        pill: '已是最新',
        line: (
          <>
            <code>{v.version}</code>,和 {reg ? <code>{reg}</code> : '它的 registry'} 上的 latest 一样。
          </>
        )
      }
  }
}

/**
 * 版本两格 + 一键升级(设计文档)。
 *
 * ── 为什么是两格,不是一格 ───────────────────────────────────────────────────
 * ① 节点 vs **控制面**:这两棵依赖树完全独立,没有任何机制让它们一致(2026-10-22 的事故:
 *    仓库 0.3.308、在跑的节点 0.3.245,装于两个月前,所有读数都"正常")。
 * ② 节点 vs **节点自己的 registry**:上游发了新版没有。
 * 两格的**下一步不同** —— ① 是"把节点对齐到我"、② 是"两边一起升",所以不许并成一句。
 *
 * ★ 自动那一趟传 `ifLive: true`:展开一张卡片不该把一台睡着的 VM 叫起来(分钟级)。
 *   人按下「检查」那颗按钮时才不传 —— 那一次他要的就是答案。
 */
function HarnessVersionPanel(props: { h: Harness; busy: boolean }): React.JSX.Element {
  const { h, busy } = props
  const [node, setNode] = useState<NodeVersionReport | null>(null)
  const [up, setUp] = useState<UpstreamReport | null>(null)
  const [checking, setChecking] = useState(false)
  const [install, setInstall] = useState<NodeSdkInstall | null>(null)
  /** 升级这条路自己的失败(连不上/被拒/节点重启过)。和 `install.error`(npm 挂了)分开存:
   *  一个是"这条请求没送到",一个是"送到了、npm 失败了",排查方向完全不同。 */
  const [installWhy, setInstallWhy] = useState('')
  /** 重启那一趟:在途 + 失败原因。和升级那两个分开 —— 它们可以先后发生,合并会互相盖掉。 */
  const [restarting, setRestarting] = useState(false)
  const [restartWhy, setRestartWhy] = useState('')

  const run = useCallback(
    async (ifLive: boolean): Promise<void> => {
      setChecking(true)
      try {
        const r = await window.api.harness.versionCheck(h.id, ifLive)
        setNode(r)
        // 第二格**必须**拿第一格的 `sdkOnDisk` 当左端(比的是节点装的 vs 节点的 registry)。
        // 读不出来时照样发:判据会据此回 unknown,而不是由这里编一个数。
        setUp(await window.api.harness.versionUpstream(h.id, r.node?.sdkOnDisk ?? null, ifLive))
      } finally {
        setChecking(false)
      }
    },
    [h.id]
  )

  // 展开就查一次(只在已经连着的时候)。远程节点之外不发 —— 本机节点没有独立的依赖树。
  useEffect(() => {
    if (h.location !== 'remote') return
    void run(true)
  }, [h.location, run])

  // 装着的时候轮进度。`state: null` 不是失败,是"节点上没这条记录了"(它重启过)——
  // 当成失败会让人去查一个不存在的错误,当成成功更糟。单独说一句。
  useEffect(() => {
    if (install?.phase !== 'installing') return
    let alive = true
    const timer = setInterval(() => {
      void window.api.harness.versionInstallStatus(h.id).then((a) => {
        if (!alive) return
        if (!a.ok) return setInstallWhy(a.why)
        if (a.state) {
          setInstall(a.state)
        } else {
          setInstall(null)
          setInstallWhy('这台节点上已经没有这次升级的记录了 —— 它重启过。点「检查」看磁盘上现在是哪个版本。')
        }
      })
    }, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [install?.phase, h.id, run])

  // 一趟升级收场(成或败)就**自己再查一遍**。
  //
  // ★ 这是整个设计的兑现点:装成功时节点的 `sdkOnDisk` 变了、`sdkAtBoot` 没变,于是第一格
  //   **自动**翻成「要重启」—— 不需要任何额外字段来通知界面"装完了还没生效"。
  //   (挂在 phase 上而不是写在轮询的回调里:起那条 IPC 本身也可能直接回一个终态,
  //    写在回调里的话那条路就悄悄不重查了。)
  useEffect(() => {
    if (!install || install.phase === 'installing') return
    void run(true)
  }, [install?.phase, install?.version, run]) // eslint-disable-line react-hooks/exhaustive-deps

  const upgrade = (version: string): void => {
    setInstallWhy('')
    void window.api.harness.versionInstall(h.id, version).then((a) => {
      if (!a.ok) return setInstallWhy(a.why)
      setInstall(a.state)
    })
  }

  /**
   * 重启那台节点上的节点进程 —— 走向导第 ⑤ 步那条**已有的**路,不是新开一条。
   *
   * ⚠️ 为什么是 `provisionNode` 而不是什么 `restart` 专用 IPC:真正让它重启的是那个 handler
   *    **在 `deployNode` 之前**调的那句 `forgetHarnessRuntime(id)` —— 它拆掉 ssh 隧道,而远端
   *    那个 node 是这条隧道的前台子进程(实测:`node selena-harness-node.cjs` 的父进程就是
   *    `sshd: <user>@pts/N`),于是收 SIGHUP 退出;`deployNode` 随后 `ensureColimaNode` 时
   *    缓存已空,只好起一个**新**进程 —— 新进程 require 的就是磁盘上那份新 SDK。
   *    `deployNode` 自己是幂等的(节点还活着就直接返回缓存),**单独调它什么都不会重启**。
   *    这一条当初写错过一次:卡上那句"去 colima 向导里重连一次"没说是哪一步,而别的步骤
   *    (①②③)都不驱逐运行时缓存,照着做等于什么也没发生。
   *
   * ⚠️ 顺带把**节点 bundle 也推了一遍**。这是好事(控制面升过之后节点那半本来就该跟着换),
   *    但它让这颗按钮比字面上的"重启"重 —— 所以文案里说的是「重推并重启」。
   */
  const restartNode = (): void => {
    setRestartWhy('')
    setRestarting(true)
    void window.api.harness
      .provisionNode(h.id)
      .then((r) => {
        // 失败时把**命令和输出**一起留下:这一步跨 ssh + npm + ws 三段,只给一句 reason
        // 根本不够查(向导里那几步也是这么显示的)。
        if (!r.ok) setRestartWhy(`${r.reason ?? '没给理由'}\n$ ${r.command}\n${r.output}`.trim())
        else void run(false) // 刚起来的那条隧道一定是活的,这里不传 ifLive 也不会多叫醒谁
      })
      .finally(() => setRestarting(false))
  }

  if (h.location !== 'remote') {
    return (
      <>
        <span className="settings__label settings__label--group harness__sec">版本</span>
        <span className="settings__hint">
          本机节点没有独立的依赖树 —— 它用的就是 Selena 自己这份,跟着 Selena 一起升。
          这两格只对远程节点有意义。
        </span>
      </>
    )
  }

  const cells: Array<{ key: string; title: string; view: CellView | null; waiting: string }> = [
    {
      key: 'node',
      title: '① 和控制面对得上吗',
      view: node ? nodeCell(node) : null,
      waiting: '读节点磁盘上的版本…'
    },
    {
      key: 'up',
      title: '② 它的 registry 上有没有更新的',
      view: up ? upstreamCell(up) : null,
      waiting: '问 registry…(要出网,一两秒)'
    }
  ]
  const installing = install?.phase === 'installing'

  return (
    <>
      <span className="settings__label settings__label--group harness__sec">版本</span>
      <span className="settings__hint">
        节点上的 <code>@anthropic-ai/claude-agent-sdk</code> 和 Selena 这边是<b>两棵独立的依赖树</b>,
        升级这边不会带上那边。两格问的不是同一件事:① 它和控制面对不对得上,② 上游有没有更新的。
      </span>
      {cells.map((c) => {
        // 先取出来再用 —— `c.view?.target` 在 onClick 那个闭包里窄不掉(回调不是同步求值的),
        // 直接写会逼出两个 `!`。一个局部常量既让类型收敛,也省得读的人去想它会不会变。
        const view = c.view
        const target = view?.target
        return (
          <div key={c.key} className="harness__step">
            <div className="harness__step-head">
              <span className="settings__label">{c.title}</span>
              {view && <span className={`harness__step-state harness__step-state--${view.tone}`}>{view.pill}</span>}
            </div>
            <span className={`settings__hint${view?.tone === 'bad' ? ' settings__hint--bad' : ''}`}>
              {view ? view.line : checking ? c.waiting : '还没查。'}
            </span>
            {(target || view?.restart) && (
              <div className="harness__actions">
                {target && (
                  <button
                    className="settings__btn"
                    type="button"
                    disabled={busy || installing || restarting}
                    onClick={() => upgrade(target)}
                  >
                    {installing ? '装着…' : `把节点升到 ${target}`}
                  </button>
                )}
                {view?.restart && (
                  <button
                    className="settings__btn"
                    type="button"
                    disabled={busy || installing || restarting}
                    onClick={restartNode}
                  >
                    {restarting ? '重推并重启着…' : '重推并重启这个节点'}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}

      {/* 原始读数。判据根本不看 `claudeBin`,但 2026-10-22 那次**只有它**能看出不对 ——
          所有版本号都正常,而那份二进制其实是 PATH 上另一个恰好同版本的。 */}
      {node?.node && (
        <span className="settings__hint">
          读数:节点磁盘 <code>{node.node.sdkOnDisk ?? '?'}</code> · 节点进程启动时{' '}
          <code>{node.node.sdkAtBoot ?? '?'}</code> · 控制面 <code>{node.control ?? '?'}</code> ·
          那边的 claude <code>{node.node.claudeVersion ?? '?'}</code>(<code>{node.node.claudeBin ?? '?'}</code>,
          来路 {node.node.binSource})
        </span>
      )}
      {node?.binWarning && <span className="settings__hint settings__hint--bad">⚠️ {node.binWarning}</span>}

      {installWhy && <span className="settings__hint settings__hint--bad">{installWhy}</span>}
      {install && (
        <span
          className={`settings__hint ${install.phase === 'failed' ? 'settings__hint--bad' : 'settings__hint--accent'}`}
        >
          {install.phase === 'installing' &&
            `正在那台节点上装 ${install.version}(npm 跑在它自己的依赖树里,几十秒到几分钟)…`}
          {install.phase === 'failed' && `升级没成:${install.error ?? '节点没给理由'}`}
          {install.phase === 'done' && (
            <>
              装好了:磁盘上现在是 <code>{install.installed ?? install.version}</code>。⚠️ 还
              <b>没生效</b> —— npm 换的是磁盘上的文件,那个节点进程仍然拿着旧的。第一格这会儿应该
              已经翻成「要重启」,那儿有按钮。
            </>
          )}
        </span>
      )}
      {restartWhy && (
        <>
          <span className="settings__hint settings__hint--bad">重启没成 —— 原始输出在下面。</span>
          {/* 复用向导那块:`.harness__provision-out` 是 styles.css 头注点名的「CLI 原始输出」
              那 8 处之一(中日韩等宽字体),这里的内容是同一种东西,不另造一个类。 */}
          <pre className="harness__provision-out">{restartWhy}</pre>
        </>
      )}

      <div className="harness__actions">
        {/* 重启在途时也禁掉:那半分钟里隧道是断的,这一趟只会拿回一句「连不上」然后把
            「要重启」那一格盖成「问不出来」—— 一个比没读数更坏的读数。 */}
        <button
          className="settings__btn"
          type="button"
          disabled={busy || checking || restarting}
          onClick={() => void run(false)}
        >
          {checking ? '查着…' : '检查'}
        </button>
      </div>
      <span className="settings__hint">
        展开这张卡时已经自动查过一次,但那一趟<b>只问已经连着的节点</b> —— 睡着的那台会报「连不上」。
        这颗按钮不一样:它会<b>把那台 VM 叫起来</b>再问(可能十几秒到几分钟)。
      </span>
      {/* ⚠️ 这句不是客套。重启 = 拆隧道,而那台机器上**在跑的每一个回合都挂在这条隧道底下**
          (实测:节点上的 claude 进程是节点进程的子进程,节点进程又是 sshd 会话的子进程)——
          连带死掉,而且**没有恢复机制**,正在等回答的那个对话就停在那儿了。人按这颗按钮之前
          有权知道这件事;只写「重启一下」等于把代价藏起来。 */}
      <span className="settings__hint">
        ⚠️ 重启会<b>掐断那台 VM 上正在跑的所有对话</b>,别的引擎的也算 —— 它们挂在同一条 ssh 隧道底下,隧道一拆
        全部退出,没有续跑。挑个没有回合在跑的时候点。
      </span>
    </>
  )
}

/**
 * 一台节点的编辑卡。四段:① 基本 ② 节点层覆盖(账号 / 压缩窗口)③ 能力矩阵(只读)④ 危险区。
 *
 * 「凭证」那一段整个删掉了(设计文档 §1.1④):令牌不再按节点分桶,
 * 换一个账号 = 换了那个账号自己的令牌,要改令牌去「模型」页的账号卡。
 *
 * `onPatch` 回 `true` = 真写进去了。父组件负责把整张表换成 main 回的那份,所以这里**不留自己的
 * 节点状态**,只留输入框草稿 —— 少一份要同步的真相。
 */
export function HarnessCard(props: {
  h: Harness
  caps: HarnessCaps | undefined
  base: ModelConfig
  accounts: Account[]
  /** 总共配了几个 MCP 服务器(所有节点共享同一份配置)——和 `c.mcpUsable` 算差就是这台节点的能力缺口。 */
  mcpTotal: number
  busy: boolean
  onPatch: (patch: HarnessPatch) => Promise<boolean>
  onDelete: () => void
}): React.JSX.Element {
  const { h, caps: c, base, accounts, mcpTotal, busy, onPatch, onDelete } = props
  const [name, setName] = useState(h.name)
  /** ○ 跟随全局 / ● 这台单独配。开的那一档**先只是展开表单** —— 填了哪一格才真的存下来。 */
  const [ovOn, setOvOn] = useState(Boolean(h.layer))
  const [ovAccountId, setOvAccountId] = useState(h.layer?.accountId ?? '')
  const [ovWin, setOvWin] = useState(h.layer?.compactWindow ?? 0)
  /** 这台节点**自己加的**那几条(不是合并后的结果——上面那行"实际生效"才是并集后的)。 */
  const [ovAllowText, setOvAllowText] = useState(rulesToText(h.layer?.permissions?.allow ?? []))
  const [ovDenyText, setOvDenyText] = useState(rulesToText(h.layer?.permissions?.deny ?? []))
  /**
   * colima 承载的两格草稿。它们**曾经只是两行只读的字** —— 而那段说明里还写着「这两样改了要
   * 重新建立连接」,等于承诺了一个界面上根本不存在的操作。改端口的唯一办法是删掉重建(或者手改
   * userData 里的 json),两条都不该是正常路径:store/IPC 一直支持 `patch.transport`,
   * `harness:update` 写完还会 `forgetHarnessRuntime` 把旧隧道丢掉,缺的从头到尾只是输入框。
   */
  const colima = h.transport?.kind === 'colima' ? h.transport : null
  const [profile, setProfile] = useState(colima?.profile ?? '')
  const [port, setPort] = useState(String(colima?.localPort ?? ''))
  /** 删除是两步的:第一颗只是把真正那颗露出来。 */
  const [armed, setArmed] = useState(false)

  // 内建本机那台的"覆盖"等于改全局却只作用于主对话,不给编辑器(下面 `h.builtin` 那条分支)。
  // 远程节点照样给:这几格随「开会话」那条消息过去(key 账号的令牌也是),见 ipc-context.ts 的 makeSession。
  const eff = mergeNodeLayer(base, h.layer)
  // 没钉账号时用**这个引擎**的全局默认账号;连那个都没有就是引擎自己的登录(空串)。
  // main 侧起引擎走的是同一个函数。
  const remote = h.location === 'remote'
  const accountLabel = (id: string): string =>
    remote && isOwnLogin(id, accounts)
      ? `VM 里自己的 ${ENGINES[h.runtime].loginService ?? ENGINES[h.runtime].label} 登录`
      : id === ''
        ? ownLoginName(h.runtime)
        : (accounts.find((a) => a.id === id)?.name ?? '(未知账号,可能被删掉了)')
  /** 本机的非 Claude 引擎:看的是这台 mac 上那个命令行装没装、登没登录。 */
  const localCli = h.runtime !== 'claude-code' && !remote
  const effAccountId = engineAccountId(h.runtime, [h.layer?.accountId], base, accounts)
  const ownLogin = isOwnLogin(effAccountId, accounts)

  // 端口这一格有一个**别人也会写**的来源:本地口被占时 `startNode` 会自己往上挪并回写记录
  // (见 `pickFreeLocalPort`)。不跟着变的话,卡片就停在那个已经不成立的旧数上 —— 正是这套改动
  // 一路在防的「界面一个数、实际另一个数」。人正在输入时 `h` 不会变(没发 patch),不会打断。
  useEffect(() => {
    if (!colima) return
    setProfile(colima.profile)
    setPort(String(colima.localPort))
  }, [colima?.profile, colima?.localPort]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 四格草稿 → 一份节点层覆盖。空 = 这一项跟随全局(`coerceHarnessLayer` 会把空对象当没有覆盖)。 */
  const saveOv = (next: { accountId?: string; win?: number; allow?: string; deny?: string }): void => {
    const accountId = (next.accountId ?? ovAccountId).trim()
    const win = next.win ?? ovWin
    const allow = textToRules(next.allow ?? ovAllowText)
    const deny = textToRules(next.deny ?? ovDenyText)
    const layer: HarnessLayer = {}
    if (accountId) layer.accountId = accountId
    if (win > 0) layer.compactWindow = win
    // 和 accountId/compactWindow 同一条规矩:两份名单都留空 = 这台没有自己的名单,字段直接不带,
    // 等价于"跟随全局"(并集语义下,不存在这个字段和存在一份空名单效果相同,但前者才配得上
    // 上面那句「留空 = 跟随全局」的提示)。`onPatch` 是整层替换,所以这里始终重建整个 `layer`。
    if (allow.length > 0 || deny.length > 0) layer.permissions = { allow, deny }
    void onPatch({ layer })
  }

  /**
   * 两格草稿 → 一份 transport。**两格必须一起送**:patch 里的 transport 是整块替换的
   * (见 `HarnessPatch.transport`),只送一格等于把另一格抹成 undefined。
   *
   * 本地不做端口去重、也不判 8790 —— 那两条闸在 store 里(`portTakenBy` / `rejectLocalPort`),
   * 它们回的是带理由的人话,由 `settle` 显示在页面顶上。这里只挡「根本不是一个端口」的输入
   * (空、非整数、越界),那种值送下去只会换回一句更笼统的错。被拒时草稿退回现状 ——
   * 输入框里留着一个没存进去的数,就是下一次「界面一个数、实际另一个数」。
   */
  const saveTransport = (next: { profile?: string; port?: string }): void => {
    if (!colima) return
    const p = (next.profile ?? profile).trim()
    const n = Number((next.port ?? port).trim())
    const rollback = (): void => {
      setProfile(colima.profile)
      setPort(String(colima.localPort))
    }
    if (!p || !Number.isInteger(n) || n < 1024 || n > 65535) return rollback()
    if (p === colima.profile && n === colima.localPort) return
    void onPatch({ transport: { kind: 'colima', profile: p, localPort: n } }).then((ok) => {
      if (!ok) rollback()
    })
  }

  return (
    <>
      {/* ── ① 基本 ───────────────────────────────────────────────────────────── */}
      <div className="mcp__secret">
        <span className="mcp__secret-name">名字</span>
        <input
          className="settings__input mcp__secret-input"
          type="text"
          value={name}
          maxLength={MAX_HARNESS_NAME_LEN}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            if (name.trim() && name.trim() !== h.name) void onPatch({ name: name.trim() })
            else setName(h.name)
          }}
        />
      </div>
      {colima && (
        <>
          <div className="mcp__secret">
            <span className="mcp__secret-name">colima profile</span>
            <input
              className="settings__input mcp__secret-input"
              type="text"
              value={profile}
              disabled={busy}
              onChange={(e) => setProfile(e.target.value)}
              onBlur={() => saveTransport({})}
            />
          </div>
          <div className="mcp__secret">
            <span className="mcp__secret-name">本地端口</span>
            <input
              className="settings__input mcp__secret-input"
              type="number"
              min={1024}
              max={65535}
              value={port}
              disabled={busy}
              onChange={(e) => setPort(e.target.value)}
              onBlur={() => saveTransport({})}
            />
          </div>
          <span className="settings__hint">
            profile 决定它找哪台 lima 实例(<code>default</code> ⇒ 实例 <code>colima</code>);端口是隧道在
            <b>这台 mac</b> 上的落点,每台 VM 一个,同一台 VM 上的几个引擎共用。改端口会重建那条隧道,
            <b>那台 VM 上所有引擎正在跑的对话都会断</b>;改 profile 只把这一条挪到另一台 VM。
          </span>
          <span className="settings__hint">
            ⛔ 端口<b>不能填 {HARNESS_VM_PORT}</b> —— 那是执行节点在 VM 里监听的口,lima 会把它自动转发到本机的
            同名端口,配上去必然连到别的节点上(症状是 <code>/health</code> 有应答、但 instanceId 对不上)。
            建议留在 {DEFAULT_HARNESS_LOCAL_PORT} 附近的高位。真被别人占了也不用手动改:起节点时会自己往上挪一个,
            并把这一格一起改过去。
          </span>
        </>
      )}

      {/* ── ② 账号 / 压缩窗口(节点层)────────────────────────────────────────── */}
      <span className="settings__label settings__label--group harness__sec">账号 / 压缩窗口</span>
      <span className="settings__hint">
        这台节点此刻实际生效的:账号 <b>{accountLabel(effAccountId)}</b> · 压缩窗口{' '}
        <b>{eff.compactWindow > 0 ? fmtK(eff.compactWindow) : '(不表态,交给引擎自己)'}</b> · 放行名单
        <b>
          {' '}
          全局 + {eff.permissions.allow.length} 条放行 / {eff.permissions.deny.length} 条禁止(并集后)
        </b>
      </span>
      {remote && (
        <span className="settings__hint">
          这几样随每段新对话送到那台 VM。选 key / 网关账号时令牌也跟着过去(只给那个引擎进程用,不写进 VM 的磁盘);
          用官方登录的话,认的是 VM 里 {ENGINES[h.runtime].label} 自己那份,这台 Mac 上登录过不算。
          在这里改完会断开这台节点上 {ENGINES[h.runtime].label} 现有的对话,别的引擎不受影响。
        </span>
      )}
      {h.builtin ? (
        <span className="settings__hint">
          本机节点<b>就是</b>全局那份配置本身,这里不给再压一层 —— 压了只会让<b>主对话</b>走覆盖、而助理 /
          简报 / 分类那几个后台会话恒走「本机节点 → 引擎的默认账号」那条链(§2.3),凭空造出一条
          「同一台机器上两套配置」的分叉。要改本机的默认账号:<b>设置 → 模型</b>。
        </span>
      ) : (
        <>
          <Segmented label="账号配置" value={ovOn ? 'own' : 'global'}>
            <button
              type="button"
              role="radio"
              aria-checked={!ovOn}
              className={`segmented__btn${!ovOn ? ' is-active' : ''}`}
              onClick={() => {
                setOvOn(false)
                setOvAccountId('')
                setOvWin(0)
                setOvAllowText('')
                setOvDenyText('')
                void onPatch({ layer: null })
              }}
            >
              跟随全局
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={ovOn}
              className={`segmented__btn${ovOn ? ' is-active' : ''}`}
              onClick={() => setOvOn(true)}
            >
              这台单独配
            </button>
          </Segmented>
          {ovOn && (
            <>
              <span className="settings__hint">
                每格<b>留空 = 这一项跟随全局</b>(上面那行显示的就是合并后的结果)。选完/填完某格即存。
              </span>
              <div className="mcp__secret">
                <span className="mcp__secret-name">账号</span>
                <select
                  className="settings__input mcp__secret-input"
                  value={ovAccountId}
                  onChange={(e) => {
                    setOvAccountId(e.target.value)
                    saveOv({ accountId: e.target.value })
                  }}
                >
                  <option value="">
                    {`跟随全局(${accountLabel(engineAccountId(h.runtime, [], base, accounts))})`}
                  </option>
                  {/* 按这台引擎能用的协议过滤(描述表);已经选上的那个哪怕协议不符也留着,
                      不然下拉显示成「跟随全局」,人会以为没配过。 */}
                  {accounts
                    .filter((a) => ENGINES[h.runtime].accountProtocols.includes(a.protocol) || a.id === ovAccountId)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
              </div>
              <div className="mcp__secret">
                <span className="mcp__secret-name">压缩窗口</span>
                <input
                  className="settings__input mcp__secret-input"
                  type="number"
                  step={COMPACT_WINDOW_STEP}
                  min={0}
                  max={COMPACT_WINDOW_MAX}
                  value={ovWin || ''}
                  placeholder={String(base.compactWindow || 0)}
                  onChange={(e) => setOvWin(Number(e.target.value) || 0)}
                  onBlur={() => saveOv({ win: ovWin })}
                />
              </div>
              <div className="mcp__secret">
                <span className="mcp__secret-name">额外放行</span>
                <textarea
                  className="settings__input mcp__secret-input"
                  rows={2}
                  placeholder="跟随全局(不额外加)"
                  value={ovAllowText}
                  onChange={(e) => setOvAllowText(e.target.value)}
                  onBlur={() => saveOv({ allow: ovAllowText })}
                />
              </div>
              <div className="mcp__secret">
                <span className="mcp__secret-name">额外禁止</span>
                <textarea
                  className="settings__input mcp__secret-input"
                  rows={2}
                  placeholder="跟随全局(不额外加)"
                  value={ovDenyText}
                  onChange={(e) => setOvDenyText(e.target.value)}
                  onBlur={() => saveOv({ deny: ovDenyText })}
                />
              </div>
              <span className="settings__hint">
                这两份是**并集**语义(§6.5.2):这里写的是「这台节点额外加的」,和全局那份名单合起来
                才是上面「此刻实际生效」那行——不是替换,下层只能往严了加,禁止永远压得过放行。
                只有这四格,是因为其余的**这条路上没人读**:另外七个模型槽位(助理 / 建议卡 / 分类…)属于
                后台小会话,它们恒在本机跑,没单独选过就跟随默认引擎(见「模型」页「各处用哪个模型」)。这个账号自己的模型名 / 服务地址 / 令牌去<b>设置 → 模型</b>的
                账号卡改 —— 改一次,所有引用它的节点自动跟上。
              </span>
            </>
          )}
        </>
      )}

      {/* ── ③ 凭证(仅节点握手令牌 / Git —— 账号令牌搬去了「模型」页,§1.1④)── */}
      {h.location === 'remote' && (
        <>
          <span className="settings__hint">
            <b>节点握手令牌</b>:控制面和 VM 里那半之间的内部密钥,首次连接时自动生成、加密存在本机
            (<code>harness-secrets.json</code>),不用管也没得填。
          </span>
          {h.runtime === 'claude-code' && ownLogin && (
            <span className="settings__hint">
              <b>Claude 登录态</b>:VM 里要<b>自己授权一次</b>(mac 那份在 Keychain 里,不是文件,也不该复制过去)。
              没授权的 VM 会在第一句话上回 <code>Not logged in · Please run /login</code>。授权走下面那个向导的
              第 ④ 步。
            </span>
          )}
          <HarnessGitCredsEditor h={h} busy={busy} onPatch={onPatch} />

          {/* ── 宿主执行通道(设计文档)—— 整个设置页里唯一一个"往回开"的开关 ── */}
          <span className="settings__label settings__label--group harness__sec">宿主执行通道</span>
          <label className="mcp__flag">
            <input
              type="checkbox"
              checked={h.hostExec === true}
              disabled={busy}
              onChange={(e) => void onPatch({ hostExec: e.target.checked })}
            />
            <span>
              允许这台节点上的 {ENGINES[h.runtime].label} 请<b>这台 Mac</b> 执行命令
            </span>
          </label>
          <span className="settings__hint">
            开了它,VM 里的节点可以请这台 Mac 把代码同步成一份<b>验证镜像</b>(<code>~/&lt;项目名&gt;-verify</code>)、
            build、然后跑一条命令 —— 用来做它那边跑不了的验证(e2e 要图形界面)。命令跑在镜像目录里,
            那是只读副本,它改不到你正在编辑的代码。
          </span>
          <span className="settings__hint settings__hint--bad">
            代价说清楚:开了这一格,<b>把活关在 VM 里</b>对这台节点的隔离收益就归零了 —— 剩下的保护只有两条:
            安全红线(sudo / 管道执行下载的脚本 / 格式化磁盘那几类直接拒),以及<b>每一次都弹、只能批"这一次"</b>
            的确认卡(没有「以后都允许」)。一台一台地开,别图省事全打开。
          </span>
        </>
      )}

      {/* ── ③.5 colima 向导 ───────────────────────────────────────────────────── */}
      {h.location === 'remote' && h.transport?.kind === 'colima' && (
        <HarnessProvision h={h} busy={busy} onPatch={onPatch} />
      )}

      {/* ── ④ 能力矩阵(只读)────────────────────────────────────────────────── */}
      <span className="settings__label settings__label--group harness__sec">它能给什么</span>
      <span className="settings__hint">
        界面上每个控制(回退、分叉、思考面板、换模型…)都<b>按这张表显隐</b>,不是写死的:一台节点声明它给不了
        某样能力,对应按钮就不出现,而不是留个点了报错的死按钮。
      </span>
      {/* mcpUsable 是个数,不是 ✓/✗,不进下面那张矩阵(硬塞的话 0 会被当成"关"画成灰叉,读起来
          像"这台节点能力不足",实际可能只是配置了 0 个服务器)。答的是**节点能力**,不是这台节点
          上有没有把某个服务器拨开 —— 那件事(项目/会话层的开关)在工具条项目药丸里(§6.6④),
          不是这张卡的事。 */}
      {c && mcpTotal > 0 && (
        <span className="settings__hint">
          {h.location === 'remote' ? 'VM 上允许用的' : '这台节点上可用的'} MCP = <b>{c.mcpUsable}/{mcpTotal}</b>
          {c.mcpUsable < mcpTotal &&
            (h.location === 'remote'
              ? '(差的是「运维(高危)」档的:在 VM 里一律不让用,「运维模式」只管这台 Mac 上的对话;开着的话,配置和密钥仍会随对话送过去)'
              : '(这个引擎用不上你自己配的 MCP,不是被谁拨关了)')}
          {h.location === 'remote' && c.mcpUsable > 0 && <> {MCP_VM_REACH}</>}
        </span>
      )}
      {c ? (
        <>
          <div className="harness__caps">
            {HARNESS_CAP_LABELS.map(({ key, name: capName, safety, inverted, na }) => {
              // 额度有两条来路:问会话要(Claude Code),或者引擎自己报(Codex)。有一条就是有。
              const on = key === 'usage' ? c.usage || c.engineUsage === true : c[key]
              // 不适用那一档先判:它既不是"给了"也不是"给不了",画成灰叉会被读成功能缺失
              // (见 HARNESS_CAP_LABELS 上那段 ⚠️)。标记用 `–`,和 ✓/✗ 一眼分得开。
              const why = na?.(h)
              if (why) {
                return (
                  <span key={key} className="harness__cap harness__cap--na" title={why}>
                    – {capName}
                  </span>
                )
              }
              // 给了 → 绿勾;给不了 → 灰叉;安全能力给不了 → 危险色(不能默默放行)。
              // `inverted` 的那一位反过来读:**开着**才是要显眼的那一面(hostExec = 这台节点能往
              // 你的桌面上打命令)。用同一个 safety 标记会把"关着"画成红的,那正好是安全状态 ——
              // 一个反过来的警示色比没有警示色更糟,它训练人忽略红色。
              const alarm = inverted ? on : safety && !on
              const cls = alarm ? 'harness__cap harness__cap--warn' : on ? 'harness__cap harness__cap--on' : 'harness__cap'
              return (
                <span key={key} className={cls}>
                  {on ? '✓' : '✗'} {capName}
                </span>
              )
            })}
          </div>
          {/* 不适用的理由**写在页面上**,不只挂 title —— 鼠标悬停才看得见的解释,等于没解释:
              人看到灰色的那一枚时得出的结论已经是"这台缺这个功能"了。每条一句,今天最多一条。 */}
          {HARNESS_CAP_LABELS.map(({ key, name: capName, na }) => {
            const why = na?.(h)
            return why ? (
              <span key={key} className="settings__hint">
                <b>– {capName}</b>:不适用,不是缺功能 —— {why}。
              </span>
            ) : null
          })}
        </>
      ) : (
        <span className="settings__hint">读取能力中…</span>
      )}

      {/* ── ④.5 版本(两格 + 一键升级)───────────────────────────────────────── */}
      {/* 两格版本比的是 Claude 的 SDK。别的引擎要看的是它自己的命令行装没装、够不够新:就地的看这台 mac,
          远程的看那台 VM(连装和登录都在那块面板里;key 跟着机器走 —— 换了 profile 就从头问,不留上一台的状态)。 */}
      {h.runtime === 'claude-code' ? (
        <HarnessVersionPanel h={h} busy={busy} />
      ) : remote ? (
        <NodeEnginePanel key={vmKeyOf(h) ?? h.id} h={h} ownLogin={ownLogin} />
      ) : (
        <EngineDetectRow runtime={h.runtime} />
      )}
      {/* 钉了 API key 账号就用不到 CLI 自己的登录,不画。 */}
      {localCli && accounts.find((a) => a.id === effAccountId)?.kind !== 'gateway' && <EngineLoginRow runtime={h.runtime} />}

      {/* ── ⑤ 危险区 ─────────────────────────────────────────────────────────── */}
      {!h.builtin && (
        // 危险区自己一块(左边一道 err 竖条):它和上面那几段"改配置"不是同一类动作,混在一片
        // 同色卡里时"删除…"读起来和"设为默认"一个分量。两步确认的形状不变,变的只是**看起来像不像**。
        <div className="harness__danger">
          <span className="settings__label">删掉这台节点</span>
          <span className="settings__hint">
            删的只是<b>这条记录</b>:VM 本身(<code>colima delete</code>)、那台机器上的项目文件、以及它上面
            的会话历史<b>一个字节都不动</b>{remote && ',同一台 VM 上别的引擎照常'}。还有项目绑在它上面、或者它是默认节点时会被拒(会告诉你是哪几个)。
          </span>
          <div className="harness__actions">
            {armed ? (
              <>
                {/* 实心红只给**第二颗**(真正下手那颗)。第一颗还只是"把它露出来",涂红等于
                    训练人无视红色 —— 和能力矩阵里 `inverted` 那条注释是同一个道理。 */}
                <button className="settings__btn settings__btn--danger" type="button" disabled={busy} onClick={onDelete}>
                  确认删除「{h.name}」
                </button>
                <button className="settings__btn" type="button" onClick={() => setArmed(false)}>
                  算了
                </button>
              </>
            ) : (
              <button className="settings__btn" type="button" onClick={() => setArmed(true)}>
                删除…
              </button>
            )}
          </div>
        </div>
      )}
    </>
  )
}
/**
 * 一台远程节点的 **git 凭据**(§3.3)。三档单选 + 两个附加格。
 *
 * 为什么三档而不是一个开关:这三条路的**失败模式完全不同**,合成一个「让 VM 能 push」的开关会
 * 让人在错的那条路上排查很久:
 *  · **agent 转发** —— 私钥文件永不离开这台 Mac,VM 里的 git 每次签名都回来问宿主的 agent。
 *    代价:那条 ssh 活着期间,VM 里**任何**够得着那个 socket 的进程都能拿你的 key 去代签(包括
 *    agent 自己跑起来的东西)。所以它**默认关**——「默认把你的 agent 转发给所有节点」不是一个
 *    可以替人做的决定。
 *  · **token** —— HTTPS + 一次性 `credential.helper`,不碰 ssh。适合只读/CI 风格的仓库访问。
 *  · **不配** —— VM 里 git 只能动本地提交,push/pull 一律认证失败。
 *
 * ★ 「算法兼容行」那一格是踩出来的(§3.3.1 坑②):VM 里是 OpenSSH 9.x,而不少公司 GitLab 还在
 *   发 `ssh-rsa`(SHA-1)签名 —— 9.x 默认**不接**,报出来的是一句看不出原因的
 *   `no mutual signature algorithm`。这一格就是往那头 `~/.ssh/selena.conf` 写行。
 *   ⛔ 里面**不该有 `IdentityFile`**:私钥不在那台机器上,指一个不存在的文件只会让 ssh 更早失败。
 */
export function HarnessGitCredsEditor(props: {
  h: Harness
  busy: boolean
  onPatch: (patch: HarnessPatch) => Promise<boolean>
}): React.JSX.Element {
  const { h, busy, onPatch } = props
  const mode = h.git?.mode ?? 'none'
  const [user, setUser] = useState(h.git?.username ?? '')
  /** 每行一条 ssh_config 指令。存的是数组,编辑用多行文本 —— 一行一条是它天然的形状。 */
  const [lines, setLines] = useState((h.git?.sshConfigLines ?? []).join('\n'))

  /** 三格拼一份 git 配置回写。`mode: 'none'` 且没有兼容行时 `coerceGit` 会把整块当"没配过"。 */
  const save = (next: { mode?: 'agent' | 'token' | 'none'; user?: string; lines?: string }): void => {
    const m = next.mode ?? mode
    const u = (next.user ?? user).trim()
    const ls = (next.lines ?? lines)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    void onPatch({ git: { mode: m, ...(u ? { username: u } : {}), ...(ls.length ? { sshConfigLines: ls } : {}) } })
  }

  return (
    <>
      <span className="settings__label settings__label--group harness__sec">git 凭据</span>
      <span className="settings__hint">
        说的是<b>那台 VM</b>:同一台 VM 上的几个引擎共用一份,在哪张卡里改都一样;改完会重连,那台 VM 上正在跑的对话都会断。
      </span>
      <Segmented label="VM 里的 git 怎么认证" value={mode}>
        {(
          [
            ['agent', '转发 ssh-agent'],
            ['token', 'HTTPS 令牌'],
            ['none', '不配']
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={mode === m}
            className={`segmented__btn${mode === m ? ' is-active' : ''}`}
            disabled={busy}
            onClick={() => save({ mode: m })}
          >
            {label}
          </button>
        ))}
      </Segmented>
      {mode === 'agent' && (
        <>
          <span className="settings__hint">
            起节点那条 ssh 会带 <code>-A</code>。私钥文件<b>永不离开这台 Mac</b> —— VM 里的 git 每次签名都回来
            问宿主的 agent。
          </span>
          <span className="settings__hint settings__hint--bad">
            代价说清楚:那条隧道活着期间,VM 里<b>任何够得着那个 socket 的进程</b>都能拿你的 key 去代签 ——
            包括 agent 自己跑起来的东西。另外 <code>-A</code> 只转发<b>已经 ssh-add 进 agent 的 key</b>:
            agent 是空的话 VM 里 git 照样失败,而那个报错长得像网络问题(向导第 ① 步会把 key 数报出来)。
          </span>
        </>
      )}
      {mode === 'token' && (
        <>
          <div className="mcp__secret">
            <span className="mcp__secret-name">用户名</span>
            <input
              className="settings__input mcp__secret-input"
              type="text"
              spellCheck={false}
              placeholder="git / 你的账号名"
              value={user}
              onChange={(e) => setUser(e.target.value)}
              onBlur={() => save({ user })}
            />
          </div>
          <span className="settings__hint">
            走 HTTPS + 一次性 <code>credential.helper</code>,不碰 ssh。令牌<b>本身不存在这里</b>:它和网关令牌
            一样只进不出,存在本机安全存储的 <code>{h.id}:git</code> 这一格里(上面「网关令牌」那条路的同一套)。
          </span>
        </>
      )}
      {mode === 'none' && (
        <span className="settings__hint">
          VM 里的 git 只能动本地提交:<code>push</code> / <code>pull</code> 一律认证失败。要跑一个能推代码的项目,
          上面挑一档。
        </span>
      )}
      <div className="mcp__secret">
        <span className="mcp__secret-name">算法兼容行</span>
        <textarea
          className="settings__input mcp__secret-input"
          rows={2}
          spellCheck={false}
          placeholder={'PubkeyAcceptedAlgorithms +ssh-rsa\nHostKeyAlgorithms +ssh-rsa'}
          value={lines}
          onChange={(e) => setLines(e.target.value)}
          onBlur={() => save({ lines })}
        />
      </div>
      <span className="settings__hint">
        每行一条 ssh_config 指令,写进那台 VM 的 <code>~/.ssh/selena.conf</code>(以 <code>Host *</code> 起头,由
        <code>~/.ssh/config</code> 的一行 <code>Include</code> 引进去;整份文件归 Selena 所有,别在那头手工加东西)。
        <b>清空这一格也会生效</b>——它会把那份文件写成空的。
      </span>
      <span className="settings__hint">
        什么时候需要:VM 里是 OpenSSH 9.x,它<b>默认不接 <code>ssh-rsa</code>(SHA-1)签名</b>,而不少公司
        自建的 Git 服务器还在发那个 —— 症状是一句看不出原因的 <code>no mutual signature algorithm</code>。
        ⛔ 别在这里写 <code>IdentityFile</code>:私钥不在那台机器上,指一个不存在的文件只会让 ssh 更早失败。
      </span>
    </>
  )
}
/**
 * 向导各步的展示元数据,编号按顺序现算。
 *
 * ⚠️ **`auth` 必须排在 `node` 前面,别再换回来。** 这个数组的顺序就是人按按钮的顺序,而
 * 两步之间是**单向硬依赖**:用 Claude 登录的那条记录,`node` 会先探 `~/.claude/.credentials.json`,
 * 探不到直接抛错(见 `colima-provision.ts` 的 `needsClaudeLogin`);而 `auth` 只是裸 ssh 跑一条
 * `claude auth login`,不碰隧道、不碰 bundle、**不要 `node` 的任何产出**。
 *
 * 2026-08-25 之前反着排,后果是向导把人按顺序领进一个必然失败的步骤,再靠一段「其实你该先跑后面
 * 那步」的提示往回捞。修法不是把提示写得更清楚,是把顺序摆对。
 *
 * 别的引擎没有 `auth` 这一步:它们的命令行由节点来装、登录命令也由节点给,得先有节点 ——
 * 那两件事在版本那一段的面板里做(node-engine-panel.tsx),向导最后只指过去。
 */
const PROVISION_STEPS: ReadonlyArray<{ step: ProvisionStep; title: string; action: string; only?: HarnessRuntime }> = [
  { step: 'tooling', title: '看看家伙齐不齐', action: '探一下' },
  { step: 'vm', title: '把这台 VM 起起来', action: 'colima start' },
  { step: 'runtime', title: '装 VM 里的运行时', action: '装 node / claude / 依赖' },
  { step: 'auth', title: 'VM 里登录 Claude', action: '开始授权', only: 'claude-code' },
  { step: 'node', title: '装执行节点', action: '推 bundle 并连上' }
]
const STEP_NO = ['①', '②', '③', '④', '⑤', '⑥']
/**
 * 「新建一台 colima 节点」向导(§3.4 / B4)—— **一步一颗按钮**。
 *
 * 为什么不做「按一下全自动跑完」:这几步失败率不低、原因五花八门(brew 没装、磁盘不够、镜像下不来、
 * VPN 掐了网、端口撞了、浏览器授权超时),而一条大命令跑到一半失败之后人只能整条重按 ——
 * 那意味着重跑一次十几分钟的拉镜像。分开之后,失败只需要重跑那一步。
 *
 * 每一步都把**真实命令**和**真实输出**摊开显示,这是这个向导最重要的设计:
 * 失败原因只存在于那些工具自己的输出里,折叠成一句「建不起来」等于把唯一的线索扔了。而人接下来
 * 要做的第一件事恰好就是「把那条命令抄进终端自己跑一遍」—— 所以命令得是能直接选中复制的一行。
 *
 * 第 ④ 步的形状是「我给你 URL,你去 mac 浏览器授权,把 code 粘回来」:那个 OAuth 回调落在
 * `platform.claude.com`(实测)⇒ VM 不需要浏览器、不需要入站端口、不需要再开一条端口转发。
 */
export function HarnessProvision(props: {
  h: Harness
  busy: boolean
  onPatch: (patch: HarnessPatch) => Promise<boolean>
}): React.JSX.Element {
  const { h, busy, onPatch } = props
  const steps = PROVISION_STEPS.filter((x) => !x.only || x.only === h.runtime)
  /** Claude 的命令行和登录在向导里做完;别的引擎的在下面那块面板里。 */
  const engineLater = h.runtime !== 'claude-code'
  const { label: engine, loginService } = ENGINES[h.runtime]
  const [open, setOpen] = useState(false)
  const [running, setRunning] = useState<ProvisionStep | ''>('')
  const [res, setRes] = useState<Partial<Record<ProvisionStep, ProvisionResult>>>({})
  /** 分钟级那一步(②)的实时输出。按步分开存 —— 混在一起时人分不出哪段是哪步的。 */
  const [live, setLive] = useState<Partial<Record<ProvisionStep, string>>>({})
  /**
   * ② 的三格。**初值读记录**(`h.vmSpec`),不是写死的 4/8/60 —— 2026-08-25 之前这里是纯组件
   * state,于是「填了 8C/32G,关掉设置再打开又变回 4/8/60」。人以为存上了,下次重跑 ② 时
   * 悄悄按默认值建了一台小 VM。
   *
   * 落盘在 onBlur(不是 onChange):`type=number` 打字过程中会经过 "1"、"12"、"" 这些中间态,
   * 每个都写一次盘 = 每个都过一遍越界校验,于是「想把 4 改成 32」在按到 3 的时候就先弹一句
   * 「CPU 给了 3 核」之类的噪声。焦点离开才是「他填完了」。
   */
  const [spec, setSpec] = useState<ProvisionVmSpec>(h.vmSpec ?? DEFAULT_PROVISION_VM)
  /**
   * 人这一轮动过那三格没有。**只用来决定第 ① 步探到真实规格时敢不敢自动填**:
   * 敢盖一个「从没被人碰过、而且记录里也没有」的初值(那是个凭空的默认值),
   * 绝不敢盖人刚刚亲手填的 —— 后者的症状是「我填了 32,探测一跑就变回 8」。
   */
  const touched = useRef(false)
  const [code, setCode] = useState('')
  /** ④a 拿到的授权地址(拿到之后这一步换成"粘 code"的形态)。 */
  const [authUrl, setAuthUrl] = useState('')

  // 订实时输出。**只收这台节点的**:两张卡同时开着向导时,不过滤就会把另一台的 colima 日志
  // 刷进这一张(而两台的输出长得一模一样,根本分不出来)。
  useEffect(() => {
    if (!open) return
    const off = window.api.harness.onProvisionLog((e) => {
      if (e.harnessId !== h.id) return
      setLive((prev) => ({ ...prev, [e.step]: `${prev[e.step] ?? ''}${e.chunk}`.slice(-8000) }))
    })
    return off
  }, [open, h.id])

  // 卡收起 / 组件卸载时把在途授权杀掉 —— 那是一条**真的 ssh 进程**在等人粘 code(5 分钟 TTL)。
  // 不杀的话,人关了卡以为取消了,而那头还挂着一个占 pty 的进程。
  useEffect(() => {
    if (open) return
    setAuthUrl('')
    void window.api.harness.provisionAuthCancel(h.id)
  }, [open, h.id])
  useEffect(() => () => void window.api.harness.provisionAuthCancel(h.id), [h.id])

  const step = async (s: ProvisionStep, run: () => Promise<ProvisionResult>): Promise<void> => {
    setRunning(s)
    setLive((prev) => ({ ...prev, [s]: '' }))
    try {
      const r = await run()
      setRes((prev) => ({ ...prev, [s]: r }))
      if (s === 'auth') setAuthUrl(r.authUrl ?? '')
      // ① 探到了这台 VM 的**真实规格**:记录里没存过、人这一轮也没动过表单时,用真值把那三格
      // 填上。不这么做的话表单显示的是一个凭空的默认值(实测这台 default 是 30G,而默认写 60),
      // 而人会以为「保持现状」—— 按下去其实是在申请一次要先 stop 的扩容。
      if (s === 'tooling' && r.tooling?.vmSpec && !h.vmSpec && !touched.current) setSpec(r.tooling.vmSpec)
    } finally {
      setRunning('')
    }
  }

  /**
   * 把三格落盘。焦点离开时调一次;和记录里已有的一样就不写(省掉一次 IPC + 一次全表重发)。
   *
   * 写失败(越界被 store 拒了)时**把格子拨回记录里那份**:留着屏幕上那个存不进去的值,
   * 人下次打开会看到它、以为存上了 —— 这正是本次要修的那个病的另一种形态。
   */
  const saveSpec = (next: ProvisionVmSpec): void => {
    const cur = h.vmSpec ?? DEFAULT_PROVISION_VM
    if (next.cpu === cur.cpu && next.memory === cur.memory && next.disk === cur.disk) return
    void onPatch({ vmSpec: next }).then((ok) => {
      if (!ok) setSpec(h.vmSpec ?? DEFAULT_PROVISION_VM)
    })
  }

  /** 这台 VM 的**真实**规格(第 ① 步读回来的)。profile 还不存在时是 undefined。 */
  const realSpec = res.tooling?.tooling?.vmSpec
  /** 表单和真实规格差在哪几项 —— 只用来说人话,别拿它当"要不要重建"的判据(那是 colima 的事)。 */
  const specDiff = realSpec
    ? ([
        ['CPU', spec.cpu, realSpec.cpu],
        ['内存', spec.memory, realSpec.memory],
        ['磁盘', spec.disk, realSpec.disk]
      ] as const)
        .filter(([, want, real]) => want !== real)
        .map(([label, want, real]) => `${label} ${real}→${want}`)
    : []

  const runStep = (s: ProvisionStep): void => {
    const api = window.api.harness
    if (s === 'tooling') void step(s, () => api.provisionTooling(h.id))
    else if (s === 'vm') void step(s, () => api.provisionVm(h.id, spec))
    else if (s === 'runtime') void step(s, () => api.provisionRuntime(h.id))
    else if (s === 'node') void step(s, () => api.provisionNode(h.id))
    else void step(s, () => api.provisionAuthStart(h.id))
  }

  const submitCode = (): void => {
    const c = code.trim()
    if (!c) return
    setCode('')
    setAuthUrl('')
    void step('auth', async () => {
      const r = await window.api.harness.provisionAuthCode(h.id, c)
      if (!r.ok) return r
      // 粘完立刻验收 —— 「粘上了」和「登上了」是两件事,而只有后者才算这台节点建完了。
      // 显示 status 那一份(它带 authStatus,是真正的闸)。
      return window.api.harness.provisionAuthStatus(h.id)
    })
  }

  if (!open) {
    return (
      <>
        <span className="settings__label settings__label--group harness__sec">建这台 VM</span>
        <span className="settings__hint">
          {steps.map((x) => x.title).join(' → ')}
          {engineLater && ` → 装 ${engine}、登录`}。<b>每步幂等、可单独重跑</b>,已经建好的节点再走一遍也没坏处(第 ① 步纯只读)。
        </span>
        <div className="harness__actions">
          <button className="settings__btn" type="button" onClick={() => setOpen(true)}>
            打开向导
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      <span className="settings__label settings__label--group harness__sec">
        建这台 VM(colima profile <code>{h.transport?.kind === 'colima' ? h.transport.profile : '?'}</code>)
      </span>
      <span className="settings__hint">
        每一步都把<b>真实命令和真实输出</b>摊在下面 —— 出问题时原因只在那些输出里,而你要做的第一件事
        大概就是把那条命令抄进终端自己跑一遍,所以它可以直接选中复制。
      </span>

      {steps.map(({ step: s, title, action }, i) => {
        const r = res[s]
        const isRunning = running === s
        const tl = r?.tooling
        return (
          <div key={s} className="harness__step">
            <div className="harness__step-head">
              <span className="settings__label">
                {STEP_NO[i]} {title}
              </span>
              {/* 成/败从「· ✓」那个和标题同色的字改成一枚有颜色的小药丸:五步排下来时,
                  "哪一步挂了"必须是扫一眼就看见的,而不是逐行去找那个符号。 */}
              {r && (
                <span className={`harness__step-state harness__step-state--${r.ok ? 'ok' : 'bad'}`}>
                  {r.ok ? '✓ 成了' : '✗ 挂了'}
                </span>
              )}
            </div>

            {/* ② 的规格三格。放在按钮上面 —— 参数是这一步的输入,不是它的结果。 */}
            {s === 'vm' && (
              <>
                <div className="mcp__secret">
                  <span className="mcp__secret-name">CPU / 内存 GiB / 磁盘 GiB</span>
                  <input
                    className="settings__input mcp__secret-input"
                    type="number"
                    min={HARNESS_VM_SPEC_RANGE.cpu.min}
                    max={HARNESS_VM_SPEC_RANGE.cpu.max}
                    disabled={busy}
                    value={spec.cpu}
                    onChange={(e) => {
                      touched.current = true
                      setSpec({ ...spec, cpu: Number(e.target.value) || 1 })
                    }}
                    onBlur={() => saveSpec(spec)}
                  />
                  <input
                    className="settings__input mcp__secret-input"
                    type="number"
                    min={HARNESS_VM_SPEC_RANGE.memory.min}
                    max={HARNESS_VM_SPEC_RANGE.memory.max}
                    disabled={busy}
                    value={spec.memory}
                    onChange={(e) => {
                      touched.current = true
                      setSpec({ ...spec, memory: Number(e.target.value) || 1 })
                    }}
                    onBlur={() => saveSpec(spec)}
                  />
                  <input
                    className="settings__input mcp__secret-input"
                    type="number"
                    min={HARNESS_VM_SPEC_RANGE.disk.min}
                    max={HARNESS_VM_SPEC_RANGE.disk.max}
                    disabled={busy}
                    value={spec.disk}
                    onChange={(e) => {
                      touched.current = true
                      setSpec({ ...spec, disk: Number(e.target.value) || 20 })
                    }}
                    onBlur={() => saveSpec(spec)}
                  />
                </div>
                {/* ★ 现状 vs 意图。真实规格来自第 ① 步的 `colima list --json`(权威在 colima ——
                    人完全可能在终端 `colima start --cpu 8` 改过,Selena 的记录不会知道)。
                    两者不一样时必须**明说**:colima 对已存在的 profile 改参数会拒绝并要求先
                    `colima stop`,人得先知道自己按下去的是一次停机变更,而不是"保持现状"。 */}
                {realSpec ? (
                  <span className={`settings__hint${specDiff.length > 0 ? ' settings__hint--accent' : ''}`}>
                    这台 VM <b>现在实际是</b> {realSpec.cpu}C / {realSpec.memory}GiB / {realSpec.disk}GiB
                    {specDiff.length === 0 ? (
                      <> —— 和上面填的一致,这一步重跑不会改动它。</>
                    ) : (
                      <>
                        {' '}
                        —— 你填的要<b>改 {specDiff.join('、')}</b>。colima 不给运行中的 profile 改这些,
                        它会让你先 <code>colima stop {h.transport?.kind === 'colima' ? h.transport.profile : ''}</code>
                        ,那句话会原样显示在下面。
                      </>
                    )}
                  </span>
                ) : (
                  <span className="settings__hint">
                    这三格<b>存在这台节点的记录里</b>(离开输入框就落盘),下次打开还是你填的这份 —— 不是每次
                    回到 {DEFAULT_PROVISION_VM.cpu}/{DEFAULT_PROVISION_VM.memory}/{DEFAULT_PROVISION_VM.disk}。
                    <b>先跑第 ① 步</b>,它会把这台 VM 现在的真实规格读回来填上(前提是这个 profile 已经存在)。
                  </span>
                )}
                <span className="settings__hint">
                  磁盘要给够:代码留在 <b>VM 内部磁盘</b>上(刻意不挂宿主目录 —— 挂载进去的文件每次打开都要绕回
                  宿主,慢得多)。已经存在的 profile 改参数,colima 会说要先
                  <code>colima stop</code>,它那句话会原样显示在下面。
                </span>
              </>
            )}

            {/* ③ 说清它装什么、以及为什么非有不可 —— 这一步是 2026-08-25 才补的,
                在它之前向导建出来的是一台空 Ubuntu,④⑤ 必然失败而且报的是看不出根因的错。 */}
            {s === 'runtime' && (
              <span className="settings__hint">
                <code>colima start</code> 建出来的是<b>一台空 Ubuntu</b>:没有 node、没有 claude、没有执行节点的
                依赖。这一步把它们装齐,并把 <b>apt 和 npm 都指到国内源</b>(node tarball 走 npmmirror 的二进制
                镜像 —— 从 nodejs.org 下在这里是分钟级起步)。每一段先探再装,<b>重跑只补没装完的那截</b>。
                apt 换源要 root,这台 VM 的登录用户没有免密提权时那一段会跳过并说明 —— 不影响后面几步。
              </span>
            )}

            <div className="harness__actions">
              {/* 这一步的主动作:实心强调色。向导每张卡里只有这一颗要按,次要色会让人找不到它。 */}
              <button
                className="settings__btn settings__btn--primary"
                type="button"
                disabled={running !== ''}
                onClick={() => runStep(s)}
              >
                {isRunning ? '正在跑…' : r ? `再跑一次(${action})` : action}
              </button>
              {s === 'vm' && isRunning && <span className="settings__hint">首次要下镜像,可能十几分钟。</span>}
              {s === 'runtime' && isRunning && (
                <span className="settings__hint">下 node + 装 ~100 个包,国内源上通常两三分钟。</span>
              )}
            </div>

            {/* 第 ① 步的结构化结论。这四格的意义各不相同,所以逐条说,不合成一句"齐了/不齐"。 */}
            {tl && (
              <>
                <span className="settings__hint">
                  colima <b>{tl.colima ?? '没装'}</b> · limactl <b>{tl.limactl ?? '没装'}</b> · docker{' '}
                  <b>{tl.docker ?? '没装'}</b>(Selena 用不到它,VM 里跑的是 node 不是容器)
                </span>
                <span className="settings__hint">
                  这个 profile 的 VM:<b>{tl.vmStatus ?? '还不存在(第 ② 步会建)'}</b>
                  {/* 规格是 `colima list --json` 顺带读回来的(同一条命令,零额外等待)。
                      显示它是因为「表单里那三格」和「这台机器实际是多少」经常不是一回事。 */}
                  {tl.vmSpec && (
                    <>
                      {' · '}
                      <b>
                        {tl.vmSpec.cpu}C / {tl.vmSpec.memory}GiB / {tl.vmSpec.disk}GiB
                      </b>
                      (真实规格,已填进第 ② 步)
                    </>
                  )}
                </span>
                <span
                  className={`settings__hint${tl.agentKeys > 0 ? '' : h.git?.mode === 'agent' ? ' settings__hint--bad' : ''}`}
                >
                  宿主 ssh-agent 里的 key:
                  <b>
                    {tl.agentKeys < 0 ? '问不出来(agent 没在跑)' : tl.agentKeys === 0 ? '一把都没有' : `${tl.agentKeys} 把`}
                  </b>
                  {tl.agentKeys <= 0 && h.git?.mode === 'agent' && (
                    <>
                      {' '}
                      —— 你上面选了「转发 ssh-agent」,而 <code>-A</code> 只转发<b>已经 ssh-add 进去的 key</b>:
                      现在这样 VM 里的 git 一定认证失败。先在终端 <code>ssh-add ~/.ssh/id_rsa</code>
                      (要输 passphrase,Selena 替不了你)。
                    </>
                  )}
                </span>
                {tl.installHint && (
                  <span className="settings__hint settings__hint--bad">
                    先自己跑一句 <code>{tl.installHint}</code> —— 它要改系统、要网络,Selena 不代跑。
                  </span>
                )}
              </>
            )}

            {/* ④ 拿到 URL 之后的形态:去浏览器 → 粘 code 回来。 */}
            {s === 'auth' && authUrl && (
              <>
                <span className="settings__hint settings__hint--accent">
                  在<b>这台 Mac 的浏览器</b>里打开下面这个地址授权,然后把它给你的 code 粘回来。
                  (回调落在 platform.claude.com,所以 VM 那头不需要浏览器、也不用再开端口。)
                </span>
                <div className="mcp__secret">
                  <button
                    className="mcp__secret-save"
                    type="button"
                    onClick={() => window.api.browser.openExternal(authUrl)}
                  >
                    去浏览器打开
                  </button>
                  <input className="settings__input mcp__secret-input" type="text" readOnly value={authUrl} />
                </div>
                <div className="mcp__secret">
                  <span className="mcp__secret-name">粘 code</span>
                  <input
                    className="settings__input mcp__secret-input"
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitCode()
                    }}
                  />
                  <button className="mcp__secret-save" type="button" disabled={!code.trim()} onClick={submitCode}>
                    提交
                  </button>
                </div>
                <span className="settings__hint">
                  那条 <code>claude auth login</code> 就挂在那儿等这一下,<b>5 分钟不粘会被杀掉</b>(不留孤儿进程)——
                  超时了就再按一次「开始授权」重来。
                </span>
              </>
            )}

            {/* ④c 的验收结论。**这是整个向导的闸**:它绿了才算这台节点建完。 */}
            {s === 'auth' && r?.authStatus && (
              <span className={`settings__hint${r.authStatus.loggedIn ? ' settings__hint--accent' : ' settings__hint--bad'}`}>
                {r.authStatus.loggedIn ? (
                  <>
                    {/* 「为什么不顺手替你验一句真话」的理由在 colima-provision.ts 的 checkAuthStatus 注释里,不在这儿铺开。 */}
                    VM 里登上了(<code>{r.authStatus.authMethod}</code>)。这台节点可以用了 —— 去顶部把某个项目切到它上面。
                  </>
                ) : (
                  <>还是没登上(authMethod {r.authStatus.authMethod})—— 再按一次「开始授权」,注意 code 要粘完整。</>
                )}
              </span>
            )}

            {r?.reason && <span className="settings__hint settings__hint--bad">{r.reason}</span>}
            {/*
              顺序摆对之后这段仍然要留:向导每步都能单独点,**跳过 ④ 直接点 ⑤** 照样撞「没凭据」。
              留着它是为了那种情况 —— 不是为了给一个「按顺序走就必然失败」的设计打补丁(那已经改掉了)。
            */}
            {s === 'node' && !engineLater && r && !r.ok && !res['auth']?.authStatus?.loggedIn && (
              <span className="settings__hint settings__hint--accent">
                提到<b>凭据 / 没登录</b>?先走第 ④ 步,再回来点这一步。
              </span>
            )}

            {s === 'node' && <span className="settings__hint">这一步会重连:那台 VM 上正在跑的对话(别的引擎的也算)都会断。</span>}

            {(r?.command || live[s] || r?.output) && (
              <pre className="harness__provision-out">
                {r?.command ? `$ ${r.command}\n\n` : ''}
                {live[s] || r?.output || ''}
              </pre>
            )}
          </div>
        )
      })}

      {engineLater && (
        <div className="harness__step">
          <div className="harness__step-head">
            <span className="settings__label">
              {STEP_NO[steps.length]} 装 {engine}、登录 {loginService ?? engine}
            </span>
          </div>
          <span className="settings__hint">
            在下面「这台 VM 上的 {engine}」那一段里做:先按「连上并检测」。选了 key / 网关账号的话不用登录。
          </span>
        </div>
      )}

      <div className="harness__actions">
        <button className="settings__btn" type="button" onClick={() => setOpen(false)}>
          收起向导
        </button>
      </div>
    </>
  )
}
