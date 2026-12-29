// 外部集成(第一家在 src/main/integrations/ 下)和渲染层之间的**通用**视图模型。
//
// 渲染层只认这里的形状,不认任何一家集成(外部集成插槽的设计,§8.3):
// 文案、按钮、表单、确认卡全部由主进程里的集成拼好发过来,渲染层照着画、点了把按钮 id 送回去。
// 所以这份文件里不出现任何一家的名字,将来接 Jira 或别的系统,渲染层一行都不用改。

/** 颜色语义。具体颜色由皮决定(styles.css 的 .integ-tone--*)。 */
export type IntegTone = 'ok' | 'pending' | 'remote' | 'overdue' | 'muted' | 'bad' | 'warn' | 'accent'

export interface IntegrationInfo {
  id: string
  /** 给人看的名字(设置页左栏、图层标题)。 */
  name: string
  /** 一个字的标记(行上角标、图层横条前面那一枚)。 */
  glyph: string
  /** 设置搜索的别名词。 */
  alias?: string
  connected: boolean
  /** 周视图图层开着没有。 */
  layer: boolean
  /** 设置页怎么挂:页名 / 搜索条目。缺省 = 页名就是 `name`,搜索只认名字 + alias。 */
  page?: IntegSettingsPage
  /** 有没有设置卡。有 = 设置左栏「插件」组里自己占一页;没有 = 不占页,搜它的名字落到「插件管理」。 */
  settings: boolean
}

/** 设置搜索的一条:搜到了落到哪。`anchor` 对上设置卡里 section 块的 `anchor`;不给就只跳到那一页。 */
export interface IntegSettingsEntry {
  label: string
  anchor?: string
  alias?: string
}

/**
 * 集成在设置里的落点(方案 §4.5「设置页表」)。
 * 有设置卡的插件一律在左栏「插件」组里自己占一页(2026-12-20 起,原来的「集成」兜底页去掉了)。
 * `name` = 左栏上的页名(2–3 个字,同核心页的规矩);不给就用插件登记的名字。
 * `index`:设置搜索里多出这几条,点了切到那页、滚到那个 section。
 */
export interface IntegSettingsPage {
  name?: string
  index?: IntegSettingsEntry[]
}

/** 行上的角标。 */
export interface IntegBadge {
  integrationId: string
  glyph: string
  text: string
  tone: IntegTone
  title?: string
}

export interface IntegButton {
  /**
   * 动作 id,原样送回 runAction。两个保留的:
   *  · `dialog.close` = 「取消」:卡忙着(别的按钮在等回包)也能按,模态当场收起,同时送回来让你扔掉这张卡的状态;
   *    先前那一趟的结果晚到时卡已经不在了,不会再弹出来。
   *  · `dialog.refresh` = 带 `refresh` 的字段改了(渲染层自己发,不用放成按钮)。刷新回来的同一张卡
   *    不会清掉用户正在填、你没回显的字段;但**提交**(其余按钮)送过去的值,回来的卡清掉就照清掉。
   */
  id: string
  label: string
  /** 'link' = 没有框的文字按钮,给不常点的入口用。 */
  tone?: 'primary' | 'ghost' | 'danger' | 'link'
  /** 开关类按钮此刻是开着的。 */
  active?: boolean
  /** 有值 = 在浏览器打开这个地址,不走动作。 */
  href?: string
  /** 这颗按钮自己带的参数(和表单值一起送回去)。 */
  input?: Record<string, unknown>
  disabled?: boolean
  title?: string
  /** 后台跑:按了不锁整张卡(其余按钮、输入照常能用),只这一颗显示忙。装包、起模拟器这类等得久的。 */
  background?: boolean
  /**
   * 按下后先在按钮旁边展开这句确认,再点 `label` 那颗才真的发出去。展开之后卡换了、而且这颗按钮的
   * `id` / `input` / `confirm` 有变化,确认自动收起 —— 不会看着 A 按下去、发出去的是 B。
   * 要填原因的操作别用它,回一张表单卡。
   */
  confirm?: { text: string; label: string }
  /** 到这个时刻(毫秒时间戳)之前不能按,按钮上显示剩余时间。只给一个时刻,倒计时渲染层自己走。 */
  enableAt?: number
}

/** note 的行内片段(一句话里夹一段代码 / 加粗)。 */
export interface IntegTextPart {
  text: string
  code?: boolean
  strong?: boolean
}

/** progress 块的一步。 */
export interface IntegStep {
  label: string
  state: 'done' | 'now' | 'todo'
}

/** list 块的一项。项上的按钮按下时,`input.itemId` 自动带上这一项的 id。 */
export interface IntegListItem {
  id: string
  title: string
  sub?: string
  badge?: { text: string; tone: IntegTone }
  note?: string
  buttons?: IntegButton[]
}

/** tags 块的一枚。 */
export interface IntegTag {
  value: string
  badge?: { text: string; tone: IntegTone }
}

/**
 * drop 块交回来的一个文件(`input.files[]`)。落了盘的给 `path`(插件自己读);
 * 粘贴 / 从网页拖来的没有路径,给 `data`(base64),受块上 `maxBytes` 限制。
 */
export interface IntegDroppedFile {
  name: string
  size: number
  type: string
  path?: string
  data?: string
}

export interface IntegRow {
  k: string
  v: string
  tone?: IntegTone
  /** 第二行小字。 */
  sub?: string
  /** 改前的值画删除线(「12/22–12/23 → 12/23–12/24」的前半)。 */
  from?: string
}

export interface IntegOption {
  value: string
  label: string
  disabled?: boolean
  hint?: string
}

export interface IntegChoiceGroup {
  title: string
  sub?: string
  items: Array<IntegOption & { sub?: string }>
}

export interface IntegTableRow {
  id: string
  checked: boolean
  title: string
  action: string
  /** 去向:可选的下拉;没有就显示 targetText。 */
  target?: { value: string; options: IntegOption[] }
  targetText?: string
  /** 排期:可改的起止日(YYYY-MM-DD)。 */
  range?: { start: string; end: string }
  /** 只读的排期文案(改前 → 改后)。 */
  rangeText?: string
  disabled?: boolean
}

/** lanes 块的一段。 */
export interface IntegLane {
  label: string
  /** 从左到右,相同状态的连续几格写成一项。 */
  cells: Array<{ state: 'todo' | 'now' | 'done' | 'bad'; n: number }>
  /** 正在进行的那一段,名字加粗。 */
  current?: boolean
}

/** trend 块的一条对比曲线。两组数等长、同一个时间轴,没有数的时刻填 null。 */
export interface IntegTrendItem {
  label: string
  unit?: string
  /** 新的那组(彩色)。最后一个有数的值就是标题旁的大字。 */
  fresh: Array<number | null>
  /** 拿来比的那组(灰色)。 */
  base: Array<number | null>
  /** 上限,离得近时画一条虚线。 */
  limit?: number
}

/** pane 里能放的块:只看、不带输入和按钮。 */
export type IntegPaneBlock =
  /** 一步一步的清单,每步一行。 */
  | { kind: 'steps'; items: Array<{ state: 'done' | 'bad' | 'now' | 'todo' | 'info'; text: string; sub?: string }> }
  | {
      /** 新旧对比曲线,一样一条,共用时间轴;指着哪一刻,几条一起报那一刻的数。 */
      kind: 'trend'
      items: IntegTrendItem[]
      /** 第一个点的时刻(毫秒)和两点之间隔多久。 */
      from: number
      step: number
      /** 图例上两组各叫什么。 */
      /** `base` 不写 = 只有一条线,不画第二条的图例。 */
      legend: { fresh: string; base?: string }
      /** 标一条竖线(「15:21 第 1 批换好」)。 */
      mark?: { at: number; text: string }
    }
  /** 一段代码或改动,增删的行带底色。 */
  | { kind: 'patch'; lines: Array<{ op?: 'add' | 'del'; text: string }> }

export type IntegBlock =
  | IntegPaneBlock
  /** 一句结论 + 一句补充。`minor` = 次一级的一条(左边一道色条),几条并列时用。 */
  | { kind: 'say'; title: string; text?: string; tone?: IntegTone; minor?: boolean }
  /** 分段的格子条:一段一批,一格一个。`stopAfter` = 在第几段(从 1 数)后面画一条停止线。 */
  | { kind: 'lanes'; lanes: IntegLane[]; stopAfter?: number }
  /**
   * 占满面板剩下的高度,放此刻最值得看的一样。地方不够时里面自己缩,再不够整块不出 ——
   * 别把非看不可的东西只放在这里。一张卡最多一个。
   */
  | { kind: 'pane'; title: string; blocks: IntegPaneBlock[] }
  | { kind: 'rows'; rows: IntegRow[] }
  | {
      /**
       * 一段滚动日志。**只在面板卡里有**(别处的卡写了会被丢掉)。这里只占位置,
       * 内容由插件用 `panel.log(id).append(...)` 送,换卡不影响已经送到的。
       */
      kind: 'log'
      /** 流的名字:字母、数字、`_`、`-`。一张卡最多 4 条,不能重。 */
      id: string
      title?: string
      /** 'fill' = 占满剩下的高度(缺省);数字 = 几行。 */
      height?: 'fill' | number
    }
  | {
      kind: 'note'
      text: string
      tone?: IntegTone
      /** 有就按片段画(text 仍要给,当纯文本兜底 / 搜索用)。 */
      parts?: IntegTextPart[]
    }
  | { kind: 'code'; text: string; hint?: string }
  | { kind: 'tabs'; name: string; value: string; options: IntegOption[] }
  | {
      kind: 'field'
      name: string
      label: string
      type: 'text' | 'select' | 'date' | 'checkbox' | 'number'
      /** checkbox 是 boolean,其余都是字符串(number 也是,空串 = 没填)。 */
      value: string | boolean
      options?: IntegOption[]
      hint?: string
      placeholder?: string
      /** 改了要回主进程重算整张表(联动下拉、设置项即时保存)。 */
      refresh?: boolean
      disabled?: boolean
      /** number:单位(画在框后面)和上下限。 */
      unit?: string
      min?: number
      max?: number
      /** text:回车 = 按这个动作 id(带上全部表单值)。 */
      submitOnEnter?: string
      /** checkbox:不占标签列,和相邻的 inline 勾选框排成一行。 */
      inline?: boolean
    }
  | { kind: 'search'; name: string; value: string; placeholder?: string }
  | { kind: 'choices'; name: string; value: string; groups: IntegChoiceGroup[]; empty?: string; refresh?: boolean }
  | { kind: 'table'; name: string; columns: string[]; rows: IntegTableRow[] }
  | { kind: 'results'; items: Array<{ tone: IntegTone; label: string; text: string }> }
  | { kind: 'buttons'; buttons: IntegButton[] }
  /** 分节标题。`anchor` 给设置搜索当落点(渲染成 `integ:<集成>:<anchor>` 的 id)。 */
  | { kind: 'section'; title: string; pill?: { text: string; tone: IntegTone }; anchor?: string }
  /** 进度:有 ratio 画进度条(0~1),没有画不定进度;steps 画成一串步骤。 */
  | { kind: 'progress'; ratio?: number; text?: string; steps?: IntegStep[] }
  /** 图片:只收 data:image/(png|jpeg|gif|webp);base64(渲染层不去外面取图)。 */
  | { kind: 'image'; src: string; alt: string; caption?: string }
  | { kind: 'list'; items: IntegListItem[]; empty?: string }
  /**
   * 一组可增删的标签。增删走动作:`tags.add` / `tags.remove`,`input = { name, value }`。
   * 不进表单值 —— 由插件存,回一张新卡。
   */
  | { kind: 'tags'; name: string; items: IntegTag[]; placeholder?: string; max?: number }
  /**
   * 拖放 / 点选 / 粘贴文件。交回 `action`,`input = { files: IntegDroppedFile[] }`。
   * `accept` 是扩展名(`.apk`)或 MIME(`image/*`);`paste` = 也收剪贴板里的图。
   */
  | { kind: 'drop'; action: string; label: string; hint?: string; accept: string[]; paste?: boolean; maxBytes?: number }

/** 一张卡 / 一张表 / 设置页的一块。主进程持有它的状态,渲染层只画。 */
export interface IntegDialog {
  integrationId: string
  /** 实例 id:表单改动、按钮点击都带着它回去。 */
  id: string
  title: string
  subtitle?: string
  /** 左上那枚标记。 */
  glyph?: string
  /** 标题旁的状态签。 */
  status?: { text: string; tone: IntegTone }
  blocks: IntegBlock[]
  buttons: IntegButton[]
  /** 标题旁边的切换(「pre / online」)。改了就回 `dialog.refresh`,值在 `values[name]` 里。 */
  picker?: { name: string; label: string; value: string; options: IntegOption[] }
  /**
   * 贴在最底下的一行输入,**只在面板卡里有**。回车 = 按 `action`,`input = { text }`,不锁卡;发出去就清空。
   */
  ask?: { action: string; placeholder: string; disabled?: boolean }
  /** 底栏左边那句小字(「会以你的身份新建一个子任务」)。 */
  footnote?: string
  /** 宽表(批量单)。 */
  wide?: boolean
  /** 有值 = 每隔这么久自己刷新一次(等授权时)。 */
  pollMs?: number
  /**
   * 这张卡属于哪个面板实例(`<面板 id>@<项目 id>`)。**主进程盖的章**,插件自己填的会被清洗掉。
   * 它是卡身份的一部分(同一个插件在两个项目里的面板,卡 id 天然相同),卡上的动作也按它送回原来的面板。
   */
  panel?: string
}

/** 表单值。字段名 → 值;表格行是 `row:<id>:on|target|start|end`。 */
export type IntegValues = Record<string, string | boolean>

export interface IntegActionRequest {
  integrationId: string
  actionId: string
  taskId?: string
  dialogId?: string
  /** 从哪个面板实例的卡上点出来的(见 `IntegDialog.panel`)。 */
  panel?: string
  values?: IntegValues
  input?: Record<string, unknown>
}

export type IntegActionResult =
  | { kind: 'dialog'; dialog: IntegDialog }
  | { kind: 'close'; toast?: string }
  | { kind: 'error'; message: string; reauth?: boolean }

/** 一条待办在详情里的那一节(就是一张不带外框的卡)。 */
export type IntegSection = IntegDialog

/** 底部弹出的提示条(本地改了排期 / 勾完成时问一句 / 对话里出了草稿)。 */
export interface IntegPrompt {
  id: string
  integrationId: string
  glyph: string
  text: string
  buttons: IntegButton[]
  taskId?: string
  /** 几毫秒后自己收起;不给 = 一直挂着直到点了。 */
  ttlMs?: number
}

/** 周视图图层上的一条横条。只显示,不能拖。 */
export interface IntegLayerBar {
  id: string
  title: string
  sub?: string
  /** YYYY-MM-DD,含。 */
  start: string
  end: string
  /** linked 已关联 / mine 我的未关联 / overdue 逾期 / others 别人的。 */
  tone: 'linked' | 'mine' | 'overdue' | 'others'
  /** 已关联的:点了打开这条待办。 */
  taskId?: string
  /** 未关联的:点了弹小卡,上面是这几颗。 */
  buttons?: IntegButton[]
}

export interface IntegLayer {
  integrationId: string
  name: string
  glyph: string
  bars: IntegLayerBar[]
  /** 读失败时的一句话(不让图层默默空着)。 */
  error?: string
}

export interface IntegBulkAction {
  integrationId: string
  id: string
  label: string
}
