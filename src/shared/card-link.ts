// 「点开这条推送,该落在哪张卡上」—— 电脑和手机之间的**一行契约**。
//
// 为什么值得一个文件:这个格式有**两个使用者、在两个进程里**,而且它们之间只有一根字符串:
// 主进程写(push-stuck.ts 拼进通知的 `url`),手机端读(mobile/src/main.ts 冷启动读 hash、
// 或收 SW 的消息)。两边各写一个字面量的话,写歪了的表现是**点开通知 app 起来了、然后什么都
// 不发生** —— 没有报错、没有日志,而且两边看各自的代码都对。所以格式收成一处、由单测钉住。
//
// ⚠️ 别和 `shared/nav.ts` 搞混,它们是两件事:
//   · `nav.ts` 的 `NavTarget` 是**桌面**的去处(主进程 → 渲染层,一次 IPC 的载荷,能表达
//     秘书/待办/某条对话等等);
//   · 这里是**手机**的去处,而且只有一种可能 —— 一张停泊的卡必然属于某一段对话
//     (`park()` 只被 agent 会话调用,`runId` 就是那段对话的 id)。
//   哪天手机也要"点开通知去待办",那时该做的是把 `NavTarget` 序列化进这个 fragment,
//   而不是在这儿加第二种自制格式。
//
// ⚠️ 用 `card=` 而不是 `p=`:`p=` 已经被**一次性配对码**占了(net.ts 的 `takePairingCode`),
//    撞上就会让扫码进来的那条路和点通知进来的那条路互相吃掉对方的参数。

/** fragment 里的键。两边都从这儿取,不许各写一个字面量。 */
const KEY = 'card'

/**
 * 那段对话 → 通知点开后要去的地址。
 *
 * 回的是**相对**地址(`./…`):它会被 SW 的 `openWindow` 按 scope 解析,而 scope 跟着部署路径走
 * (vite 的 `base: './'`,见 vite.mobile.config.ts)—— 写死 `/` 就把 app 钉在了根目录上。
 *
 * `runId` 给空 ⇒ 回 `'./'`,也就是"只把 app 打开,别的不管"。刻意不抛:通知是尽力而为的东西,
 * 为一个缺失的 id 让整条推送发不出去,方向错了。
 */
export function cardLink(runId: string): string {
  const id = runId.trim()
  return id ? `./#${KEY}=${encodeURIComponent(id)}` : './'
}

/**
 * 反过来:从一个地址(或光一段 `location.hash`)里取出那段对话的 id。取不出回 `null`。
 *
 * 刻意**只认 fragment**、而且容得下前后有别的参数(`#dbg&card=tab-3` 这种 —— `#dbg` 是
 * main.ts 里那块真机读数的开关,人确实会两个一起带)。
 */
export function cardTarget(urlOrHash: string): string | null {
  const m = new RegExp(`[#&]${KEY}=([^&]+)`).exec(urlOrHash)
  if (!m) return null
  try {
    // ⚠️ 坏掉的 `%` 序列会让 decodeURIComponent **抛** —— 而这条路上的输入来自一条
    //    通知的 data(存了一段时间、可能是旧版本写的)。抛出去就是点一下通知整页白掉。
    const id = decodeURIComponent(m[1]).trim()
    return id || null
  } catch {
    return null
  }
}

// ── 「点开这条推送 = 我回应了这件事」──────────────────────────────────────────────
//
// 同一根字符串上的第二件事,刻意放在同一个文件里:格式歪了的失效方式和上面一模一样
// (点开通知 app 起来了、然后什么都不发生,两边看代码都对),所以守它的方式也该一模一样。
//
// ⚠️ 这是个**副作用**,不是去处 —— 别和 `card=` 搞混:`card=` 说的是"落在哪张卡上",
// 这个说的是"顺手把这件事标成我回应过了"。两个参数可以同时出现,互不干扰
// (正则都只认自己那个键)。所以文件头那条「别在这儿加第二种去处格式」的警告在这儿不适用。

/** ack 参数的键。同 `card`,两边都从这儿取。 */
const ACK_KEY = 'ack'

/**
 * 事件键 → 推送点开后要去的地址(`./#ack=<key>`)。
 *
 * 和 `cardLink` 同样回**相对**地址(理由见那儿)。`key` 给空 ⇒ 回 `'./'`:
 * 只把 app 打开,不假装能 ack 一件没有名字的事。
 */
export function eventAckLink(eventKey: string): string {
  const k = eventKey.trim()
  return k ? `./#${ACK_KEY}=${encodeURIComponent(k)}` : './'
}

/** 反过来:从地址(或光一段 hash)里取出那个事件键。取不出回 `null`。 */
export function eventAckTarget(urlOrHash: string): string | null {
  const m = new RegExp(`[#&]${ACK_KEY}=([^&]+)`).exec(urlOrHash)
  if (!m) return null
  try {
    // 同 cardTarget:坏掉的 `%` 序列会抛,而抛出去就是点一下推送整页白掉。
    const k = decodeURIComponent(m[1]).trim()
    return k || null
  } catch {
    return null
  }
}
