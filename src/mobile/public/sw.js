// Selena 的 Service Worker —— **只做推送通知,一个字节都不缓存。**
//
// ⚠️ 这一条是设计,不是"还没做":离线壳(把 index.html 和 assets 缓起来,电脑睡了也能打开
//    界面)是另一件事,它要想清楚缓存哪些、什么时候失效、以及"版本变了怎么让旧壳退场"。
//    在这个文件里顺手加一个 `fetch` 监听是这类事故最常见的起点 —— 一个写错的缓存策略会让
//    手机上永远跑着一版旧代码,而且**没有任何报错**,只有"改的东西在手机上不生效"。
//    真要做离线壳,请另开一轮,并且先想好失效策略。
//
// ━━ iOS 上的硬规矩:每一条 push 都必须弹出通知 ━━
//
// 订阅时我们给的是 `userVisibleOnly: true`(iOS 只接受这个值)。它的含义不是"建议",而是
// **契约**:收到 push 却不 `showNotification()`,系统会认为这个网站在偷偷用推送做后台活动,
// 轻则替我们弹一条"这个网站在后台运行"的系统通知,重则**撤销推送权限**。
// 所以下面那个 handler 里,任何一条失败路径的终点都仍然是一次 `showNotification` ——
// 解析不出正文就弹一句兜底的,绝不能"什么都不做地返回"。

/** 正文解析不出来时弹的那句。**宁可含糊,也不能不弹**(见文件头)。 */
const FALLBACK = { title: 'Selena', body: '有事找你 —— 打开看看。' }

self.addEventListener('install', () => {
  // 立刻接管,不等旧的那个退场。这里没有缓存要迁移,所以 skipWaiting 是安全的 ——
  // 有缓存的那天**不要**照抄这一行(旧壳还在服务着页面时换掉 SW 会撕裂那一页的资源)。
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim())
})

self.addEventListener('push', (e) => {
  // ⚠️ `e.data` 可能是 null:**不带正文的推送是合法的**(我们自己的诊断路径就会发这种,
  //    见 main/web-push.ts 的 `sendPush(…, payload=null)`)。别在这儿假定它有值。
  let n = FALLBACK
  try {
    const raw = e.data ? e.data.json() : null
    if (raw && typeof raw.title === 'string') {
      n = { title: raw.title, body: typeof raw.body === 'string' ? raw.body : '', tag: raw.tag, url: raw.url }
    }
  } catch {
    // 正文不是 JSON / 解密出来是乱码 —— 用兜底那句。**不 return**。
  }
  e.waitUntil(
    self.registration.showNotification(n.title, {
      body: n.body,
      icon: './icon-192.png',
      badge: './icon-192.png',
      // `tag` 让同一件事的多条通知**互相顶掉**而不是堆成一串(她一轮里问三次权限,
      // 通知中心里该只有最新那一条)。没给 tag 就各自独立。
      ...(n.tag ? { tag: n.tag, renotify: true } : {}),
      // 点击时要去哪 —— 交给下面那个 handler。
      data: { url: typeof n.url === 'string' ? n.url : './' }
    })
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const want = (e.notification.data && e.notification.data.url) || './'
  e.waitUntil(
    (async () => {
      // 已经开着就聚焦那一个 —— 再 openWindow 会开出第二个实例。
      // `includeUncontrolled: true` 不能省:PWA 冷启动那一帧还没被这个 SW 接管,
      // 不带这个参数会数不到它,于是"点通知又开了一个"。
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const w of wins) {
        if ('focus' in w) {
          await w.focus()
          // ⚠️ **已经开着的那一页:发条消息告诉它去哪,刻意不 `navigate()`。** 两个理由:
          //   ① `navigate()` 是一次**整页导航** —— WebSocket 断掉、资源重下、对话列表重拉,
          //      而我们要去的只是同一页的另一个 `#`,页面自己切一下就够了;
          //   ② `WindowClient.navigate()` 在 iOS 上支持得不齐(而这个 app 只跑在 iOS 上)。
          //   页面那头收在 `navigator.serviceWorker` 的 message 上(mobile/src/main.ts)。
          //   ⚠️ 这条消息可能落空(页面刚被系统冻结/还没挂上监听),所以**它只是快路径** ——
          //   慢路径是页面重连时 livePrompts() 会把那张卡再投一遍,卡不会因此丢。
          if (want !== './') w.postMessage({ selena: 'goto', url: want })
          return
        }
      }
      // 冷启动:去处直接写在 URL 里,页面开起来自己读(mobile 的 cardTarget)。
      await self.clients.openWindow(want)
    })()
  )
})
