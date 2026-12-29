// 活动采样器的「前台是谁」—— 外部来源的那一份(插件 API 0.1.3,能力 `foreground` + `evidence.imApps`)。
//
// 采样器(activity-sampler.ts)判完核心自己知道的事(离开 / 手机 / 钟 / 会 / 焦点在 Selena 上)之后,
// 还要知道「此刻前台是哪个 App、浏览器开着哪一页」。这一步要往外探测(lsappinfo、AppleScript 读浏览器、
// 「自动化」授权),所以不在核心里做:由插件登记一个提供者,采样器每跳问一次。没有插件 ⇒ 这一跳记「没采到」。
//
// IM 的认法也一样不在核心里:哪些 App 算 IM、叫什么名字,由插件声明(`ctx.evidence.imApps`)。
// 核心只认通用的「IM」一类,不认任何厂商。
//
// 只在内存里:插件每次 activate 重新登记;插件停了,桥替它撤掉。

/** 消毒之后的一次回答(bridge.ts 的 sanitizeForeground 产出)。 */
export interface ForegroundSample {
  app: string
  bundleId?: string
  /** 前台窗口的标题(URL 只剩主机名、密钥抹掉了)。和应用名相同的不带。 */
  title?: string
  tab?: { status: 'ok'; host: string; title: string } | { status: 'denied' | 'unsupported' | 'error' }
}

export type ForegroundProvider = () => Promise<ForegroundSample | null>

/** 插件 → 提供者。Map 保持登记顺序;用最后登记的那个(见 sampleForeground)。 */
const providers = new Map<string, ForegroundProvider>()

/** 登记一个提供者(同一 owner 后登记的顶掉先登记的)。返回注销函数 —— 只注销自己那一份。 */
export function registerForegroundProvider(owner: string, fn: ForegroundProvider): () => void {
  providers.delete(owner) // 先删再放:重新登记的排到最后,成为「最后登记的那个」
  providers.set(owner, fn)
  return () => {
    if (providers.get(owner) === fn) providers.delete(owner)
  }
}

/**
 * 问一次。**只问最后登记的那一个**:几个提供者都去读浏览器的话,同一个授权框会弹好几次,
 * 而两份回答对不上时也没有谁说了算。抛错 / 超时(超时在桥那头)都当 null。
 */
export async function sampleForeground(): Promise<ForegroundSample | null> {
  const fn = [...providers.values()].pop()
  if (!fn) return null
  try {
    return await fn()
  } catch {
    return null
  }
}

// ── IM 应用规则 ─────────────────────────────────────────────────────────────

export interface ImAppRule {
  label: string
  /** 已转小写。 */
  bundleIdContains: string[]
  names: string[]
}

const imRules = new Map<string, ImAppRule[]>()

/** 整份替换某个插件声明的 IM 规则。空数组 = 撤。 */
export function setImApps(owner: string, rules: ImAppRule[]): void {
  if (rules.length) imRules.set(owner, rules)
  else imRules.delete(owner)
}

/**
 * 前台这个 App 是不是哪个插件声明过的 IM:是 ⇒ 那条规则的 `label`;不是 ⇒ null。
 * bundle id 按「包含」比(国内版 / 国际版 / 测试版的 id 各不相同,但都带着同一段),名字按「等于」比。
 */
export function imAppLabel(name: string, bundleId: string): string | null {
  const b = bundleId.toLowerCase()
  for (const rules of imRules.values()) {
    for (const r of rules) {
      if ((b && r.bundleIdContains.some((x) => b.includes(x))) || r.names.includes(name)) return r.label
    }
  }
  return null
}

/** 测试用。 */
export function resetForegroundForTest(): void {
  providers.clear()
  imRules.clear()
}
