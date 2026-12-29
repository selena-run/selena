// 「个人」设置(设置→使用→个人):原来写死在代码里的「我」—— 名字、联系邮箱、职位。
//
// 落盘在主进程的 userData/profile.json(main/profile.ts)。这里只放形状、coerce 和几个纯函数,
// 渲染层和主进程共用。
//
// ⚠️ 所有字段**默认都是空的**。代码里不再出现任何一个人的名字、邮箱、账户名 —— 空的时候
// 每个用到它的地方都有自己的中性说法(见下面几个 helper),不是拿某个人的值兜底。

export interface UserProfile {
  /** 显示名:品牌题注、手账皮气泡上的署名。空 = 不署名(题注用中性说法)。 */
  name: string
  /** 联系邮箱:Web Push 的 VAPID subject(推送服务出问题时联系的人)。空 = 用占位地址。 */
  email: string
  /** 职位 / 角色:告警过滤提示词里「你在帮一位 X 过滤告警」那个 X。空 = 不写角色。 */
  role: string
}

export function emptyProfile(): UserProfile {
  return { name: '', email: '', role: '' }
}

export const MAX_PROFILE_NAME = 40
export const MAX_PROFILE_ROLE = 40
export const MAX_PROFILE_EMAIL = 120

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function str(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  return v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
}

/** UNTRUSTED → UserProfile。认不出来的字段一律落空值,不抛。 */
export function coerceProfile(raw: unknown): UserProfile {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const email = str(o['email'], MAX_PROFILE_EMAIL)
  return {
    name: str(o['name'], MAX_PROFILE_NAME),
    email: EMAIL_RE.test(email) ? email : '',
    role: str(o['role'], MAX_PROFILE_ROLE)
  }
}

/** 品牌英文题注(selena 皮的顶栏 / 秘书抽屉 / 关于页)。 */
export function chatelaineTagline(name: string): string {
  return name ? `${name}'s Chatelaine` : 'Your Chatelaine'
}

/** 告警过滤提示词里称呼他的那半句。 */
export function roleClause(role: string): string {
  if (!role) return '他'
  // 中西文之间留个空格(「一位 SRE」),中文职位直接接(「一位后端工程师」)。
  return /^[A-Za-z0-9]/.test(role) ? `一位 ${role}` : `一位${role}`
}
