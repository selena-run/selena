// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:语音输入(火山引擎 Seed-ASR)。
// 独立成文件只因它是「设置→输入」里体量小、依赖窄的一块 —— 不代表它和别的面板有耦合。
import { useEffect, useState } from 'react'
import type { SttStatus } from '../../shared/api'
import { fieldId } from './settings-shared'

/** 设置 → 输入 → 语音输入(火山引擎 Seed-ASR):密钥加密存本机,识别在主进程发起。 */
export function VoiceSettings() {
  const [status, setStatus] = useState<SttStatus | null>(null)
  const [appId, setAppId] = useState('')
  const [token, setToken] = useState('')
  const [resourceId, setResourceId] = useState('')
  const [hotwords, setHotwords] = useState('')
  const [saved, setSaved] = useState('')

  const load = (): void => {
    void window.api.stt.status().then((s) => {
      setStatus(s)
      setResourceId(s.resourceId)
      setHotwords(s.hotwords.join(' '))
    })
  }
  useEffect(() => {
    load()
  }, [])

  const secure = status?.available !== false
  const flash = (msg: string): void => {
    setSaved(msg)
    setTimeout(() => setSaved(''), 2000)
  }
  const saveKeys = async (): Promise<void> => {
    if (!appId.trim() && !token.trim()) return
    const ok = await window.api.stt.setCredentials(appId.trim(), token.trim())
    if (ok) {
      setAppId('')
      setToken('')
      load()
      flash('密钥已保存')
    } else {
      // 安全存储不可用,或密钥文件在却读不出来(拒写,免得抹掉另一项)—— 详情在日志里。
      flash('没保存上:安全存储不可用或密钥文件读不出来,详见日志')
    }
  }
  const saveConfig = async (): Promise<void> => {
    await window.api.stt.setConfig({
      resourceId: resourceId.trim(),
      hotwords: hotwords
        .split(/[\s,，、]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    })
    load()
    flash('已保存')
  }

  return (
    <div className="settings__field" id={fieldId('voice')}>
      <span className="settings__label">语音输入(火山引擎 Seed-ASR)</span>
      <span className="settings__hint">
        点输入框旁的麦克风说话,自动转成文字。识别在本机主进程发起、会用你填的热词辅助识别并自动去掉「嗯、那个」这类口水词;密钥加密存于本机,绝不发给页面。需先在
        <a href="https://console.volcengine.com/speech/app" target="_blank" rel="noreferrer">
          {' '}
          火山引擎控制台{' '}
        </a>
        开通「语音识别大模型」并拿到 App ID 与 Access Token。
        {!secure && <b style={{ color: 'var(--err)' }}> 本机不支持安全存储,暂无法保存密钥。</b>}
      </span>

      <div className="mcp__secret">
        <span className="mcp__secret-name">App ID{status?.hasAppId ? ' ✓' : ''}</span>
        <input
          className="settings__input mcp__secret-input"
          type="password"
          placeholder={status?.hasAppId ? '已设置(留空不改)' : '火山 App ID'}
          value={appId}
          disabled={!secure}
          onChange={(e) => setAppId(e.target.value)}
        />
      </div>
      <div className="mcp__secret">
        <span className="mcp__secret-name">Access Token{status?.hasAccessToken ? ' ✓' : ''}</span>
        <input
          className="settings__input mcp__secret-input"
          type="password"
          placeholder={status?.hasAccessToken ? '已设置(留空不改)' : '火山 Access Token'}
          value={token}
          disabled={!secure}
          onChange={(e) => setToken(e.target.value)}
        />
        <button className="mcp__secret-save" type="button" disabled={!secure} onClick={() => void saveKeys()}>
          保存
        </button>
      </div>

      <div className="mcp__secret">
        <span className="mcp__secret-name">Resource ID</span>
        <input
          className="settings__input mcp__secret-input"
          type="text"
          placeholder="volc.seedasr.auc"
          value={resourceId}
          onChange={(e) => setResourceId(e.target.value)}
        />
      </div>
      <div className="mcp__secret">
        <span className="mcp__secret-name">热词(空格分隔)</span>
        <input
          className="settings__input mcp__secret-input"
          type="text"
          placeholder="如:中继 hbbs Selena(总共约 100 字以内)"
          value={hotwords}
          onChange={(e) => setHotwords(e.target.value)}
        />
        <button className="mcp__secret-save" type="button" onClick={() => void saveConfig()}>
          保存
        </button>
      </div>

      <label className="mcp__flag">
        <input
          type="checkbox"
          checked={status?.mobileDirect !== false}
          onChange={(e) => {
            void window.api.stt.setConfig({ mobileDirect: e.target.checked }).then(load)
          }}
        />
        <span>
          手机端直连火山识别(默认开)。开着更稳 —— 这台电脑去火山的路可能被 VPN 间歇性掐断,手机网络没这问题。
          代价:连上的手机会**取走 App ID 与 Access Token**(火山只有长期密钥,没有短期凭据可签);手机端只放内存、刷新即失效、不落盘。
          关掉就退回「手机录音传回电脑、电脑识别」。
        </span>
      </label>
      {saved && (
        <span className="settings__hint" style={{ color: 'var(--ok, #3a3)' }}>
          {saved}
        </span>
      )}
    </div>
  )
}
