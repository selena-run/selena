// ─────────────────────────────────────────────────────────────────────────────
// 「新建项目 / 打开一个目录」的那张卡 —— 先问**跑在哪台节点上**,再挑目录。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要在挑目录**之前**问节点(H4i):§8「代码跟着执行面走」—— 绑在远程节点上的项目,它的
// 目录在**那台机器上**,这台 Mac 上根本不存在。所以顺序不能反:
//   · 先选节点 → 再挑目录:远程时用节点回答的目录树(harness.listDir),本机时用系统选择器。
//   · 反过来(先用系统选择器挑一个本机路径、再改节点)就是那条踩过的坑 —— 一个 mac 路径绑到
//     远程节点上,节点侧 `sandboxDriver` 每句话都拒(「会话 cwd 越出沙箱根」)。
//
// 三条不许动的取舍:
//  ① **只有一台节点(= 只有本机)时这张卡根本不该出现** —— 那时 App 走的还是今天的老路
//     (project.create / project.openFolder 直连),行为逐字节等价。判断在 App 侧,不在这儿。
//  ② 远程浏览的天花板是**沙箱根**,而根**只有节点知道**(见 HarnessDirListing)。所以这儿
//     不猜路径、不拼默认值:`listDir(id)` 不带 dir = 「从你的根开始」,由那头回答。
//  ③ 失败**照原文显示**(HarnessDirOutcome.reason)。一棵空目录树和一句「问不出来」在屏幕上
//     长得一样 —— 把后者画成前者,人会得出「那台机器上什么都没有」的错结论,然后手输路径去撞闸。

import { useEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { useFocusReturn } from './focus-return'
import { engineLabel } from '../../shared/engines'
import { harnessDirChild, sameVm } from '../../shared/harness'
import type { Harness, HarnessDirListing, ProjectList } from '../../shared/api'

/** 这张卡在做哪件事 —— 决定标题、主按钮,以及远程分支要不要那个「新文件夹名」输入框。 */
export type NewProjectMode = 'create' | 'open'

/** 节点清单排序:本机在前(它是默认、也是绝大多数时候的选择),其余按名字。 */
export function sortHarnessesForPicker(list: readonly Harness[]): Harness[] {
  return [...list].sort((a, b) => {
    if (a.location !== b.location) return a.location === 'local' ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
}

/** 一段路径在卡里显示时的收窄:太长就从**头**省略(尾巴才是人认得出的那一截)。 */
export function shortPath(path: string, max = 46): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`
}

export function NewProjectDialog({
  mode,
  harnesses,
  defaultProjectDir,
  onCancel,
  onDone,
  leaving
}: {
  mode: NewProjectMode
  /** 有哪些节点(harness.list 的回包)。 */
  harnesses: readonly Harness[]
  /** 设置→通用配的默认存放目录(本机 create 分支的初值)。null = 没配,走老路。 */
  defaultProjectDir?: string | null
  onCancel: () => void
  /** 项目已经建好/登记好,带上新的项目列表(App 拿它 adoptNewProject)。`note` = 和人选的不完全一样时要说的话。 */
  onDone: (list: ProjectList, note?: string) => void
  /** 正在演退场(App 的 useLeave 给)。 */
  leaving?: boolean
}) {
  // Esc / ⌃G = 取消,挂浮层那一档(见 cancel-stack.ts 的分层)。退场那一小段里不再登记 ——
  // 那时卡已经答完了,再吃一记 Esc 就是把它从别人嘴里抢走(抄的是 CloseConfirm 的纪律)。
  useCancelable(
    CANCEL_LEVEL.OVERLAY,
    () => {
      onCancel()
      return true
    },
    !leaving
  )
  // 关掉之后焦点还给叫它出来的地方(focus-return.ts)—— 这个框会把焦点抢进去
  // (下面那句 `cancelRef.focus()`),不还的话它掉在 body 上,层栈塌成 `['global']`。
  // ⚠️ 第一个参数**必须是根节点**:归还发生在 `leaving` 变真那一拍,那时框还在屏幕上演
  //    退场、焦点还在「取消」那颗按钮上 —— 不给根节点的话 `returnFocusTo` 会判成"焦点是
  //    别人的,别抢",一次都不还(理由和 overlays.tsx 的 CloseConfirm 逐字相同)。
  const rootRef = useRef<HTMLDivElement>(null)
  useFocusReturn(rootRef, !leaving)

  const engines = sortHarnessesForPicker(harnesses)
  // 初值 = 设置里标了默认的那台(0-10:「新项目默认」说的就是这儿);没标就是本机在前的第一台。
  const [engineId, setEngineId] = useState(
    () => engines.find((h) => h.isDefault)?.id ?? engines.find((h) => h.location === 'local')?.id ?? engines[0]?.id ?? ''
  )
  const engine = engines.find((h) => h.id === engineId)
  const remote = engine?.location === 'remote'

  // 远程目录浏览的三个状态。`listing` 是那头回答的**这一页**;`err` 是它拒答的原话。
  const [listing, setListing] = useState<HarnessDirListing | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [folder, setFolder] = useState('')
  const [busy, setBusy] = useState(false)
  // 本机 create 分支的存放目录:null = 没另外挑,走老路(Selena 自己的 managedRoot)。
  // 初值取设置里配的默认目录(只是个初值 —— 下面还能再挑一次覆盖它,不联动、不回写设置)。
  const [parentDir, setParentDir] = useState<string | null>(defaultProjectDir ?? null)
  const [pickingDir, setPickingDir] = useState(false)

  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    cancelRef.current?.focus()
  }, [])

  /**
   * 去问那台节点「这个目录下面有什么」。`dir` 省略 = 从沙箱根开始(取舍 ②)。
   *
   * `seq` 是**取消令牌**:第一次调用要把执行节点叫起来(推 bundle、起隧道、等 health),十几秒
   * 量级 —— 这段时间里人完全可能又点了别的节点/别的目录。不作废旧回包的话,慢的那次会覆盖快的,
   * 屏幕上出现的是**上一个**目录(而路径条写着新的),这种错位查起来极其费劲。
   */
  const seqRef = useRef(0)
  function browse(id: string, dir?: string): void {
    const seq = ++seqRef.current
    setBrowsing(true)
    setErr(null)
    void window.api.harness
      .listDir(id, dir)
      .then((out) => {
        if (seq !== seqRef.current) return
        setBrowsing(false)
        if (out.listing) setListing(out.listing)
        else setErr(out.reason ?? '问不出那台节点上有哪些目录。')
      })
      .catch(() => {
        if (seq !== seqRef.current) return
        setBrowsing(false)
        setErr('问不出那台节点上有哪些目录(桥断了)。')
      })
  }

  /** 换节点:远程的立刻去拉它的根那一页;本机的把浏览状态清干净(它走系统选择器)。 */
  function pickEngine(id: string): void {
    if (id === engineId) return
    setEngineId(id)
    setListing(null)
    setErr(null)
    setFolder('')
    setParentDir(defaultProjectDir ?? null)
    seqRef.current++ // 作废在飞的回包(它属于上一台节点)
    const next = harnesses.find((h) => h.id === id)
    if (next?.location === 'remote') browse(id)
    else setBrowsing(false)
  }

  // 进这张卡时如果默认选中的就是远程节点(只有远程节点的极端情形),先把根那一页拉回来。
  useEffect(() => {
    if (engine?.location === 'remote') browse(engine.id)
    // 只在挂载时跑一次 —— 之后的切换全走 pickEngine(它自己拉)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 「选择目录…」——系统对话框挑一个存放目录,覆盖(或换掉)当前的 `parentDir`。 */
  function pickLocalDir(): void {
    setPickingDir(true)
    void window.api.harness
      .pickLocalParent('选一个目录,新项目建在它下面')
      .then((dir) => {
        setPickingDir(false)
        if (dir) setParentDir(dir)
      })
      .catch(() => setPickingDir(false))
  }

  /**
   * 本机分支。`open` 走今天的老路(系统选择器)一个字节不改;`create` 现在要先问一句项目名
   * (以前是直接建、名字由 main 侧顺手编号「项目 N」,人一次都插不上嘴——这张卡本来就是来问
   * 事儿的,create 分支却唯独不问,是这次改的漏洞),`parentDir` 有值就传给 main、建在那个
   * 目录下面而不是 Selena 自己的 managedRoot。
   */
  function submitLocal(): void {
    setBusy(true)
    const p =
      mode === 'create'
        ? window.api.project.create(folder.trim(), parentDir ?? undefined, engineId || undefined)
        : window.api.project.openFolder(engineId || undefined)
    void p
      .then((list) => {
        setBusy(false)
        // openFolder 返回 null = 人在系统选择器里点了取消。那**不是**失败,也不该把这张卡留在
        // 屏上等第二次 —— 直接一起收掉,和没有这张卡的时代表现一致。
        if (list) onDone(list)
        else onCancel()
      })
      .catch(() => {
        setBusy(false)
        setErr('建不出来(主进程没答应)。')
      })
  }

  /**
   * 远程分支:把「那台机器上的这个目录」登记成项目。
   *
   * 不需要先让那头 mkdir —— 节点在起会话前会把不存在的 cwd 建出来(H4h-3)。所以 create 模式
   * 这里只是**拼路径**:沙箱根之下、当前这一页之内的一个新名字。
   */
  function submitRemote(): void {
    if (!listing) return
    const dir = mode === 'create' ? harnessDirChild(listing.dir, folder.trim()) : listing.dir
    setBusy(true)
    setErr(null)
    void window.api.harness
      .addRemoteProject(dir, engineId, mode === 'create' ? folder.trim() : undefined)
      .then((list) => {
        if (!list) {
          setBusy(false)
          setErr('登记不了这个目录(主进程拒了:路径或节点不对)。')
          return
        }
        // 登记完还要把它设成当前项目 —— 「新建/打开一个项目就该切过去」和本机两条路径一致
        // (project.create / openFolder 都是 main 侧顺手切的,addRemoteProject 刻意不切)。
        // 按机器找,不按节点找:这个目录早就登记过、绑的是同一台 VM 上另一个引擎时,主进程复用那条。
        const mine = list.projects.find(
          (p) => p.dir === dir && (p.harnessId === engineId || sameVm(harnesses.find((h) => h.id === p.harnessId), engine))
        )
        if (!mine) {
          setBusy(false)
          setErr('登记完却找不回那条项目 —— 别重试,先看看项目列表里是不是已经有了。')
          return
        }
        // 复用的那条绑着别的引擎:照旧用它原来的,并说出来 —— 不说的话人以为自己开的是刚选的那个。
        const bound = harnesses.find((h) => h.id === mine.harnessId)
        const note =
          mine.harnessId !== engineId && bound && engine
            ? `它是项目「${mine.name}」,现在用的是 ${engineLabel(bound.runtime)}(节点「${bound.name}」),没有换成刚才选的 ${engineLabel(engine.runtime)}。要换的话,点工具条最左边的节点名,在里面改「引擎和账号」。`
            : undefined
        return window.api.project
          .setCurrent(mine.id)
          .then((after) => {
            setBusy(false)
            onDone(after, note)
          })
          .catch(() => {
            // 切不过去不算白干:项目已经登记上了,把列表交出去,标签条至少能看见它。
            setBusy(false)
            onDone(list, note)
          })
      })
      .catch(() => {
        setBusy(false)
        setErr('登记不了这个目录(桥断了)。')
      })
  }

  const nameBad = mode === 'create' && !isSaneFolderName(folder)
  const canSubmit = !busy && !!engine && !nameBad && (!remote || !!listing)

  return (
    <div
      ref={rootRef}
      className={`perm-overlay${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? '新建项目' : '打开一个目录'}
      data-new-project=""
    >
      <div className="perm-card npd">
        <div className="perm-card__head">
          <p className="perm-card__title">{mode === 'create' ? '新建项目' : '打开一个目录'}</p>
        </div>
        <p className="perm-card__intro">
          先选它跑在哪台节点上 —— 远程节点上的项目,代码和目录都在那台机器上,这台 Mac 看不到。
        </p>

        <div className="npd__engines" role="radiogroup" aria-label="执行节点">
          {engines.map((h) => (
            <label
              key={h.id}
              className={`q-option${h.id === engineId ? ' is-selected' : ''}`}
              data-npd-engine={h.id}
            >
              <input
                type="radio"
                name="npd-engine"
                checked={h.id === engineId}
                onChange={() => pickEngine(h.id)}
              />
              <span className="q-option__body">
                <span className="q-option__label">{h.name}</span>
                <span className="q-option__desc">
                  {engineLabel(h.runtime)} · {h.location === 'remote' ? '远程执行节点,目录在它那儿,由它回答' : '就在这台 Mac 上'}
                </span>
              </span>
            </label>
          ))}
        </div>

        {remote ? (
          <div className="npd__browser" data-npd-browser="">
            <p className="npd__path" title={listing?.dir ?? ''}>
              {listing ? shortPath(listing.dir) : browsing ? '正在叫起执行节点…' : '—'}
            </p>
            {listing && (
              <div className="npd__dirs">
                <button
                  className="npd__dir npd__dir--up"
                  type="button"
                  disabled={!listing.parent || browsing}
                  onClick={() => listing.parent && browse(engineId, listing.parent)}
                  data-npd-up=""
                >
                  ‹ 上一级
                </button>
                {listing.dirs.map((name) => (
                  <button
                    key={name}
                    className="npd__dir"
                    type="button"
                    disabled={browsing}
                    onClick={() => browse(engineId, harnessDirChild(listing.dir, name))}
                    data-npd-dir={name}
                  >
                    {name}
                  </button>
                ))}
                {listing.dirs.length === 0 && <p className="npd__note">这个目录下面没有子目录。</p>}
              </div>
            )}
            {listing?.truncated && (
              <p className="npd__note" data-npd-truncated="">
                目录太多,只列了前一部分 —— 想去的那个不在上面的话,先进一层再找。
              </p>
            )}
            {browsing && !listing && (
              <p className="npd__note">第一次连它要推一份执行节点上去、起隧道、等它应答,十几秒是正常的。</p>
            )}
            {mode === 'create' && (
              <label className="npd__field">
                <span className="npd__field-label">在这个目录下面新建一个文件夹</span>
                <input
                  className="npd__input"
                  value={folder}
                  placeholder="文件夹名"
                  onChange={(e) => setFolder(e.target.value)}
                  data-npd-name=""
                />
              </label>
            )}
            {mode === 'create' && folder.trim() !== '' && nameBad && (
              <p className="npd__err">文件夹名不能带 / 也不能是 . 或 ..。</p>
            )}
            {mode === 'create' && !nameBad && listing && (
              <p className="npd__note" data-npd-target="">
                会用:<code>{harnessDirChild(listing.dir, folder.trim())}</code>
              </p>
            )}
          </div>
        ) : mode === 'create' ? (
          <div className="npd__browser" data-npd-local-name="">
            <label className="npd__field">
              <span className="npd__field-label">项目名称</span>
              <input
                className="npd__input"
                value={folder}
                placeholder="项目名称"
                onChange={(e) => setFolder(e.target.value)}
                data-npd-name=""
              />
            </label>
            {folder.trim() !== '' && nameBad && <p className="npd__err">项目名称不能带 / 也不能是 . 或 ..。</p>}
            <div className="npd__field">
              <span className="npd__field-label">存放目录</span>
              <div className="npd__dirpick">
                <span className="npd__path npd__path--inline" title={parentDir ?? ''}>
                  {parentDir ? shortPath(parentDir) : '默认:Selena 自己的目录'}
                </span>
                <button
                  className="btn btn--ghost"
                  type="button"
                  disabled={pickingDir}
                  onClick={pickLocalDir}
                  data-npd-pick-dir=""
                >
                  {pickingDir ? '选择中…' : '选择目录…'}
                </button>
              </div>
            </div>
            {parentDir && !nameBad && folder.trim() !== '' && (
              <p className="npd__note" data-npd-target="">
                会用:<code>{`${parentDir}/${folder.trim()}`}</code>
              </p>
            )}
          </div>
        ) : (
          <p className="npd__note">接下来会打开系统的文件选择器,挑这台 Mac 上的一个目录。</p>
        )}

        {err && (
          <p className="npd__err" data-npd-err="">
            {err}
          </p>
        )}

        <div className="perm-card__actions">
          <span className="perm-card__spacer" />
          <button className="btn btn--ghost" type="button" ref={cancelRef} onClick={onCancel} data-npd-cancel="">
            取消
          </button>
          {/* 主按钮就是裸 `.btn`(实心紫)—— 这份 CSS 里没有 `.btn--primary`,写了等于没写。 */}
          <button
            className="btn"
            type="button"
            disabled={!canSubmit}
            onClick={() => (remote ? submitRemote() : submitLocal())}
            data-npd-ok=""
          >
            {busy ? '正在处理…' : mode === 'create' ? '新建' : remote ? '用这个目录' : '选择目录…'}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 新文件夹名的形状校验 —— 只挡**会拼出别的目录**的那几种,不做风格审查。
 *
 * 为什么必须在这儿挡而不是交给那头:`harnessDirChild(dir, '../..')` 拼出来的是一条合法路径,
 * 节点的沙箱闸会拒(好事),但人看到的是「登记不了这个目录」这种莫名其妙的失败 —— 在源头说
 * 清楚便宜得多。空格两头会被 trim,所以全空白等于没填。
 */
export function isSaneFolderName(name: string): boolean {
  const n = name.trim()
  return n !== '' && n !== '.' && n !== '..' && !n.includes('/')
}
