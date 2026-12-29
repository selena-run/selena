// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→秘书(挂饰吊法/落法外观 + 人设/权限档/后台任务)。
import { useEffect, useRef, useState } from 'react'
import { prefersStill } from './motion'
import { Segmented } from './settings-controls'
import { fieldId, fmtWhen, rulesToText, textToRules } from './settings-shared'
import { ButlerChipPins } from './butler-chip-pins'
import { Avatar, AvatarPresetGlyph, AVATAR_PRESET_LABELS } from './butler-avatar'
import { ButlerVine } from './butler-hanger'
import { runVinePhysics } from './butler-vine-physics'
import type { HangerAnim, HangerChoice, HangerStyle, VineParams } from '../../shared/store'
import { DEFAULT_VINE, VINE_LIMITS } from '../../shared/store'
import type { EpisodicRetention, EpisodicState } from '../../shared/api'
import type {
  AttentionOptions,
  AvatarRef,
  ButlerPermissions,
  JobView,
  Profile
} from '../../shared/butler'
import {
  ATTENTION_MAX_IDLE_H,
  ATTENTION_MAX_AUTOHIDE_SEC,
  ATTENTION_MAX_LEAD,
  AVATAR_PRESETS,
  BUTLER_PERM_LEVELS,
  DEFAULT_ATTENTION_OPTIONS,
  DEFAULT_BUTLER_PERMISSIONS,
  DEFAULT_PERSONA,
  DEFAULT_PROFILE,
  JOB_LOCAL_IDLE,
  JOB_MEMORY_INDEX,
  JOB_RULES,
  MAX_AVATAR_LIBRARY
} from '../../shared/butler'
import type { RuleState, ScheduleRule } from '../../shared/rules'
import { describeRule } from '../../shared/rules'

/** 吊法三选一 / 落法二选一。改完即时生效(根元素上的 data 属性一换,CSS 就跟着换),
 *  不用重开面板 —— 所以这里没有「预览」按钮:把秘书面板开着改,当场就看得见。 */
/**
 * 历史索引清理策略的两组档位(设置→秘书→「把新对话并进历史索引」下面)。
 *
 * 为什么是下拉而不是数字框:这两个值填错的代价不对称 —— 填小了会**真的删掉**搜得到的历史,
 * 而且删了就回不来(得等它重新索引,体积那条还会被水位挡着)。给几档想得清楚的选项,
 * 比给一个能手滑输成 3 的输入框安全。
 *
 * 90 天那档和 `episodic.ts` 的扫描窗口对齐,所以标了「推荐」。
 */
const RETAIN_CHOICES: { days: number; label: string }[] = [
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天(推荐)' },
  { days: 180, label: '半年' },
  { days: 365, label: '一年' },
  { days: 0, label: '永久保留' }
]
const SIZE_CHOICES: { mb: number; label: string }[] = [
  { mb: 512, label: '512 MB' },
  { mb: 1024, label: '1 GB(推荐)' },
  { mb: 2048, label: '2 GB' },
  { mb: 4096, label: '4 GB' },
  { mb: 0, label: '不限' }
]

/** 字节数读成人话。1024 进制 —— 这些数来自 SQLite 的页账,和磁盘工具对得上才不招疑。 */
function mb(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const HANGER_STYLE_OPTIONS: { id: HangerStyle; name: string; hint: string }[] = [
  { id: 'k1', name: '单孔单结', hint: '面板顶边钻一个孔,绳子穿过去、孔下打一个结' },
  { id: 'k3', name: '双孔穿绳', hint: '两个孔,绳子岔成两股各穿一个,一孔一结' },
  { id: 'v3', name: '青藤铺满', hint: '不打孔;藤沿顶边铺满,再从两侧垂下(右边重些才配平)' }
]
const HANGER_ANIM_OPTIONS: { id: HangerAnim; name: string; hint: string }[] = [
  { id: 'bounce', name: '弹落', hint: '落过头一点再收回来,绳子跟着被拉长 —— 有分量' },
  { id: 'sway', name: '摆落', hint: '落到位之后像招牌一样左右摆两下,幅度逐次减半' }
]

/** 11 条滑杆。**范围不写在这儿** —— 取 shared/store 的 VINE_LIMITS,和主进程落盘时
 *  夹取用的是同一份;两处各写一遍的话,总有一天能拖出主进程不收的值,存了个寂寞。 */
const VINE_SLIDERS: { key: keyof VineParams; name: string; hint: string; step: number; digits: number; group: string }[] = [
  { key: 'c', name: '藤的硬度 c', hint: '波速。越低越软、晃得越慢(基频 ≈ c/4L)', step: 25, digits: 0, group: '横向主藤 · 拱起' },
  { key: 'g', name: '阻尼 γ', hint: '越大收得越快,拖泥带水就调高它', step: 0.1, digits: 1, group: '横向主藤 · 拱起' },
  { key: 'k', name: '惯性响应 K', hint: '藤有多"沉"。拱起的幅度主要归它管', step: 0.05, digits: 2, group: '横向主藤 · 拱起' },
  { key: 'lay', name: '下层次藤跟随', hint: '顶篷是好几层藤叠的;下层受力比主藤小多少', step: 0.02, digits: 2, group: '横向主藤 · 拱起' },
  { key: 'cv', name: '波速 cv', hint: '定鞭梢的滞后:末端慢多久 ≈ 藤长/cv', step: 10, digits: 0, group: '两侧垂藤 · 舞动' },
  { key: 'gv', name: '阻尼 γv', hint: '垂藤多久停下来', step: 0.1, digits: 1, group: '两侧垂藤 · 舞动' },
  { key: 'whip', name: '甩动强度', hint: '面板上下动 → 藤自身的偏角把它折成横向甩动', step: 0.05, digits: 2, group: '两侧垂藤 · 舞动' },
  { key: 'tip', name: '鞭梢(末端放大)', hint: '末端比根部夸张多少', step: 0.05, digits: 2, group: '两侧垂藤 · 舞动' },
  { key: 'kv', name: '纵向抻长', hint: '末端跟不上根部,藤被抻长再回弹', step: 0.05, digits: 2, group: '两侧垂藤 · 舞动' },
  { key: 'leafAmp', name: '幅度', hint: '叶子自己的颤动有多大', step: 0.05, digits: 2, group: '叶片 · 颤动' },
  { key: 'leafHz', name: '频率 Hz', hint: '颤多快', step: 0.5, digits: 1, group: '叶片 · 颤动' },
]

/**
 * 调参舞台 —— 把顶篷按真实几何缩一台在设置里,改哪一根滑杆就当场重播一次。
 *
 * 为什么非要一台:秘书面板一开设置就让位(is-hidden),真面板此刻根本看不见,
 * 调完得关掉设置才知道调成什么样 —— 来回七八趟。
 *
 * 舞台和真面板共用同一套东西,所以看到的就是最终效果:
 *   · 顶篷是**同一份** SVG(ButlerVine 的 lab 模式)
 *   · 刚体那份入场动画直接套 CSS 里的 bh-bounce-panel / bh-sway-panel
 *   · 形变那份走同一个 runVinePhysics
 * 唯一的差别是舞台窄一点 —— 物理按 canopy 的实际宽度换算(见 runVinePhysics 里的 scale),
 * 所以窄了也不会失真。
 */
/** scene 的 1:1 宽度 —— 必须和 styles.css 里 `--vlab-w`(420 + --vlab-pad × 2)对上。 */
const VLAB_SCENE_W = 488
/** 右边滑杆那栏至少要留这么宽,不然「甩动强度」这种名字会被挤到换行 */
const VLAB_CTRL_MIN = 236
const VLAB_GAP = 14

export function VineLab({ anim, vine, onVine }: { anim: HangerAnim; vine: VineParams; onVine: (v: VineParams) => void }) {
  const canopyRef = useRef<SVGSVGElement | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  /**
   * 舞台缩放比由 JS 量 —— 左右两栏要**永远**是左右,不能一窄就折成上下。
   *
   * 为什么不能纯 CSS:`scale()` 只吃无量纲数,`scale(calc(100cqw / 488))` 里那一坨算出来
   * 仍是长度,整条声明会被静默丢弃、scale 停在 1(488 宽的 scene 塞进 250 宽的舞台,垂藤全
   * 裁掉)。而写死一个比例又会让「舞台 + 滑杆」的总宽超过设置面板 —— flex-wrap 一换行
   * 就成了上下布局。所以只能量了再算。
   */
  const [scale, setScale] = useState(0.6)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = (): void => {
      const avail = el.clientWidth - VLAB_CTRL_MIN - VLAB_GAP
      // 上限 0.78:再大就比真面板还大了,读起来别扭;下限 0.32:再小藤就糊成一团
      setScale(Math.max(0.32, Math.min(0.78, avail / VLAB_SCENE_W)))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // 每次重播换一个 key:整台重新挂载 ⇒ CSS 入场动画自动从头跑,物理也跟着重开一台。
  // 比手动 removeAttribute('style') + reflow 那套可靠得多。
  const [runId, setRunId] = useState(0)
  const replay = (): void => setRunId((n) => n + 1)

  // 拖滑杆时别每一帧都重播(动画会一直从头开、看着像卡住);松手后 260ms 再播一次
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const set = (key: keyof VineParams, v: number): void => {
    onVine({ ...vine, [key]: v })
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(replay, 260)
  }
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  useEffect(() => {
    const canopy = canopyRef.current
    if (!canopy) return
    if (prefersStill()) return
    // 舞台是真实布局的 1:1 复制(scene 固定 420 宽,靠 transform 整体缩放),所以悬挂点
    // 直接用真值 301。transform 不改 clientWidth,物理量到的还是 420 —— 缩放对它透明。
    return runVinePhysics(canopy, anim, LAB_HANG, LAB_GAP, vine)
    // 只认 runId:参数改了要等重播才生效(set() 里有 260ms 防抖),
    // 不然拖滑杆会在动画中途换一套系数 —— 波已经积起来了,换系数只会把它打断
  }, [runId])

  const groups = [...new Set(VINE_SLIDERS.map((s) => s.group))]
  return (
    <div className="vinelab" ref={wrapRef} style={{ '--vlab-s': scale } as React.CSSProperties}>
      {/* 左:舞台。stage 只管可视窗口,scene 才是那份 1:1 的真实布局(420×480),
          整体 scale 到容器宽 —— 所以按钮/面板/藤三者的相对位置和真的一模一样。 */}
      <div className="vinelab__preview">
        <div className="vinelab__stage">
          <div className="vinelab__scene" key={runId} data-anim={anim}>
            {/* 标题栏那一条 + 秘书按钮的头像圆(18×18,底边 41.5)—— 绕头像那株藤就贴着它 */}
            <span className="vinelab__tbar" />
            <span className="vinelab__face" />
            {/* 面板只要个轮廓 + 骨架:真内容会把注意力从藤上抢走,而这台是用来看藤的。
                但轮廓不能省 —— 藤是「吊在面板上」的,没有面板就读不出它在吊什么。 */}
            <div className="vinelab__panel">
              <div className="vinelab__sk-head">
                <span className="vinelab__sk-avatar" />
                <span className="vinelab__sk-id">
                  <i style={{ width: 72 }} />
                  <i style={{ width: 108, height: 7, opacity: 0.65 }} />
                </span>
              </div>
              <span className="vinelab__sk-line" style={{ width: '76%', height: 11 }} />
              <span className="vinelab__sk-line" style={{ width: '52%' }} />
              <div className="vinelab__sk-chips">
                <i style={{ width: 74 }} />
                <i style={{ width: 96 }} />
                <i style={{ width: 68 }} />
              </div>
              <div className="vinelab__sk-rows">
                <i />
                <i style={{ width: '86%' }} />
                <i style={{ width: '92%' }} />
                <i style={{ width: '78%' }} />
              </div>
              <span className="vinelab__sk-input" />
            </div>
            <ButlerVine style="v3" open lab svgRef={canopyRef} />
          </div>
        </div>
        <div className="vinelab__bar">
          <button type="button" className="vinelab__play" onClick={replay}>
            ▶ 再落一次
          </button>
          <button type="button" className="vinelab__reset" onClick={() => { onVine(DEFAULT_VINE); replay() }}>
            恢复默认
          </button>
        </div>
      </div>
      {/* 右:滑杆 */}
      <div className="vinelab__ctrls">
        {groups.map((g) => (
          <div key={g} className="vinelab__group">
            <span className="settings__sublabel">{g}</span>
            {VINE_SLIDERS.filter((s) => s.group === g).map((s) => (
              <label key={s.key} className="vinelab__slider" title={s.hint}>
                <span className="vinelab__sname">{s.name}</span>
                <span className="vinelab__sval">{vine[s.key].toFixed(s.digits)}</span>
                <input
                  type="range"
                  min={VINE_LIMITS[s.key][0]}
                  max={VINE_LIMITS[s.key][1]}
                  step={s.step}
                  value={vine[s.key]}
                  aria-label={s.name}
                  onChange={(e) => set(s.key, Number(e.target.value))}
                />
              </label>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

/** 舞台用的是真几何,不是"看着差不多"的近似 —— 形变幅度和这两个数直接相关,缩了就不像。
 *  16.5 = 面板顶 58 − 按钮底 41.5(那道缝);301 = 悬挂点在面板自己坐标系里的 x。
 *  ⚠️ 和 styles.css 的 `.vinelab__scene` 里那几个变量是同一组数,改要一起改。 */
const LAB_GAP = 16.5
const LAB_HANG = 301

export function HangerSettings({
  hanger,
  onHanger
}: {
  hanger: HangerChoice
  onHanger: (v: HangerChoice) => void
}) {
  return (
    <div className="settings__field" id={fieldId('hanger')}>
      <span className="settings__label">吊挂装饰</span>
      <span className="settings__hint">
        助理面板是「吊」在标题栏那颗头像按钮下面的 —— 这里选怎么吊、以及它落下来的动作。
        开着面板改,当场就能看见。
      </span>
      <span className="settings__sublabel">怎么吊</span>
      <Segmented label="吊挂装饰的吊法" value={hanger.style}>
        {HANGER_STYLE_OPTIONS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={hanger.style === o.id}
            title={o.hint}
            className={`segmented__btn${hanger.style === o.id ? ' is-active' : ''}`}
            onClick={() => onHanger({ ...hanger, style: o.id })}
          >
            {o.name}
          </button>
        ))}
      </Segmented>
      <span className="settings__hint">
        {HANGER_STYLE_OPTIONS.find((o) => o.id === hanger.style)?.hint}
      </span>
      <span className="settings__sublabel">怎么落下来</span>
      <Segmented label="助理面板出现时的动作" value={hanger.anim}>
        {HANGER_ANIM_OPTIONS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={hanger.anim === o.id}
            title={o.hint}
            className={`segmented__btn${hanger.anim === o.id ? ' is-active' : ''}`}
            onClick={() => onHanger({ ...hanger, anim: o.id })}
          >
            {o.name}
          </button>
        ))}
      </Segmented>
      <span className="settings__hint">
        {HANGER_ANIM_OPTIONS.find((o) => o.id === hanger.anim)?.hint}
      </span>
      {/* 藤的物理只有青藤那版用得上 —— 绳子是纯 CSS 的,没有可调的东西 */}
      {hanger.style === 'v3' && (
        <>
          <span className="settings__sublabel">藤怎么动</span>
          <span className="settings__hint">
            面板落下时,横向主藤会拱一下再恢复、两侧垂藤跟着甩 —— 下面这台是照真实几何缩的,
            改哪一根滑杆就当场重播一次。
          </span>
          <VineLab
            anim={hanger.anim}
            vine={hanger.vine ?? DEFAULT_VINE}
            onVine={(v) => onHanger({ ...hanger, vine: v })}
          />
        </>
      )}
    </div>
  )
}

/** 设置 → 秘书:秘书人设 + 后台任务开关(自取数据 → window.api.butler,Pattern B)。所有
 *  秘书配置都在这里,hub 只做交互。 */
export function ButlerSettings() {
  const [persona, setPersona] = useState('')
  const [jobs, setJobs] = useState<JobView[]>([])
  const [profile, setProfileState] = useState<Profile>(DEFAULT_PROFILE)
  const [name, setName] = useState(DEFAULT_PROFILE.name)
  /** 上传过的头像(边车 id,**按上传顺序、新的在后** —— 见 shared/butler 的 avatarLibrary:
   *  这一排是选择器不是收件箱,格子的位置就是它的身份,新的插到最前会把整排往右推一格)。
   *  和内置预设并排出现在同一排磁贴里。 */
  const [avatarLib, setAvatarLib] = useState<string[]>([])
  const [perms, setPerms] = useState<ButlerPermissions>(DEFAULT_BUTLER_PERMISSIONS)
  // 名单是自由文本(一行一条),编辑期间不能被外部快照覆写光标 → 只在挂载/失焦后同步。
  const [allowText, setAllowText] = useState('')
  const [denyText, setDenyText] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [attention, setAttention] = useState<AttentionOptions>(DEFAULT_ATTENTION_OPTIONS)
  /** 历史索引的现状(「有没有在工作」要看得见 —— 见 jobOption 里 JOB_MEMORY_INDEX 那一支)。 */
  const [episodic, setEpisodic] = useState<EpisodicState | null>(null)
  const [indexing, setIndexing] = useState(false)
  const [compacting, setCompacting] = useState(false)
  /** 压实那一下的回执。空着就不占位置 —— 它只在刚压完的那会儿有话说。 */
  const [compactMsg, setCompactMsg] = useState('')
  /**
   * 常驻规矩 + 各自的记账。**零新增读 API** —— 它们就在 butler 快照里,这一页早就订阅了
   * `change` 事件(见下面 useEffect 里那两处)。这正是当初把 rules 放进 butler.json 而不是
   * 另开一个 sidecar 的主要理由。
   */
  const [rules, setRules] = useState<ScheduleRule[]>([])
  const [ruleStates, setRuleStates] = useState<Record<string, RuleState>>({})
  /** 每条规矩上次求值的结果 —— 那行「现在:…」读它。只在主进程内存里,所以要主动拉。 */
  const [ruleEvals, setRuleEvals] = useState<Record<string, { at: string; why: string; fired: boolean }>>({})
  const [ruleMsg, setRuleMsg] = useState('')

  useEffect(() => {
    let alive = true
    window.api.butler.get().then((s) => {
      if (!alive) return
      setPersona(s.persona)
      if (s.profile) {
        setProfileState(s.profile)
        setName(s.profile.name)
      }
      setAvatarLib(s.avatarLibrary ?? [])
      if (s.permissions) {
        setPerms(s.permissions)
        setAllowText(rulesToText(s.permissions.allow))
        setDenyText(rulesToText(s.permissions.deny))
      }
      if (s.attention) setAttention(s.attention)
      setRules(s.rules ?? [])
      setRuleStates(s.ruleStates ?? {})
    }).catch(() => {})
    window.api.butler.jobs().then((j) => alive && setJobs(j)).catch(() => {})
    // 历史索引的现状(打开设置页就拉一次;之后靠「立即整理」刷新)。
    window.api.memory.indexState().then((st) => alive && setEpisodic(st)).catch(() => {})
    // 规矩的「上次为什么没响」:只在主进程内存里(每分钟都在变,落盘等于每分钟写一次盘),
    // 所以打开这一页拉一次,之后靠「立即检查一次」刷新。
    window.api.butler.ruleEvals().then((e) => alive && setRuleEvals(e)).catch(() => {})
    const off = window.api.butler.onChange((ev) => {
      if (ev.kind === 'change') {
        setPersona(ev.snapshot.persona)
        if (ev.snapshot.profile) setProfileState(ev.snapshot.profile)
        setAvatarLib(ev.snapshot.avatarLibrary ?? [])
        if (ev.snapshot.permissions) setPerms(ev.snapshot.permissions)
        if (ev.snapshot.attention) setAttention(ev.snapshot.attention)
        setRules(ev.snapshot.rules ?? [])
        setRuleStates(ev.snapshot.ruleStates ?? {})
        window.api.butler.jobs().then(setJobs).catch(() => {})
      } else if (ev.kind === 'job-ran') {
        // markJobRan 现在只广播这一条增量(不再带整份快照)——这一页显示的「上次运行」列表
        // 照旧靠 window.api.butler.jobs() 重取,只是触发条件从"任意 change"缩小到"真的有任务跑过"。
        window.api.butler.jobs().then(setJobs).catch(() => {})
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  /** 写一份新的权限配置(乐观更新 + 落盘;main 会 coerce 并广播回来)。 */
  const savePerms = (patch: Partial<ButlerPermissions>): void => {
    const next: ButlerPermissions = { ...perms, ...patch }
    setPerms(next)
    void window.api.butler.setPermissions(next).then((s) => {
      // main 可能清洗掉非法规则 —— 用它的结果回写文本框,避免屏幕上留着不生效的内容。
      if (s?.permissions) {
        setPerms(s.permissions)
        setAllowText(rulesToText(s.permissions.allow))
        setDenyText(rulesToText(s.permissions.deny))
      }
    }).catch(() => {})
  }

  // Persist name/avatar. main merges partial updates, so pass the current value for the other.
  const saveAvatar = (avatar: AvatarRef): void => {
    setProfileState((p) => ({ ...p, avatar }))
    void window.api.butler.setProfile(name.trim() || profile.name, avatar)
  }
  const saveName = (): void => {
    const n = name.trim()
    if (n && n !== profile.name) void window.api.butler.setProfile(n, profile.avatar)
  }
  /**
   * 上传一张新头像。**入库 + 选中都由主进程一次写完**(见 shared/api/butler 的 pickAvatar),
   * 所以这里不再调 saveAvatar —— 拿回来的快照直接铺上去(change 事件随后也会到,幂等)。
   */
  const uploadAvatar = (): void => {
    void window.api.butler.pickAvatar().then((s) => {
      if (!s) return // 取消了 / 读不了 / 格式不收
      if (s.profile) setProfileState(s.profile)
      setAvatarLib(s.avatarLibrary ?? [])
    })
  }
  /** 叉掉一张上传过的头像(正在用的那张被删,主进程会把头像回落到默认预设)。 */
  const removeAvatar = (id: string): void => {
    setAvatarLib((prev) => prev.filter((x) => x !== id))
    void window.api.butler.removeAvatar(id).then((s) => {
      if (s?.profile) setProfileState(s.profile)
      if (s) setAvatarLib(s.avatarLibrary ?? [])
    }).catch(() => {})
  }

  const toggleJob = (id: string, on: boolean): void => {
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, enabled: on } : j)))
    void window.api.butler.setJobEnabled(id, on)
  }

  /** 主动提醒的阈值(乐观更新 + 落盘;注意力 tick 每跳现读 → 改完立即生效)。 */
  const saveAttention = (patch: Partial<AttentionOptions>): void => {
    const next = { ...attention, ...patch }
    setAttention(next)
    void window.api.butler.setAttentionOptions(next).catch(() => {})
  }

  /** 分钟输入框:空/非法当 0(=关掉这一类),越界夹到 [0, 上限]。 */
  const leadOf = (v: string): number => {
    const n = Math.floor(Number(v))
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.min(n, ATTENTION_MAX_LEAD)
  }

  /** 秒数输入框(自动收起):空/非法当 0(=不自动收),越界夹到 [0, 上限]。 */
  const secOf = (v: string): number => {
    const n = Math.floor(Number(v))
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.min(n, ATTENTION_MAX_AUTOHIDE_SEC)
  }

  /** 小时输入框:空/非法当 0(=关掉这一类),越界夹到 [0, 上限]。 */
  const idleOf = (v: string): number => {
    const n = Math.floor(Number(v))
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.min(n, ATTENTION_MAX_IDLE_H)
  }

  /**
   * 某个后台任务自己的参数,渲染在该任务下面。
   *
   * WHY 不集中放:这些数只对**那一个**任务有意义(「放多久算没管」= 盯本地会话那个任务的阈值)。放在页尾另立一节的话,读者得自己把两处对起来 ——
   * 开关在这、时间在那,还容易以为那是个全局设置。
   */
  const jobOption = (id: string): React.ReactNode => {
    if (id === JOB_LOCAL_IDLE) {
      return (
        <label className="butler__jobopt">
          <span className="settings__hint">放多久算没管(小时)</span>
          <input
            className="settings__input butler__timeinput"
            type="number"
            min={0}
            max={ATTENTION_MAX_IDLE_H}
            value={attention.localIdleHours}
            onChange={(e) => saveAttention({ localIdleHours: idleOf(e.target.value) })}
          />
          <span className="settings__hint">
            填 0 = 关掉这一类。你正在看的那个项目不提(它就在你眼前);这一类也不会把面板推开 —— 它是顺手提一句,不是错过有代价。
          </span>
        </label>
      )
    }
    if (id === JOB_MEMORY_INDEX) {
      // 「有没有在工作」必须看得见:一个只有开关的后台索引,坏了和空着长得一模一样
      // (同 lark-error vs 0 条那条纪律)。所以这里报**真实的索引量**,而不是"已启用"。
      const ret = episodic?.retention
      // 索引用不了的时候不画清理策略:改一个存不进去的设置比没有这个设置更坏。
      const live = episodic?.liveBytes ?? 0
      const disk = episodic?.bytes ?? 0
      // 压实能回收多少 = 磁盘占用 - 实际用量。小于 1MB 就不提,免得为了几百 KB 让人去等 20 秒。
      const slack = Math.max(0, disk - live)
      return (
        <div className="butler__jobopt">
          <div className="butler__jobopt--row">
            <button className="pane__header-btn" type="button" disabled={indexing} onClick={() => void runIndex()}>
              {indexing ? '索引中…' : '立即索引一次'}
            </button>
            {episodic && (
              <span className={`settings__hint${episodic.available ? '' : ' settings__hint--accent'}`}>
                {episodic.available
                  ? `已索引 ${episodic.sessions} 段对话、${episodic.messages} 条消息` +
                    (episodic.indexedAt ? `(${fmtWhen(episodic.indexedAt, Date.now())})` : '')
                  : (episodic.detail ?? '历史索引用不了。')}
              </span>
            )}
          </div>
          {episodic?.available && ret && (
            <>
              <label className="butler__jobopt">
                <span className="settings__hint">只留最近</span>
                <select
                  className="settings__input"
                  value={String(ret.retainDays)}
                  onChange={(e) => void saveRetention({ retainDays: Number(e.target.value) })}
                >
                  {RETAIN_CHOICES.map((c) => (
                    <option key={c.days} value={c.days}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <span className="settings__hint">
                  再往前的整段会话从索引里删掉,搜不到了 —— 原始对话记录不动,删的只是索引。
                </span>
              </label>
              <label className="butler__jobopt">
                <span className="settings__hint">索引最多占</span>
                <select
                  className="settings__input"
                  value={String(ret.maxMb)}
                  onChange={(e) => void saveRetention({ maxMb: Number(e.target.value) })}
                >
                  {SIZE_CHOICES.map((c) => (
                    <option key={c.mb} value={c.mb}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <span className="settings__hint">
                  到顶了从最老的会话开始删,直到降下来。这是兜底 —— 不管用得多猛都不会失控。
                </span>
              </label>
              <div className="butler__jobopt--row">
                <button
                  className="btn btn--ghost"
                  type="button"
                  disabled={compacting || slack < 1024 * 1024}
                  onClick={() => void runCompact()}
                >
                  {compacting ? '压实中…' : '压实磁盘占用'}
                </button>
                <span className="settings__hint">
                  {/* 两个数必须分开报:删掉行之后 SQLite 只是把页留着复用,磁盘占用纹丝不动 ——
                      合成一个数的话,清理生效了也看起来像没生效。 */}
                  {`磁盘占用 ${mb(disk)},实际用量 ${mb(live)}`}
                  {slack >= 1024 * 1024
                    ? ` —— 压实能还回 ${mb(slack)},要跑十几秒,这期间索引会停。`
                    : ' —— 没有可回收的空洞,不用压。'}
                </span>
              </div>
              {compactMsg && <span className="settings__hint settings__hint--accent">{compactMsg}</span>}
            </>
          )}
        </div>
      )
    }
    if (id === JOB_RULES) {
      // 「有没有在工作」必须逐条看得见:这条 job 刻意不写 lastRunAt(它一分钟一跳,每次都
      // persist + 广播整份快照是纯噪音),所以那一行的「上次运行」永远是空的 —— 真正的证据是
      // 每条规矩自己的触发次数和「现在为什么没响」。同 JOB_MEMORY_INDEX 那一支的理由。
      return (
        <div className="butler__jobopt">
          <div className="butler__jobopt--row">
            <button className="pane__header-btn" type="button" onClick={() => void checkRules()}>
              立即检查一次
            </button>
            {ruleMsg && <span className="settings__hint settings__hint--accent">{ruleMsg}</span>}
          </div>
          {rules.length === 0 ? (
            <span className="settings__hint">
              还没有规矩。跟助理说「工作时间里连续 5 分钟没有在计时的活就提醒我」「每周五 18:30 提醒我写周报」这类话,她会立一条。
            </span>
          ) : (
            <ul className="butler__rules">
              {rules.map((r) => {
                const st = ruleStates[r.id]
                const ev = ruleEvals[r.id]
                return (
                  <li className="butler__rule" key={r.id}>
                    <label className="butler__rule-head">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        onChange={(e) => void toggleRule(r.id, e.target.checked)}
                      />
                      <span className="butler__rule-text">{r.text}</span>
                    </label>
                    {/* 和记忆那列同一颗 ✕(`.butler__del`)—— 两处都是"这条我不要了"。 */}
                    <button
                      className="butler__del"
                      type="button"
                      title="删掉这条规矩"
                      aria-label={`删掉「${r.text}」`}
                      onClick={() => void dropRule(r.id)}
                    >
                      ×
                    </button>
                    {/* 这句灰字是 describeRule() —— 和她的工具回执、系统提示同一个函数(一处真值)。 */}
                    <span className="settings__hint butler__rule-desc">{describeRule(r)}</span>
                    {/* 「还没生效」单独占一行 + accent 色:它是这一行里最要紧的一句(不说清的话
                        用户会以为规矩在跑),粘在触发次数后面会读成一句话。 */}
                    {!r.enabled && (
                      <span className="settings__hint settings__hint--accent butler__rule-stat">
                        还没生效 —— 这是她自己想盯的,勾上才开始。
                      </span>
                    )}
                    <span className="settings__hint butler__rule-stat">
                      {st?.fires ? `已触发 ${st.fires} 次` : '还没触发过'}
                      {/* 复用既有的紧凑口径(今天只给 HH:mm)—— toLocaleString() 会写成
                          「2026/8/6 18:16:18」,秒在这儿没有信息量,还把这行挤长一倍。 */}
                      {st?.lastFiredAt ? ` · 上次 ${fmtWhen(st.lastFiredAt, Date.now())}` : ''}
                      {/* 「为什么没响」:代码生成的一句话,不是模型写的 —— 一个只有开关的后台判定,
                          坏了和"条件一直没成立"长得一模一样。
                          ⚠️ **不加「现在:」前缀**:那些句子本来就以「现在…」开头(「现在不在工作
                          时间」),拼起来会成「现在:现在不在工作时间」(用户截图逮到的)。每一句
                          都能独立读懂,直接接在后面就行。 */}
                      {r.enabled && ev && !ev.fired ? ` · ${ev.why}` : ''}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )
    }
    return null
  }

  /** 立即检查一次全部规矩(那条后台任务的手动触发,也是 e2e 的抓手)。 */
  const checkRules = async (): Promise<void> => {
    setRuleMsg('')
    try {
      const r = await window.api.butler.runRules()
      setRuleMsg(
        r.checked === 0
          ? '没有开着的规矩。'
          : `检查了 ${r.checked} 条,触发 ${r.fired} 条。` + (r.fired === 0 ? '(逐条的原因见下面每条后面那句「现在:…」)' : '')
      )
      setRuleEvals(await window.api.butler.ruleEvals())
    } catch {
      setRuleMsg('检查没跑起来(主进程没响应)。')
    }
  }

  const toggleRule = async (id: string, on: boolean): Promise<void> => {
    // 乐观更新 + 落盘;main 会广播 change 回来覆盖(同 savePerms 的做法)。
    setRules((rs) => rs.map((r) => (r.id === id ? { ...r, enabled: on } : r)))
    await window.api.butler.setRuleEnabled(id, on).catch(() => {})
    setRuleEvals(await window.api.butler.ruleEvals().catch(() => ({})))
  }

  /** 删一条(硬删 —— 规矩是配置不是历史)。她自己只能「关掉」,删只有用户点得到。 */
  const dropRule = async (id: string): Promise<void> => {
    setRules((rs) => rs.filter((r) => r.id !== id))
    await window.api.butler.removeRule(id).catch(() => {})
  }

  /** 立即索引一次(那条后台任务的手动触发;主进程那边会顺带清一次)。 */
  const runIndex = async (): Promise<void> => {
    setIndexing(true)
    try {
      setEpisodic(await window.api.memory.indexNow())
    } finally {
      setIndexing(false)
    }
  }

  /** 改清理策略。只落盘,真正的删在下一跳索引里 —— 所以这里不会卡。 */
  const saveRetention = async (patch: Partial<EpisodicRetention>): Promise<void> => {
    const base = episodic?.retention
    if (!base) return
    // 乐观更新:下拉框要立刻跟手,不能等一个 IPC 往返(等的话看起来像没选中)。
    setEpisodic({ ...episodic, retention: { ...base, ...patch } })
    setCompactMsg('')
    const next = await window.api.memory.setIndexRetention({ ...base, ...patch }).catch(() => null)
    if (next) setEpisodic(next)
  }

  /** 压实一次。十几秒级,全程禁用按钮并在结束后如实报回收了多少。 */
  const runCompact = async (): Promise<void> => {
    setCompacting(true)
    setCompactMsg('')
    try {
      const r = await window.api.memory.indexCompact()
      if (!r.ok) setCompactMsg(r.detail ?? '压实没成功,索引没有被动过。')
      else {
        const freed = Math.max(0, r.beforeBytes - r.afterBytes)
        setCompactMsg(`压实完成,用了 ${(r.ms / 1000).toFixed(1)} 秒,还回 ${mb(freed)}。`)
      }
      setEpisodic(await window.api.memory.indexState())
    } catch {
      setCompactMsg('压实没成功(主进程没响应),索引没有被动过。')
    } finally {
      setCompacting(false)
    }
  }

  return (
    <>
      <div className="settings__field" id={fieldId('profile')}>
        <span className="settings__label">名字与头像</span>
        <span className="settings__hint">给你的助理起个名字、挑一张脸(内置预设或上传你自己的图)。会出现在标题栏按钮、助理面板顶部和每条助理消息上。</span>
        <div className="butler-profile">
          <span className="butler-profile__preview">
            <Avatar avatar={profile.avatar} size={44} />
          </span>
          <div className="butler-profile__fields">
            <input
              className="settings__input"
              value={name}
              maxLength={12}
              placeholder="Selena"
              onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
            />
            <div className="butler-avatar-grid">
              {AVATAR_PRESETS.map((id) => {
                const on = profile.avatar.kind === 'preset' && profile.avatar.id === id
                return (
                  <button
                    key={id}
                    type="button"
                    className={`butler-avatar-opt${on ? ' is-sel' : ''}`}
                    title={AVATAR_PRESET_LABELS[id] ?? id}
                    aria-label={AVATAR_PRESET_LABELS[id] ?? id}
                    aria-pressed={on}
                    onClick={() => saveAvatar({ kind: 'preset', id })}
                  >
                    <AvatarPresetGlyph id={id} size={26} />
                  </button>
                )
              })}
              {/* 上传过的头像 —— 和内置预设**同等地位**的磁贴(挑一张就是点一下),右上角悬停
                  才出现的 ✕ 才是删除。刻意不做成"上传按钮上顶着当前那张图":那个形状里
                  一张图只能存在一张,再上传就把上一张顶掉了(用户 2026-08-06 反馈)。
                  ✕ 是与磁贴**并列**的第二颗 button,不是套在里面 —— 嵌套 button 是非法 HTML,
                  真实后果是点 ✕ 会连带触发外层的"选中它"。 */}
              {avatarLib.map((id) => {
                const on = profile.avatar.kind === 'image' && profile.avatar.id === id
                return (
                  <span className="butler-avatar-tile" key={id}>
                    <button
                      type="button"
                      className={`butler-avatar-opt${on ? ' is-sel' : ''}`}
                      title="用这张"
                      aria-label="用这张"
                      aria-pressed={on}
                      onClick={() => saveAvatar({ kind: 'image', id })}
                    >
                      {/* site="picker":这格画**这张图本身**,不吃外观插件的头像替换 ——
                          否则每一格都是皮自带的同一张图,传几张图都挑不动(见 AvatarSite)。 */}
                      <Avatar avatar={{ kind: 'image', id }} size={28} site="picker" />
                    </button>
                    <button
                      type="button"
                      className="butler-avatar-tile__del"
                      title="删掉这张头像"
                      aria-label="删掉这张头像"
                      onClick={() => removeAvatar(id)}
                    >
                      ✕
                    </button>
                  </span>
                )
              })}
              {/* 存满了就**按不动**,而不是照收然后顶掉最旧的那张:后者是"我上传成功了,
                  同时莫名少了一张"—— 静默地替用户删他的图。主进程那边的上限仍然存在
                  (它不能信渲染层),这里只是让这件事在按下之前就说清楚。 */}
              <button
                type="button"
                className="butler-avatar-opt butler-avatar-opt--upload"
                disabled={avatarLib.length >= MAX_AVATAR_LIBRARY}
                title={
                  avatarLib.length >= MAX_AVATAR_LIBRARY
                    ? `上传的头像最多留 ${MAX_AVATAR_LIBRARY} 张 —— 先叉掉一张`
                    : '上传你自己的图(PNG / JPG / GIF / WebP / SVG)'
                }
                aria-label="上传头像"
                onClick={uploadAvatar}
              >
                {/* 16 网格 / 线宽 1 / 16px(全应用的图标画法,见 ui-shared 的 `Svg` 注释;
                    原先是 18px 的 24 网格图 —— 那个组合每条线都落在分数像素上) */}
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2" />
                  <path d="M8 11V2.5" />
                  <path d="M5 5.5 8 2.5l3 3" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
      <div className="settings__field" id={fieldId('persona')}>
        <span className="settings__label">人设</span>
        <span className="settings__hint">
          决定助理说话的口吻和做事风格,会用在助理对话与后台任务里。她默认称你为「你」——想换成别的(比如「主人」)在这儿写一句就行,人设的优先级最高。改完点别处即保存。
        </span>
        <textarea
          className="settings__input"
          rows={5}
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
          onBlur={() => void window.api.butler.setPersona(persona)}
        />
        {/* 人设是落盘字段,所以升级 Selena **不会**把它换成新的默认人设(替用户改掉他手写过的
            东西是最难解释的失效)。这颗按钮是唯一的"跟上新默认值"的入口 —— 只在当前内容确实
            和默认值不同时才出现,否则它是一颗按了什么都不会发生的按钮。 */}
        {persona.trim() !== DEFAULT_PERSONA && (
          <button
            className="btn btn--ghost"
            type="button"
            title="换回 Selena 自带的人设(会覆盖上面这段)"
            onClick={() => {
              setPersona(DEFAULT_PERSONA)
              void window.api.butler.setPersona(DEFAULT_PERSONA)
            }}
          >
            恢复默认人设
          </button>
        )}
      </div>
      <div className="settings__field" id={fieldId('butler-perms')}>
        <span className="settings__label settings__label--group">权限</span>
        <span className="settings__hint">
          助理不会弹确认框来打扰你——她能动用哪些工具完全由这里决定,档外的工具直接拒掉。默认「全权」:交给她的事她直接做完再汇报。改完立即生效(并会重开一段对话,以免她还按旧权限自我认知)。
        </span>
        <Segmented label="权限档" value={perms.level}>
          {BUTLER_PERM_LEVELS.map((l) => (
            <button
              key={l.id}
              type="button"
              role="radio"
              aria-checked={perms.level === l.id}
              className={`segmented__btn${perms.level === l.id ? ' is-active' : ''}`}
              onClick={() => savePerms({ level: l.id })}
            >
              {l.name}
            </button>
          ))}
        </Segmented>
        <span className="settings__hint">{BUTLER_PERM_LEVELS.find((l) => l.id === perms.level)?.hint}</span>
        {perms.level === 'full' && (
          <label className="mcp__flag">
            <input type="checkbox" checked={perms.redlines} onChange={(e) => savePerms({ redlines: e.target.checked })} />
            <span className="butler__job-text">
              <span className="butler__job-name">仍然拦住灾难命令</span>
              <span className="settings__hint">
                sudo、rm -rf /、把网上脚本直接管道给 shell、格式化磁盘这几类命令即使全权也不执行。它不会向你提问,建议一直开着。
              </span>
            </span>
          </label>
        )}
        <label className="mcp__flag">
          <input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} />
          <span className="butler__job-text">
            <span className="butler__job-name">按工具逐个微调(高级)</span>
            <span className="settings__hint">在档位之上额外放行、或永久禁用某些工具。</span>
          </span>
        </label>
        {advanced && (
          <>
            <span className="settings__label">额外放行的工具</span>
            <span className="settings__hint">
              一行一个工具名,结尾可用 * 通配(例:Read、Bash、mcp__github__*)。补在当前档位之上。
            </span>
            <textarea
              className="settings__input"
              rows={3}
              value={allowText}
              placeholder={'Read\nmcp__github__*'}
              onChange={(e) => setAllowText(e.target.value)}
              onBlur={() => savePerms({ allow: textToRules(allowText) })}
            />
            <span className="settings__label">永不使用的工具</span>
            <span className="settings__hint">优先级最高:即使在「全权」下,这里列出的工具也一定被拒。</span>
            <textarea
              className="settings__input"
              rows={3}
              value={denyText}
              placeholder={'Bash\nWebFetch'}
              onChange={(e) => setDenyText(e.target.value)}
              onBlur={() => savePerms({ deny: textToRules(denyText) })}
            />
          </>
        )}
      </div>
      <div className="settings__field" id={fieldId('jobs')}>
        <span className="settings__label">后台任务</span>
        <span className="settings__hint">助理会在后台帮你盯着这些事(只在 Selena 开着时运行;错过了下次打开会补上)。</span>
        {jobs.map((j) => (
          // 子选项挂在任务下面(「每天几点扫」属于那个扫描任务,不该在页尾另立一节)。
          // ⚠️ 必须是 label 的**兄弟**而不是子节点:放进 label 里,点输入框会顺带把任务开关切掉。
          <div key={j.id} className="butler__jobrow">
            <label className="mcp__flag butler__job">
              <input type="checkbox" checked={j.enabled} onChange={(e) => toggleJob(j.id, e.target.checked)} />
              <span className="butler__job-text">
                <span className="butler__job-name">
                  {j.name}
                  {j.source ? <span className="butler__job-source" data-job-source> · 来自插件「{j.source}」</span> : null}
                </span>
                <span className="settings__hint">
                  {j.description}
                  {j.lastRunAt ? ` · 上次运行:${fmtWhen(j.lastRunAt, Date.now())}` : ''}
                </span>
              </span>
            </label>
            {jobOption(j.id)}
          </div>
        ))}
        {jobs.length === 0 && <div className="mcp__empty empty-state">暂无后台任务。</div>}
      </div>
      <div className="settings__field" id={fieldId('attention')}>
        <span className="settings__label">需要你关注</span>
        <span className="settings__hint">
          会议要开始、待办到期、插件报来的事 —— 到点助理会把面板推开,列在「需要你关注」里,
          每条都能就地办掉。填 0 就是关掉那一类。
        </span>
        <span className="settings__hint">这两个提前量不需要后台任务,助理从待办清单里现算。</span>
        <label className="mcp__flag butler__job">
          <input type="checkbox" checked={attention.autoOpen} onChange={(e) => saveAttention({ autoOpen: e.target.checked })} />
          <span className="butler__job-text">
            <span className="butler__job-name">到点自动弹出助理面板</span>
            <span className="settings__hint">
              关掉后她只在标题栏头像上出角标,不抢屏(条目照样攒着,点头像就能看)。弹出会盖住右侧的预览
              —— 你去点右侧任何东西她就自己收起。
            </span>
          </span>
        </label>
        {/* 自动收起。只在自动弹出开着时才有意义(它管的就是"她自弹的那次"),所以那颗关掉时这格灰掉
            —— 留一个点了不会有任何效果的输入框,比没有这个输入框更让人怀疑自己填错了。 */}
        <label className="butler__lead butler__autohide">
          <span className="settings__hint">她自己弹出来的面板,你在别处干活多少秒后自动收起(0 = 不自动收)</span>
          <input
            className="settings__input butler__timeinput"
            type="number"
            min={0}
            max={ATTENTION_MAX_AUTOHIDE_SEC}
            disabled={!attention.autoOpen}
            value={attention.autoHideSec}
            onChange={(e) => saveAttention({ autoHideSec: secOf(e.target.value) })}
          />
        </label>
        <span className="settings__hint">
          只管「她自己弹出来」的那次(你点头像叫她出来的永不自动收)。她还在说话、你输入框里有字、语音在录、
          鼠标停在面板上、Selena 不在最前面 —— 这几种情形一律不计时;来了新的提醒也会重新开始数。
          收起来不丢事:条目和角标都还在,点头像就回来。
        </span>
        <div className="butler__leadgrid">
          <label className="butler__lead">
            <span className="settings__hint">会议开始前(分钟)</span>
            <input
              className="settings__input butler__timeinput"
              type="number"
              min={0}
              max={ATTENTION_MAX_LEAD}
              value={attention.meetingLeadMin}
              onChange={(e) => saveAttention({ meetingLeadMin: leadOf(e.target.value) })}
            />
          </label>
          <label className="butler__lead">
            <span className="settings__hint">待办到期前(分钟)</span>
            <input
              className="settings__input butler__timeinput"
              type="number"
              min={0}
              max={ATTENTION_MAX_LEAD}
              value={attention.taskLeadMin}
              onChange={(e) => saveAttention({ taskLeadMin: leadOf(e.target.value) })}
            />
          </label>
        </div>
        <span className="settings__hint">
          待办到期那一刻本来就会提醒一次,「到期前」是额外再提前一次(填 0 = 不额外提前)。
          插件报来的那几类,阈值在各插件自己的设置里。
        </span>
      </div>
      <ButlerChipPins />
    </>
  )
}
