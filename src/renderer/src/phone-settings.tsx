// 设置 → 连接 → 手机。自包含,不收 props,自己经 window.api.remote 取数(同 ModelSettings)。
//
// 页面要回答的四个问题,顺序就是排版顺序:
//   ① 现在通不通(状态一行,「没开」/「等 ZeroTier」/「跑着」必须分得开)
//   ② 手机怎么进来(二维码 + 手输兜底)
//   ③ 证书怎么装(第一次必做的一步,做不完前面全白搭)
//   ④ 哪些手机能进来(设备列表 + 吊销)
// 地址/端口这些"配一次就不动"的放最后,别挡住每天要看的东西。

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { qrSvg } from '../../shared/qr'
import { useDismiss } from './use-dismiss'
import {
  BIND_ALL,
  MAX_HOSTNAMES,
  MAX_RELAY_HOSTS,
  coerceHostname,
  coerceRelayHost,
  splitRelayHost,
  type PairingOffer,
  type RemoteStatus
} from '../../shared/remote'

const fieldId = (anchor: string): string => `set-${anchor}`

/** 状态行:三种运行态各自一句人话 + 一个色档。 */
function stateLine(s: RemoteStatus): { text: string; tone: 'ok' | 'warn' | 'bad' | '' } {
  if (!s.secureStorage) {
    return { text: '这台电脑的系统钥匙串用不了,没法安全保存手机的登录凭据 —— 这个功能开不了。', tone: 'bad' }
  }
  switch (s.state) {
    case 'running':
      return {
        text: `正在服务 ${s.url}${s.connected ? ` · ${s.connected} 台手机连着` : ''}`,
        tone: 'ok'
      }
    case 'waiting-network':
      // ⚠️ 这一档存在的全部意义:ZeroTier 没上线时地址压根不在这台电脑上,绑不上。
      // 把它显示成"启动失败"会让人去查服务、查端口,查错方向。
      return { text: s.message ?? '在等网络。', tone: 'warn' }
    case 'error':
      return { text: s.message ?? '没能启动。', tone: 'bad' }
    default:
      return { text: '关着。打开之后手机才连得进来。', tone: '' }
  }
}

// ── 一台设备怎么显示 ─────────────────────────────────────────────────────────
// 这三个函数**药丸面板和设置页共用**。两处各写一份的话,同一台手机在两个地方会显示成
// 不同的样子 —— 而它们的用途完全一样:回答"这一行是哪台、要不要吊销"。

/**
 * 设备短码 —— id 的后 4 位。
 *
 * 名字能重(同一款手机、或者手动改重了),`createdAt` 精确到秒但要占一行,而 id 是唯一的。
 * 只取 4 位是因为它只需要在**这一份最多 20 行的列表里**唯一,不是全局标识;
 * 而且短到能跟在别的信息后面,不必单独占一行。
 */
function deviceCode(id: string): string {
  return `#${id.slice(-4)}`
}

/**
 * 64 个十六进制字符,四个一组用空格分开 —— 这是给**人眼逐组比对**的排版。
 *
 * 一整串连写的 64 个字符,人只会看头尾各几位就说"一样"(这正是指纹核对最常见的失效方式)。
 * 四个一组是 SSH / 证书详情页的通行口径,手机那边 `CAFingerprint.short` 也是四个一组。
 * 空格只影响显示,复制出去也带空格 —— 这一串没有任何要被机器消费的地方,无所谓。
 */
function groupHex(hex: string): string {
  return (hex.match(/.{1,4}/g) ?? []).join(' ')
}

/** 「刚刚 / 3 天前」。`null` = 配对了但一次都没连上来过 —— 那是一条很值得看见的信息。 */
function seenText(iso: string | null): string {
  if (!iso) return '还没连过'
  const d = (Date.now() - Date.parse(iso)) / 1000
  if (d < 60) return '刚刚'
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`
  return new Date(iso).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

/**
 * 排序:**连着的排最前**,其余按最后活跃倒序。
 *
 * 落盘顺序是"配对先后",而在这份列表上你要找的永远是"此刻那台"或者"最近那台" ——
 * 让它们自己浮上来,而不是让人从六行同名的 iPhone 里数第几行。
 */
function sortDevices(devices: RemoteStatus['devices'], online: ReadonlySet<string>): RemoteStatus['devices'] {
  return [...devices].sort((a, b) => {
    const oa = online.has(a.id) ? 1 : 0
    const ob = online.has(b.id) ? 1 : 0
    if (oa !== ob) return ob - oa
    return (b.lastSeenAt ? Date.parse(b.lastSeenAt) : 0) - (a.lastSeenAt ? Date.parse(a.lastSeenAt) : 0)
  })
}

/**
 * 两步确认 + 3 秒回弹(同 Git 分支删除的既有范式)。吊销可逆(重新配一次就行),
 * 所以不必像"连备注一起删"那样把回弹取消掉。
 *
 * 抽成 hook 是因为**两份列表都要它**:药丸面板那份原来是裸按钮,点一下当场断线 ——
 * 而在线那台现在排在第一行,正好落在指针最顺手的位置上(2026-08-05 补的)。
 * 同一个动作在两处一个要确认、一个不要,比两处都不要更糟:你会按着肌肉记忆去点。
 */
function useTwoStep(ms = 3000): { armed: boolean; arm: () => void } {
  const [armed, setArmed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  return {
    armed,
    arm: (): void => {
      setArmed(true)
      // 重复点同一颗时把回弹推后,而不是让它按第一次的钟到点收起来。
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setArmed(false), ms)
    }
  }
}

function DeviceRow({ d, online, onRevoke, onRename }: {
  d: RemoteStatus['devices'][number]
  /** 此刻连着吗(判据是心跳还通,见 RemoteStatus.connectedIds)。 */
  online: boolean
  onRevoke: (id: string) => void
  onRename: (id: string, label: string) => void
}): React.JSX.Element {
  const { armed: confirming, arm: ask } = useTwoStep()

  const kind = d.kind === 'iphone' ? '📱' : d.kind === 'ipad' ? '▭' : d.kind === 'android' ? '🤖' : '•'
  const paired = new Date(d.createdAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })

  return (
    <div className={`remote__dev${online ? ' is-online' : ''}`}>
      <span className="remote__dev-kind" aria-hidden="true">{kind}</span>
      <div className="remote__dev-main">
        <input
          className="remote__dev-name"
          defaultValue={d.label}
          onBlur={(e) => { if (e.target.value.trim() && e.target.value !== d.label) onRename(d.id, e.target.value) }}
          aria-label="设备名"
        />
        {/* 副行三样都是**区分**用的:此刻在不在、上次什么时候来的、以及一个绝不会重的短码。
            名字重了(同一款手机配对两次)时,能把两行分开的就只有后面这两样。 */}
        <span className="remote__dev-meta">
          {online ? <span className="remote__dev-live">● 正连着</span> : seenText(d.lastSeenAt)}
          {' · '}{paired} 配对{' · '}<code>{deviceCode(d.id)}</code>
        </span>
      </div>
      <button
        className="btn btn--ghost"
        type="button"
        onClick={() => (confirming ? onRevoke(d.id) : ask())}
      >
        {confirming ? '确认吊销' : '吊销'}
      </button>
    </div>
  )
}

export function RemoteSettings(): React.JSX.Element {
  const [s, setS] = useState<RemoteStatus | null>(null)
  const [offer, setOffer] = useState<PairingOffer | null>(null)
  const [left, setLeft] = useState(0)
  const [busy, setBusy] = useState(false)
  /**
   * 「发一条测试通知」的回话。`null` = 还没点过。
   *
   * 主进程回的就是**一句人话**(见 `RemoteApi.pushTest`)—— 这儿原样显示,不在渲染层再解释
   * 一遍:那几种情况(没人订 / 被苹果拒 / 连不上苹果 / 订阅失效已清)该说的话完全不同,
   * 而把那套判断搬过来就是造第二处真值。
   */
  const [pushSaid, setPushSaid] = useState<string | null>(null)
  const [pushBusy, setPushBusy] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setS(await window.api.remote.status())
    } catch {
      /* 拿不到状态就保持上一次的,别让整页炸掉 */
    }
  }, [])

  useEffect(() => {
    void refresh()
    // 在线设备数、以及「等 ZeroTier」→「跑着」的翻转,都不会主动推过来 —— 这页开着时轮询一下。
    const t = setInterval(() => void refresh(), 3000)
    return () => clearInterval(t)
  }, [refresh])

  // 配对码的倒计时。过期就把二维码撤掉 —— 留一张已经没用的码在屏幕上只会让人白扫。
  useEffect(() => {
    if (!offer) return
    const tick = (): void => {
      const ms = Date.parse(offer.expiresAt) - Date.now()
      if (ms <= 0) { setOffer(null); setLeft(0) } else setLeft(Math.ceil(ms / 1000))
    }
    tick()
    const t = setInterval(tick, 500)
    return () => clearInterval(t)
  }, [offer])

  const patch = async (p: Parameters<typeof window.api.remote.setConfig>[0]): Promise<void> => {
    setBusy(true)
    try {
      setS(await window.api.remote.setConfig(p))
    } finally {
      setBusy(false)
    }
  }

  const pair = async (): Promise<void> => {
    setOffer(await window.api.remote.pair())
  }

  if (!s) return <div className="settings__field"><span className="settings__hint">读取中…</span></div>

  const line = stateLine(s)
  const cfg = s.config
  const running = s.state === 'running'
  const addressPicked = Boolean(cfg.address)
  // 「当前不在线」只在服务确实没跑起来时才说。回环地址不在候选列表里(手机够不到,所以不
  // 推荐),但它绑得上 —— 跑着的时候还标成"不在线"就是撒谎。
  const addressUp = running || s.candidates.some((c) => c.address === cfg.address)
  const online = new Set(s.connectedIds)

  return (
    <>
      {/* ① 总开关 + 状态 */}
      <div className="settings__field" id={fieldId('remote')}>
        <span className="settings__label">手机远程</span>
        <span className="settings__hint">
          打开之后,你的手机在同一个 ZeroTier 网络里就能用浏览器打开 Selena —— 看主对话、跟助理说话、管待办。
          手机<strong>不能</strong>改设置、不能改权限模式;权限确认卡可以在手机上回答,放行也包括在内(选「永久允许」会写进 设置 → 模型 → 额外放行的工具)。
        </span>
        <label className="mcp__flag">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={busy || !s.secureStorage}
            onChange={(e) => void patch({ enabled: e.target.checked })}
          />
          <span>开启手机远程</span>
        </label>
        <span className={`settings__hint ${line.tone === 'ok' ? 'settings__hint--accent' : line.tone === 'bad' ? 'settings__hint--bad' : ''}`}>
          {line.tone === 'ok' ? '✅ ' : line.tone === 'warn' ? '⏳ ' : line.tone === 'bad' ? '⚠️ ' : ''}
          {line.text}
        </span>
        {/* 「连上了但没成」—— 手机说连不上时,答案多半在这儿(而不是在证书或网络上)。 */}
        {s.lastIssue && (
          <span className="settings__hint settings__hint--bad">最近一次没连成:{s.lastIssue}</span>
        )}
        {cfg.enabled && !addressPicked && (
          <span className="settings__hint settings__hint--bad">还没选服务地址 —— 在下面「地址与端口」里选一个(多半是 ZeroTier 那个)。</span>
        )}
      </div>

      {/* ② 配对 */}
      <div className="settings__field" id={fieldId('remote-pair')}>
        <span className="settings__label">扫码配对</span>
        <span className="settings__hint">
          用 iPhone 自带的<strong>相机</strong>扫下面的码(不是在 Selena 里扫)—— 相机会弹一个可点的横幅。
          码 3 分钟有效、用一次就作废。扫不出来就手输下面那串。
        </span>
        {!running && <span className="settings__hint">服务没跑起来,先在上面打开开关。</span>}
        {running && (
          <>
            <div className="mcp__add-actions">
              {/* 已经出了码:「换一个码」降成次要(这时该做的是扫码,不是换码);没码时「生成配对码」才是主操作。 */}
              <button className={offer ? 'btn btn--ghost' : 'btn'} type="button" onClick={() => void pair()}>
                {offer ? '换一个码' : '生成配对码'}
              </button>
              {offer && (
                <button className="btn btn--ghost" type="button" onClick={() => window.api.clipboard.writeText(offer.url)}>
                  复制地址
                </button>
              )}
            </div>
            {offer && (
              <div className="remote__pair">
                {/* 内联 SVG:不受 img-src 约束,而且能缩放/打印 */}
                <div className="remote__qr" dangerouslySetInnerHTML={{ __html: qrSvg(offer.url, { size: 208 }) }} />
                <div className="remote__pair-side">
                  <span className="settings__hint">还剩 {left} 秒</span>
                  <code className="remote__code">{offer.code}</code>
                  <span className="settings__hint">手输时不分大小写。</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/*
        ③ 证书。**曾经写着「可选」,那是错的** —— 2026-08-05 查清:装到主屏时那个图标由系统
        那侧的进程去取,它不认自签 CA、也没有"点一下警告页"这个口子,于是静默失败成首字母灰底。
        页面本身确实不装也能用(点过警告页就是安全上下文,语音输入照常),所以这一栏的措辞得把
        **两件事分开说**:不装 = 能用但没图标。合成一句"可选"就是把人送进一场五轮的排查。
        完整判据记在 src/mobile/index.html 图标那段注释里。
      */}
      <div className="settings__field" id={fieldId('remote-cert')}>
        <span className="settings__label">证书</span>
        <span className="settings__hint">
          <strong>不装也能用,但装到主屏会没有图标。</strong>手机第一次打开会看到 Safari 的证书警告,
          点「继续访问」就行 —— 真机实测过,点过之后就是安全上下文,<strong>语音输入照常工作</strong>
          (getUserMedia 成功,采样率 48 kHz)。
        </span>
        <span className="settings__hint">
          <strong>想要主屏图标就必须装。</strong>「添加到主屏幕」时 iOS 会取两次图:弹面板那次在
          Safari 里(所以分享页上那个图标是对的,很容易误判成"图标没问题"),而点了「添加」之后
          存图那次由系统进程去取 —— 它只认系统信任链,拿不到你点警告页换来的豁免,失败了也不报错,
          结果就是主屏上一个首字母灰底方块。顺带的好处是地址栏不再显示「不安全」。
        </span>
        <span className="settings__hint">
          用手机浏览器打开 <code>{s.url || 'https://<地址>:<端口>'}/ca.crt</code>,或者在电脑上点下面的
          按钮把 <code>ca.crt</code> AirDrop 过去;装完<strong>还要</strong>去{' '}
          <strong>设置 → 通用 → 关于 → 证书信任设置</strong> 里打开它 —— iOS 默认不给自签根证书任何
          信任,漏掉这一步等于没装。装好之后<strong>要换个没加过的地址重新添加一次</strong>:
          Web Clip 的图标按「主机:端口」缓存,同一个地址会直接复用上次那个"没图标"的结果。
        </span>
        <div className="mcp__add-actions">
          <button className="btn btn--ghost" type="button" disabled={!s.cert.ready} onClick={() => void window.api.remote.revealCa()}>
            在访达中显示证书
          </button>
        </div>
        {/*
          指纹。**原生端自己核的是前 16 个字符**(二维码里 `&f=` 带着,对不上就拒绝配对),
          所以正常情况下这一行你永远不用看。它在这儿是为了另一件事:手机上也会显示同一串,
          两边对一眼 —— 那是配对完**事后**还能发现"刚才被中间人了"的唯一一条路。
          顺便也是"这张 CA 是不是我以为的那张"的判据(重新生成过 CA 的话它会变)。
          不是秘密,`/ca.crt` 本来就不鉴权,谁都能下载下来自己算。
        */}
        {s.cert.caSha256 && (
          <>
            <span className="settings__label">证书指纹(SHA-256)</span>
            <code className="remote__fingerprint">{groupHex(s.cert.caSha256)}</code>
            <span className="settings__hint">
              手机上「设置 → 这台电脑」里显示的应当是同一串的<strong>前 16 个字符</strong>(
              <code>{s.cert.caSha256.slice(0, 16)}</code>)。对不上就立刻在下面把那台手机吊销掉。
            </span>
          </>
        )}
      </div>

      {/* ④ 设备 */}
      <div className="settings__field" id={fieldId('remote-devices')}>
        <span className="settings__label">已配对的手机</span>
        {s.devices.length === 0 ? (
          <span className="settings__hint">还没配对过手机。</span>
        ) : (
          <>
            <span className="settings__hint">
              吊销之后那台手机立刻断线,要再用得重新扫码。名字可以就地改 —— 同一款手机配对多次时,
              先看副行的<strong>短码</strong>认出是哪一行,改个名就再也不会认错。
            </span>
            <div className="remote__devs">
              {sortDevices(s.devices, online).map((d) => (
                <DeviceRow
                  key={d.id}
                  d={d}
                  online={online.has(d.id)}
                  onRevoke={(id) => void window.api.remote.revoke(id).then(setS)}
                  onRename={(id, label) => void window.api.remote.renameDevice(id, label).then(setS)}
                />
              ))}
            </div>
            <div className="mcp__add-actions">
              <button className="btn btn--ghost" type="button" onClick={() => void window.api.remote.revokeAll().then(setS)}>
                全部吊销
              </button>
            </div>
          </>
        )}
      </div>

      {/*
        ④.5 通知 —— 摆在设备后面、地址前面:它是"配好设备之后顺手确认一下"的那一步,
        而地址是配一次就不动的东西。

        ⚠️ **开关在手机上,不在这儿。** iOS 的通知权限只能由手机上那次点击换来
        (`Notification.requestPermission()` 必须在用户手势里,见 mobile/src/push.ts),
        电脑这边做不到、也不该做出一个"看起来能开"的开关。这一节能做的只有两件:
        说清怎么开,以及**真推一条**验证它通不通。
      */}
      <div className="settings__field" id={fieldId('remote-push')}>
        <span className="settings__label">通知</span>
        <span className="settings__hint">
          开了之后,<strong>她卡住等你</strong>的时候会推到你手机上:要你放行一张权限卡,或者她想问你一句。
          只有这两件 —— 它们的共同点是<strong>不答就一动不动</strong>,而那是手机唯一能救回来的状态。
        </span>
        <span className="settings__hint">
          <strong>只在你不在电脑前时才推</strong>(90 秒没碰键鼠,或者已经锁屏)。你就坐在这儿的时候,
          电脑上那张卡已经在眼前了,手机再响一次是纯打扰。到点提醒、她主动找你这些<strong>不推</strong> ——
          漏看一条只是晚点知道,不会把活卡死。
        </span>
        <span className="settings__hint">
          <strong>要在手机上开</strong>:手机端「助理」那一屏往下滑,「通知」那一节点「开启」。
          iOS 的规矩是<strong>必须先把 Selena 添加到主屏幕</strong>、从那个图标进来才开得了 ——
          在 Safari 标签页里点,系统会直接拒掉而且不给任何提示。
        </span>
        <div className="mcp__add-actions">
          <button
            className="btn btn--ghost"
            type="button"
            disabled={pushBusy}
            onClick={() => {
              setPushBusy(true)
              setPushSaid(null)
              void window.api.remote
                .pushTest()
                .then(setPushSaid)
                .finally(() => setPushBusy(false))
            }}
          >
            {pushBusy ? '推着…' : '发一条测试通知'}
          </button>
        </div>
        {pushSaid && <span className="settings__hint">{pushSaid}</span>}
      </div>

      {/* ⑤ 地址与端口 —— 配一次就不动,所以排最后 */}
      <div className="settings__field" id={fieldId('remote-network')}>
        <span className="settings__label">地址与端口</span>
        <span className="settings__hint">
          「绑哪儿」和「手机输什么」是两件事。绑一个具体地址 = 只在那块网卡上服务;绑「所有网卡」= 局域网和 ZeroTier
          两个入口同时通,换网络不用改这里。
        </span>
        <label className="butler__jobopt">
          <span className="settings__hint">服务地址</span>
          <select
            className="settings__input"
            value={cfg.address}
            disabled={busy}
            onChange={(e) => void patch({ address: e.target.value })}
          >
            <option value="">(未选择)</option>
            <option value={BIND_ALL}>所有网卡({BIND_ALL})</option>
            {/* 配好的地址此刻不在网卡上时,仍要把它列出来 —— 否则 ZeroTier 一断,
                下拉里就看不到自己配的是哪个,像是设置丢了。 */}
            {!addressUp && cfg.address && cfg.address !== BIND_ALL && (
              <option value={cfg.address}>{cfg.address}(当前不在线)</option>
            )}
            {s.candidates.map((c) => (
              <option key={c.address} value={c.address}>
                {c.address} · {c.iface}
                {c.likelyZeroTier ? '(看着像 ZeroTier)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="butler__jobopt">
          <span className="settings__hint">对外域名</span>
          <input
            className="settings__input"
            type="text"
            placeholder="lan.example.com, zt.example.com"
            defaultValue={cfg.hostnames.join(', ')}
            disabled={busy}
            onBlur={(e) => {
              // 逐个过一遍 coerce 再比对 —— 直接把原文送出去的话,一个打错的名字会被主进程
              // 静默丢掉,而输入框里还留着它:屏幕上写着配好了,服务端根本不认。
              const next = e.target.value
                .split(/[,\s]+/)
                .map(coerceHostname)
                .filter(Boolean)
                .slice(0, MAX_HOSTNAMES)
              // 规范化的结果写回输入框(小写、去掉末尾的点、丢掉不合法的)—— 让人当场看见
              // 服务端到底认了什么,而不是回头对着 403 猜。
              e.target.value = next.join(', ')
              if (next.join(',') !== cfg.hostnames.join(',')) void patch({ hostnames: next })
            }}
          />
        </label>
        <span className="settings__hint">
          留空 = 手机直接用上面那个 IP。填了域名之后手机认的是域名,<strong>IP 怎么变都不用重新配对</strong> ——
          手机上的登录凭据和主屏图标都是按「域名+端口」记的,换一次 IP 就等于换一个身份,得重扫码、重加主屏。
          域名要自己解析到这台电脑(A 记录指内网 IP 就行,不用公网可达)。第一个域名是二维码里那个。
        </span>
        <label className="butler__jobopt">
          <span className="settings__hint">中继地址</span>
          <input
            className="settings__input"
            type="text"
            placeholder="relay.example.com:443"
            defaultValue={cfg.relayHosts.join(', ')}
            disabled={busy}
            onBlur={(e) => {
              // 同上面域名那一格:过一遍 coerce、写回规范化的结果。和直连域名重名的也在这儿就丢掉
              // (主进程的 coerceRemoteConfig 也会丢)—— 不然输入框里留着,服务端却不认。
              const direct = new Set(cfg.hostnames)
              const next = [
                ...new Set(
                  e.target.value
                    .split(/[,\s]+/)
                    .map(coerceRelayHost)
                    .filter((r) => r && !direct.has(splitRelayHost(r, 0).host))
                )
              ].slice(0, MAX_RELAY_HOSTS)
              e.target.value = next.join(', ')
              if (next.join(',') !== cfg.relayHosts.join(',')) void patch({ relayHosts: next })
            }}
          />
        </label>
        <span className="settings__hint">
          备用通道:手机先拨上面的域名和 IP,<strong>2 秒内没连上(或者全失败了)</strong>才拨这里的。
          用来接「手机在外面、够不到这台电脑」的情况 —— 比如一台 NAS 把这个域名的流量转进来。
          格式 <code>域名</code> 或 <code>域名:端口</code>,不写端口就是上面那个端口。
          ⚠️ 中转必须是 <strong>TCP 原样透传</strong>(nginx 用 <code>stream</code>,不是 <code>http</code>):
          在中间解开 HTTPS 再转发的话,手机认不出这台电脑的证书,一律连不上。改完需要手机连上一次才会拿到。
        </span>
        <label className="butler__jobopt">
          <span className="settings__hint">端口</span>
          <input
            className="settings__input butler__timeinput"
            type="number"
            min={1024}
            max={65535}
            defaultValue={cfg.port}
            disabled={busy}
            onBlur={(e) => {
              const v = Number(e.target.value)
              if (Number.isInteger(v) && v >= 1024 && v <= 65535 && v !== cfg.port) void patch({ port: v })
            }}
          />
        </label>
        <span className="settings__hint">
          端口被占时会直接报错停下,<strong>不会自动换一个</strong> —— 悄悄换掉的话,屏幕上那张二维码就指向一个空地方了。
        </span>
      </div>

      {/* ⑥ 自动关闭 */}
      <div className="settings__field" id={fieldId('remote-auto')}>
        <span className="settings__label">自动关闭</span>
        <span className="settings__hint">
          最常见的失效不是被攻击,是用过一次之后端口开了三个星期。
        </span>
        <label className="butler__jobopt">
          <span className="settings__hint">闲置多久自动关(分钟,0 = 不自动关)</span>
          <input
            className="settings__input butler__timeinput"
            type="number"
            min={0}
            max={1440}
            defaultValue={cfg.idleMinutes}
            disabled={busy}
            onBlur={(e) => {
              const v = Number(e.target.value)
              if (Number.isInteger(v) && v >= 0 && v <= 1440 && v !== cfg.idleMinutes) void patch({ idleMinutes: v })
            }}
          />
        </label>
        <label className="mcp__flag">
          <input
            type="checkbox"
            checked={cfg.pauseOnLock}
            disabled={busy}
            onChange={(e) => void patch({ pauseOnLock: e.target.checked })}
          />
          <span>电脑锁屏时暂停(解锁后自动恢复)</span>
        </label>
        <span className="settings__hint">
          代价说清楚:开着这条,就没法"锁着屏从床上派活"了 —— 而且<strong>锁屏那段时间也不会给你推通知</strong>,
          因为推过去你点开也连不上、答不掉那张卡。想让它在锁屏时也能推,把这条关掉。
        </span>
      </div>
    </>
  )
}


/**
 * 药丸面板里的一行设备。
 *
 * 单独成一个组件**只为了那颗两步确认**:确认态是每行自己的事,而 hook 只能在组件里调 ——
 * 把 armed 提到 RemotePill 上做成"哪一行正举着"也行,但那样 6 行共用一个状态,
 * 语义上不如每行自持清楚。
 */
function PopDeviceRow({ d, online, onRevoke }: {
  d: RemoteStatus['devices'][number]
  online: boolean
  onRevoke: (id: string) => void
}): React.JSX.Element {
  const { armed, arm } = useTwoStep()
  return (
    <li className={online ? 'is-online' : ''}>
      <span className="remotepop__devdot" aria-hidden="true" />
      <span className="remotepop__devmain">
        <span className="remotepop__devname">{d.label}</span>
        <span className="remotepop__devmeta">
          {online ? '正连着' : seenText(d.lastSeenAt)} · <code>{deviceCode(d.id)}</code>
        </span>
      </span>
      {/* ⚠️ 两步确认。这颗按钮**当场把那台手机踢下线**,而它就在在线那行的右端 ——
          在这么小的面板里,一次误点和一次有意的点击长得一模一样。 */}
      <button
        type="button"
        className={armed ? 'is-armed' : ''}
        onClick={() => (armed ? onRevoke(d.id) : arm())}
      >
        {armed ? '确认吊销' : '吊销'}
      </button>
    </li>
  )
}

/**
 * 标题栏上那颗远程状态药丸。
 *
 * **只在真有手机连着(或者服务出了事)的时候出现。**
 *
 * 原来是"开着就显示",理由是:一个正在监听端口、允许一台手机驱动有全盘读写和终端权限的
 * AI 的服务,不该只能靠"我记得我打开过"来知道。但那样它几乎永远挂在标题栏上 ——
 * 而**永远亮着的指示灯等于没有指示灯**:用户报的原话是「顶部的手机连接状态不准」,
 * 因为上面写着「手机远程」时手机其实并没有连着(2026-08-04 拍板改成只显示真连着的)。
 *
 * 所以三档:
 *  · 有手机连着 → 「手机 N」(N 是**设备**数,而且判据是心跳还通,见 RemoteStatus.connected);
 *  · 出错 / 等 ZeroTier → 照旧显示。那两档不是"连接状态"而是"这个功能坏了/没就绪",
 *    藏起来只会让人对着一台连不上的手机查半天;
 *  · 开着但没人连 → **整颗不渲染**(和「空的类目整节不渲染」同一条规矩)。
 *    "远程开着没有"仍然查得到:设置 → 连接 → 手机,那一页第一行就写着。
 *
 * 点一下就地展开,上面直接写着连着几台 —— 那是最想一眼确认的事。
 */
// memo:标题栏这颗药丸自己每 5 秒轮询一次(内部 state,memo 管不着,该刷还是刷),但它跟
// App 顶层挂在同一棵树上——流式打字期间 App 每 16ms 重渲一次,`onOpen` 之前是个内联箭头
// 函数,没有 memo 也白搭。现在 App 那边传的是稳定引用(见 App.tsx 的 remotePillOpenStable),
// 配上这层 memo,纯打字期间这颗药丸可以整段跳过重渲染。
export const RemotePill = memo(function RemotePill({ onOpen }: { onOpen: () => void }): React.JSX.Element | null {
  const [st, setSt] = useState<RemoteStatus | null>(null)
  const [open, setOpen] = useState(false)
  // 点外面关 / Esc 关 / 预览让位,统一走 useDismiss(同其它标题栏下拉)。
  //
  // ⚠️ 这儿原来是手写一张 `position: fixed; inset: 0` 的透明 scrim 兜底 —— 而这颗 pill
  // 挂在 `.titlebar` 里,`.titlebar` 整条是 `-webkit-app-region: drag`(拖窗口用)。
  // `-webkit-app-region` 是继承属性,scrim 没有自己声明 no-drag,就把 drag 原样继承了下来,
  // 而它的渲染范围是**整个视口** —— 于是面板开着的时候,全屏任何一下点击都先被 macOS
  // 当成"拖窗口"吞掉,事件根本到不了 scrim 的 onClick。表现就是点哪儿都没反应、Esc 也没
  // 接(这颗组件压根没注册 Escape),像整个 app 卡死。`useDismiss` 不建 scrim,靠文档级
  // pointerdown 判断"点在 ref 外面",同时把 `data-popover-open` 打上去给标题栏摘掉 drag
  // (见 styles.css 那条规则),两个坑一次性绕开。
  const wrapRef = useDismiss<HTMLSpanElement>(open, () => setOpen(false), true)

  useEffect(() => {
    let alive = true
    const tick = (): void => {
      void window.api.remote.status().then((s) => alive && setSt(s))
    }
    tick()
    // 没有推送通道,轮询。5 秒够了 —— 它显示的是"开着没有 / 几台连着",不是实时数据。
    const t = setInterval(tick, 5000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  if (!st || st.state === 'off') return null
  const bad = st.state === 'error'
  const waiting = st.state === 'waiting-network'
  // 跑着、但一台手机都没连 → 不占标题栏。⚠️ 展开着的时候不收(`open`):那是你正在看的
  // 面板,手机恰好这一秒掉线就让整颗连着面板一起消失,读起来像点崩了。
  if (!bad && !waiting && st.connected === 0 && !open) return null
  const online = new Set(st.connectedIds)
  return (
    <span className="remotepill__wrap" ref={wrapRef}>
      {/* ⚠️ 这颗 pill 有一半时间是**报错状态**,而错误详情(`st.message`)只有展开后才看得到 ——
          在此之前它既没有 title 也没有可访问名,读屏软件只念得出"手机远程出错"四个字,
          鼠标悬停也什么都不给。所以 title 直接把那句话带上:不展开也知道坏在哪。 */}
      <button
        type="button"
        className={`remotepill${bad ? ' remotepill--bad' : waiting ? ' remotepill--wait' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={
          bad
            ? `手机远程出错${st.message ? ':' + st.message : ''}`
            : waiting
              ? '在等 ZeroTier 上线'
              : `手机远程跑着 —— ${st.connected} 台连着`
        }
        aria-label={
          bad
            ? `手机远程出错${st.message ? ':' + st.message : ''}`
            : waiting
              ? '手机远程:在等 ZeroTier 上线'
              : `手机远程:${st.connected} 台连着`
        }
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="remotepill__dot" />
        {/* 「手机远程」那一支只在"展开着、而手机刚好这一秒掉线"时出现 —— 见上面那个 early return。 */}
        {bad ? '手机远程出错' : waiting ? '等 ZeroTier' : st.connected > 0 ? `手机 ${st.connected}` : '手机远程'}
      </button>
      {/* 点它**就地展开**,不弹整个设置页 —— 你想知道的("开着没有、谁连着、地址多少")
          就这几行,把人扔进一个十几页的设置面板去找是把简单的事做复杂了。
          真要改配置才有那颗「设置…」。 */}
      {open && (
        <div className="remotepop">
          <div className="remotepop__row">
            <span className="remotepop__k">状态</span>
            <span>{bad ? '出错' : waiting ? '等 ZeroTier 上线' : '跑着'}</span>
          </div>
          {st.url && (
            <div className="remotepop__row">
              <span className="remotepop__k">地址</span>
              <code>{st.url}</code>
            </div>
          )}
          {st.message && <p className="remotepop__msg">{st.message}</p>}
          <div className="remotepop__row">
            <span className="remotepop__k">此刻连着</span>
            <span>{st.connected} 台</span>
          </div>
          {st.devices.length > 0 && (
            /* ⚠️ 这份列表是**已配对的全部**,不只是此刻连着的那些 —— 所以每行必须自己说清楚
               在不在线,否则「此刻连着 1 台」上面跟着六行长得一样的「iPhone」,那句话等于没说
               (2026-08-05 用户报的原话:同一手机多个连接分辨不出来)。
               副行的短码是唯一绝不会重的那样东西:名字能重,配对日期也能同一天。 */
            <ul className="remotepop__list">
              {sortDevices(st.devices, online).map((dv) => (
                <PopDeviceRow
                  key={dv.id}
                  d={dv}
                  online={online.has(dv.id)}
                  onRevoke={(id) => void window.api.remote.revoke(id).then(setSt)}
                />
              ))}
            </ul>
          )}
          <div className="remotepop__acts">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                void window.api.remote.setConfig({ enabled: false }).then(setSt)
              }}
            >
              立刻关闭
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onOpen()
              }}
            >
              设置…
            </button>
          </div>
        </div>
      )}
    </span>
  )
})
