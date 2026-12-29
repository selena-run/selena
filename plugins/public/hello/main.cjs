// @ts-check
// Hello 示例 —— 第三方 Selena 插件的起手样例。文档见仓库根目录的 PLUGINS.md。
//
// 这个目录本身就是一个完整的插件,**不用构建**:清单(selena-plugin.json)+ 这一个 CommonJS 文件。
// 设置 → 插件管理 → ⋯ →「添加本地开发目录」选中这个目录就能跑起来。本地开发目录有文件监听:存盘后约半秒
// Selena 自己重启插件进程、重新加载。所以**别往插件目录里写文件**(会把自己触发成一直重启)——
// 运行时数据一律写 ctx.storagePath。
//
// 它演示三件事:
//   1. 入口导出 activate(ctx) / deactivate()。ctx 上只有清单 capabilities 里声明过的那几样 ——
//      这里声明了 "tools" 和 "ui.cards",所以有 ctx.tools 和 ctx.integration,没有 ctx.secrets 等。
//   2. 会话工具 greet(能力 tools):对话里模型能调 mcp__plugin_hello__greet。标成 class: 'read'
//      (不改任何外部系统),所以不弹确认卡。
//   3. 一页自己的设置(能力 ui.cards):声明式的卡片,Selena 照着画,点按钮 / 回车交回 runAction。
//      配置存在 ctx.storagePath(每个插件自己的数据目录,卸载插件时不删)。
//
// 运行环境:插件跑在 Selena 的**插件宿主进程**里(一个 Node,所有插件共用),不在窗口里。
// 运行期只能 require Node 内置模块和你自己目录里的文件 —— 下面那几行 import('…/src/plugin-api')
// 只是给编辑器看的类型(JSDoc),运行时不加载。把这个目录拷到 Selena 仓库外面时,改一下那个相对路径,
// 或者删掉第一行的 @ts-check 就行。

const fs = require('node:fs')
const path = require('node:path')

/** @typedef {import('../../../src/plugin-api').PluginContext} PluginContext */
/** @typedef {import('../../../src/plugin-api').PluginTool} PluginTool */
/** @typedef {import('../../../src/plugin-api').IntegDialog} IntegDialog */
/** @typedef {import('../../../src/plugin-api').IntegBlock} IntegBlock */
/** @typedef {import('../../../src/plugin-api').IntegActionRequest} IntegActionRequest */
/** @typedef {import('../../../src/plugin-api').IntegActionResult} IntegActionResult */

/** 称呼最长几个字。界面上输入框不限长,这里校验 —— 插件交出去的东西由插件自己把关。 */
const NAME_MAX = 20

/**
 * @typedef {{ name: string }} HelloConfig
 */

/**
 * 读配置。文件不在 = 第一次跑;读坏了不抛(抛了插件就起不来),退回默认值并记一笔日志。
 * @param {string} file
 * @param {PluginContext['log']} log
 * @returns {HelloConfig}
 */
function loadConfig(file, log) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { name: typeof raw?.name === 'string' ? raw.name.slice(0, NAME_MAX) : '' }
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e)
    if (err.code !== 'ENOENT') log.warn('config.json 读不出来,按默认值:', err.message)
    return { name: '' }
  }
}

/**
 * @param {PluginContext} ctx
 */
function activate(ctx) {
  // 清单里声明了才有;没声明就是 undefined。这里两样都声明了,没有就说明清单被改坏了 —— 直接说清楚。
  const { tools, integration } = ctx
  if (!tools || !integration) throw new Error('selena-plugin.json 的 capabilities 里要有 "tools" 和 "ui.cards"')

  const file = path.join(ctx.storagePath, 'config.json')
  let cfg = loadConfig(file, ctx.log)

  /** 工具的全名:mcp__<mcpKey>__<工具名>;清单没写 mcpKey 时是 plugin_<id>(- 换成 _)。 */
  const toolFullName = `mcp__plugin_${ctx.plugin.id.replace(/-/g, '_')}__greet`

  // ── 会话工具 ─────────────────────────────────────────────────────────────
  /** @type {PluginTool} */
  const greet = {
    name: 'greet',
    description: '向某人问好。不给 who 就问候用户在 Hello 示例插件设置里填的称呼。这是一个演示用的工具,没有副作用。',
    inputSchema: {
      type: 'object',
      properties: { who: { type: 'string', description: '要问候的人(可选)' } },
      additionalProperties: false
    },
    // read:只读、无副作用 → 不弹确认卡,可以「始终允许」。不写 class 等于 write(每次都问)。
    class: 'read',
    run: async (input) => {
      const who = (typeof input.who === 'string' && input.who.trim()) || cfg.name || '朋友'
      return { content: [{ type: 'text', text: `你好,${who}!(来自 Hello 示例插件 ${ctx.plugin.version})` }] }
    }
  }
  tools.register([greet])

  // ── 设置页 ───────────────────────────────────────────────────────────────
  /**
   * 刚保存过就在卡上回一句(results 块)。
   * @param {string | undefined} saved
   * @returns {IntegBlock[]}
   */
  const savedLine = (saved) => (saved ? [{ kind: 'results', items: [{ tone: 'ok', label: '✓', text: saved }] }] : [])

  /**
   * 整张卡每次都现画:插件持有状态,Selena 只负责画。`id` 是这张卡的实例 id,按钮点击会带着它回来。
   * @param {string} [saved] 刚保存过就给一句回执
   * @returns {IntegDialog}
   */
  const card = (saved) => ({
    integrationId: ctx.plugin.id, // 由 Selena 覆盖成你的插件 id,写什么都行
    id: 'settings',
    title: 'Hello 示例',
    glyph: 'H',
    blocks: [
      // anchor 对上 settingsPage.index 里的同名条目:设置搜索「称呼」会跳到这里。
      { kind: 'section', title: '称呼', anchor: 'name' },
      {
        kind: 'note',
        text: `对话里让模型调 ${toolFullName},不指定对象时它会问候这个称呼。`,
        parts: [{ text: '对话里让模型调 ' }, { text: toolFullName, code: true }, { text: ',不指定对象时它会问候这个称呼。' }]
      },
      {
        kind: 'field',
        name: 'name',
        label: '称呼',
        type: 'text',
        value: cfg.name,
        placeholder: '朋友',
        hint: `最多 ${NAME_MAX} 个字`,
        submitOnEnter: 'save' // 回车 = 按下 id 为 save 的按钮
      },
      ...savedLine(saved)
    ],
    buttons: [{ id: 'save', label: '保存', tone: 'primary' }]
  })

  integration.register({
    name: 'Hello 示例',
    glyph: 'H',
    alias: 'hello 示例 问候',
    // 给了 name = 设置左栏自己占一页;index 是设置搜索的条目。
    settingsPage: { name: 'Hello', index: [{ label: 'Hello 示例的称呼', anchor: 'name', alias: 'hello greet 问候' }] },
    settings: async () => card(),
    /**
     * @param {IntegActionRequest} req
     * @returns {Promise<IntegActionResult>}
     */
    runAction: async (req) => {
      if (req.actionId !== 'save') return { kind: 'error', message: `不认识的动作:${req.actionId}` }
      const raw = req.values?.name
      const name = typeof raw === 'string' ? raw.trim() : ''
      // 校验失败回 error:Selena 把这句话显示在卡上,用户填的值留着不清。
      if (name.length > NAME_MAX) return { kind: 'error', message: `称呼最多 ${NAME_MAX} 个字(现在 ${name.length} 个)` }
      cfg = { name }
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2))
      ctx.log.info('称呼改成了', JSON.stringify(name))
      return { kind: 'dialog', dialog: card(name ? `已保存:以后问候「${name}」` : '已清空:以后问候「朋友」') }
    }
  })

  // 登记了界面的插件要自己说「连上了」—— 没连上时 Selena 不在会话里挂它的工具。
  // 这个样例没有外部账号要连,一启动就算连上。
  integration.setState({ connected: true })

  ctx.log.info('Hello 示例起来了,数据目录', ctx.storagePath)
}

function deactivate() {
  // 停用 / 宿主重启前调用。这里没有定时器、子进程要收;有的话在这儿清掉(或用 ctx.onDispose 登记)。
}

module.exports = { activate, deactivate }
