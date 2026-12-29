// 「点了这条通知,该把人送到哪儿」—— 系统通知的**去处**,一个跨进程的小联合。
//
// 为什么是数据(一个可校验的联合)而不是回调:发通知的地方一多半在主进程(到点提醒、秘书
// 「需要你关注」、她的 push_notice),而"切到哪个页面"只有渲染层做得到 —— 中间隔着一次 IPC,
// 载荷只能是数据。
//
// **这个文件的真正职责是让后面新加的通知不会漏接。** 通知的种类只会继续加,而"加了一种通知却
// 忘了说它点开去哪"是一类看不见的失效(表现只是"点了没反应",没有任何报错)。所以链路上压了
// 三道**编译期**闸,一道都不靠人记得:
//   ① `systemNotify` 的 `target` 是**必填**参数 —— 新写一条通知时 TS 当场逼你回答"点了去哪";
//      确实没有更精确去处的,显式写 `{ kind: 'app' }`(只把窗口叫到前台),那是一个决定,不是遗漏。
//   ② 下面的 `CHECKS` 是按 `NavTarget['kind']` 展开的 mapped type —— 联合里加一个成员而不给它
//      写校验,这张表编译不过。
//   ③ 渲染层的 `navigateTo` 用穷尽 switch(`default` 里赋给 `never`)—— 加了 kind 忘了接就编译不过。
//
// 加一种去处 = 改这个文件的联合 + 补 `CHECKS` 一行 + 渲染层 switch 补一个 case。三处都由编译器点名。

import { isPanelId, type PluginPanelAt } from './plugins'

/**
 * 通知点开之后界面该落在哪儿。
 *
 * ⚠️ 只放**跨进程稳定**的标识:`tabId` 是渲染层自己生成的(`tab-3`),所以只有渲染层发起的通知
 * (轮结束)能带它;主进程发起的那些只能说语义去处(秘书 / 待办),不能假装知道 tab。
 */
export type NavTarget =
  /** 只把窗口叫到前台,界面不动 —— 「这条没有更精确的去处」的**显式**写法。 */
  | { kind: 'app' }
  /** 切到某条对话(轮结束/出错)。tab 在别的项目里时,渲染层会先切项目。 */
  | { kind: 'chat'; tabId: string }
  /** 摊开 ✦ 秘书抽屉 —— 她说的话、「需要你关注」那张清单都在那儿(也是唯一能把它们办掉的地方)。 */
  | { kind: 'butler' }
  /**
   * 打开待办视图;带 `taskId` 就顺带选中那一条(到点/截止提醒)。
   *
   * `create` 是另一条入口:通知中心小组件那个 `+`(`selena://task/new`,见 main/selena-url.ts)
   * —— 开一张空白待办,光标落在标题里。**两个字段不会同时给**(一个是"看这条已有的",
   * 一个是"开一条新的"),但这里不用类型去禁,渲染层那侧是先 taskId 后 create 的顺序。
   */
  | { kind: 'tasks'; taskId?: string; create?: true }
  /** 打开某个项目上的插件面板。项目没打开就先打开它;打不开落到插件详情页,写明原因(panel-jump.ts)。 */
  | ({ kind: 'plugin-panel' } & PluginPanelAt)

/**
 * 每种去处的载荷校验。**IPC 载荷来自另一个进程,进状态机之前必须过一道**(同 panels.ts 的
 * `isPanelId`)。写成 mapped type 而不是 switch,是为了让"加了 kind 却没写校验"变成编译错误。
 */
const CHECKS: { [K in NavTarget['kind']]: (t: Record<string, unknown>) => boolean } = {
  app: () => true,
  butler: () => true,
  chat: (t) => typeof t['tabId'] === 'string' && t['tabId'].length > 0,
  tasks: (t) =>
    (t['taskId'] === undefined || (typeof t['taskId'] === 'string' && t['taskId'].length > 0)) &&
    // `create` 只认 `true`:这条载荷的来源之一是 URL scheme(任何进程都能打过来),
    // 放行 truthy 就等于放行任意值 —— 校验的意义全在"只认写得出来的那一个"。
    (t['create'] === undefined || t['create'] === true),
  'plugin-panel': (t) => isPanelId(t['panel']) && [t['plugin'], t['projectId']].every((x) => typeof x === 'string' && x.length > 0)
}

/** 去处的全集(顺序无意义)。由 {@link CHECKS} 派生,不会和联合走散。 */
export const NAV_KINDS = Object.keys(CHECKS) as NavTarget['kind'][]

/** 这坨东西是不是一个能用的去处。不是就丢掉 —— 通知点击是尽力而为,不值得为它抛。 */
export function isNavTarget(v: unknown): v is NavTarget {
  if (!v || typeof v !== 'object') return false
  const t = v as Record<string, unknown>
  const kind = t['kind']
  // ⚠️ 必须是**自有属性**:`'constructor' in CHECKS` 是真(原型链上的),那样
  // `{ kind: 'constructor' }` 会被放行,而它取到的"校验函数"是 Object 的构造器 —— 调一下返回
  // 一个对象,truthy,于是一坨垃圾载荷就成了合法去处。
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(CHECKS, kind)) return false
  return CHECKS[kind as NavTarget['kind']](t)
}
