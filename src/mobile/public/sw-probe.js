// 「自签证书的这个源能不能注册 Service Worker」—— 真机探针的页面脚本。
//
// 为什么必须真机跑:这个问题在 Mac 上问不出来。Chrome 历史上对证书有错的源即使
// `isSecureContext` 为 true 也拒绝注册 SW,而 WebKit 怎么做**没有任何文档说得准**。
//
// ⚠️ **两种上下文都要各跑一遍**(页面顶上那句提示说的就是这件事)。这不是保险,是被真事教过:
//    主屏图标那次,iOS 取图分两次、两个上下文,而它们的**信任规则不一样** —— 弹分享面板时
//    在 Safari 里取,继承"点过警告页"那份豁免,成功;点了「添加」之后系统那侧再取一次,
//    不认自签 CA,静默失败。于是"在 Safari 里看得见图标"成了一条误导性极强的证据。
//    SW 同理:Safari 标签页里能注册**不等于** standalone 里能注册。

const rows = []

/** 一行读数。`ok`:true 绿、false 红、null 只是事实(没有对错)。 */
function row(label, value, ok = null) {
  rows.push({ label, value: String(value), ok })
}

function render() {
  const box = document.getElementById('out')
  box.innerHTML = rows
    .map((r) => {
      const mark = r.ok === null ? '·' : r.ok ? '✓' : '✗'
      const cls = r.ok === null ? 'nil' : r.ok ? 'yes' : 'no'
      return `<div class="row ${cls}"><span class="mark">${mark}</span><span class="label">${r.label}</span><span class="val">${r.value.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</span></div>`
    })
    .join('')
  // 读数也塞进 textarea —— 手机上长按全选比"复制"按钮可靠(`navigator.clipboard` 本身就要
  // secure context,而"是不是 secure context"恰恰是这次要测的东西之一,不能拿它当工具)。
  document.getElementById('raw').value = rows.map((r) => `${r.ok === null ? '·' : r.ok ? 'OK ' : 'NO '} ${r.label}: ${r.value}`).join('\n')
}

async function run() {
  // ── 上下文:这一遍是在哪儿跑的 ──
  // standalone 的判据给**两个**:`navigator.standalone` 是 iOS 的老写法,display-mode 是标准
  // 写法。两个都报出来,因为哪个在当前 iOS 上准是件会变的事。
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches
  row('跑在哪儿', standalone ? '装到主屏(standalone)' : 'Safari 标签页')
  row('navigator.standalone', window.navigator.standalone)
  row('display-mode: standalone', window.matchMedia('(display-mode: standalone)').matches)
  row('源', location.origin)
  row('UA', navigator.userAgent)

  // ── 前置条件 ──
  // 不是 secure context 的话,下面一切都免谈(`navigator.serviceWorker` 压根不存在),
  // 而且那时得到的"不行"是**关于 secure context 的**,不是关于证书的 —— 两件事别混。
  row('isSecureContext', window.isSecureContext, window.isSecureContext === true)
  const hasApi = 'serviceWorker' in navigator
  row("'serviceWorker' in navigator", hasApi, hasApi)

  // ── 正题:真注册一次 ──
  if (!hasApi) {
    row('register()', '没跑 —— 这个源连 API 都没有(见上一行)', false)
  } else {
    try {
      // scope 刻意钉在一个**空目录**上:那底下一个真实文件都没有,所以即使下面的 unregister
      // 没成,它也拦不到应用的任何请求。(设更**窄**的 scope 不需要 `Service-Worker-Allowed`
      // 头 —— 只有想设得比脚本目录更宽才需要。)
      const reg = await navigator.serviceWorker.register('./sw-probe-worker.js', { scope: './sw-probe-scope/' })
      row('register()', `成了 —— scope=${reg.scope}`, true)
      // ⚠️ **立刻注销**:这是一次探测,不该在手机上留下一个 SW。
      const gone = await reg.unregister()
      row('unregister()', gone ? '注销干净了' : '没注销掉(手动清:设置 → Safari → 清除历史与网站数据)', gone)
    } catch (e) {
      // 错误的 name 和 message 都要 —— `SecurityError` 指向证书/源,`TypeError` 多半是
      // 脚本 404 或 MIME 不对(那是我们自己的问题,不是 iOS 的)。
      row('register()', `被拒:${e && e.name ? e.name : '?'} — ${e && e.message ? e.message : String(e)}`, false)
    }
  }

  // ── 顺手把推送那一半也问清楚 ──
  // 这趟探针的**目的**是推送(SW 只是它的前置条件),所以这几条一起问,免得跑第二趟。
  // 注意:`Notification.requestPermission()` 刻意**不调** —— 那会弹一个系统弹窗,而这一步在
  // 没有 SW 之前问了也没用。这里只报"支不支持"和"此刻是什么状态"。
  row("'PushManager' in window", 'PushManager' in window, 'PushManager' in window)
  row("'Notification' in window", 'Notification' in window, 'Notification' in window)
  row('Notification.permission', 'Notification' in window ? Notification.permission : '(没有这个 API)')

  render()
}

run().catch((e) => {
  row('探针自己挂了', String(e), false)
  render()
})
