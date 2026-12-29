// 设置→通用 最上面那几项(个人信息):名字 / 联系邮箱 / 职位。
//
// 这些值原来都写死在代码里(题注里的名字、VAPID 的 mailto、告警裁判提示词里的「SRE」)。
// 形状与校验见 shared/profile.ts,落盘与下游(VAPID 等)见 main/profile.ts。
//
// 文本框都是「失焦才提交」:逐键提交会让主进程的 coerce(trim、换行压空格)在用户还没打完
// 时就把字吃掉。提交后用主进程回的那份覆盖本地草稿 —— 被丢掉的值当场看得见,不会默默留在框里
// 假装存上了。

import { useEffect, useState } from 'react'
import type { UserProfile } from '../../shared/profile'
import { MAX_PROFILE_EMAIL, MAX_PROFILE_NAME, MAX_PROFILE_ROLE } from '../../shared/profile'
import { fieldId } from './settings-shared'
import { useProfile } from './use-profile'

type Draft = { name: string; email: string; role: string }

const toDraft = (p: UserProfile): Draft => ({
  name: p.name,
  email: p.email,
  role: p.role
})

export function ProfileSettings(): React.JSX.Element {
  const profile = useProfile()
  const [d, setD] = useState<Draft>(() => toDraft(profile))
  // 别处(另一扇窗)改了,或者主进程 coerce 改写了值:以落盘那份为准。
  useEffect(() => setD(toDraft(profile)), [profile])

  const [badEmail, setBadEmail] = useState('')

  const commit = (): void => {
    const want: UserProfile = { name: d.name, email: d.email, role: d.role }
    void window.api.profile.set(want).then((saved) => {
      setD(toDraft(saved))
      setBadEmail(want.email.trim() !== '' && saved.email === '' ? want.email.trim() : '')
    })
  }
  const field =
    (k: keyof Draft) =>
    (e: React.ChangeEvent<HTMLInputElement>): void =>
      setD((x) => ({ ...x, [k]: e.target.value }))
  const enterBlurs = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
  }

  return (
    <>
      <div className="settings__field" id={fieldId('profile-name')}>
        <span className="settings__label">名字</span>
        <span className="settings__hint">
          {"顶栏字标下的题注(「<名字>'s Chatelaine」,手账皮是「<名字> 的工作手账」)和手账皮气泡上的署名用它。留空就显示「Your Chatelaine」「工作手账」。"}
        </span>
        <input
          className="settings__input"
          type="text"
          maxLength={MAX_PROFILE_NAME}
          value={d.name}
          onChange={field('name')}
          onBlur={commit}
          onKeyDown={enterBlurs}
        />
      </div>

      <div className="settings__field" id={fieldId('profile-email')}>
        <span className="settings__label">联系邮箱</span>
        <span className="settings__hint">
          只用在一处:手机网页版推送(Web Push)要求发送方留一个联系地址,推送服务出问题时会写信到这里。留空就用占位地址
          noreply@example.com,推送照常能用。
        </span>
        <input
          className="settings__input"
          type="email"
          maxLength={MAX_PROFILE_EMAIL}
          placeholder="you@example.com"
          value={d.email}
          onChange={field('email')}
          onBlur={commit}
          onKeyDown={enterBlurs}
        />
        {badEmail && <span className="settings__hint">「{badEmail}」不像一个邮箱地址,没有保存。</span>}
      </div>

      <div className="settings__field" id={fieldId('profile-role')}>
        <span className="settings__label">职位</span>
        <span className="settings__hint">
          {'助理筛线上告警时,会告诉模型「你在帮一位<职位>过滤告警」—— 它据此判断哪些告警和你有关。留空就不提角色。'}
        </span>
        <input
          className="settings__input"
          type="text"
          maxLength={MAX_PROFILE_ROLE}
          placeholder="SRE / 后端工程师 / …"
          value={d.role}
          onChange={field('role')}
          onBlur={commit}
          onKeyDown={enterBlurs}
        />
      </div>
    </>
  )
}
