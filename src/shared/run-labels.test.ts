// run-labels 的闸。
//
// 这里守的头号约定是**人工改名锁**:用户改过一次之后,作者改 Makefile 的说明、模型跑出新
// 名字、词表升级 —— 都不许再动那个名字。它不是"优先级高一点",是"下面四级根本不参与"。

import { describe, expect, it } from 'vitest'
import {
  clampLabel,
  cleanAutoLabel,
  dedupeLabels,
  displayWidth,
  docLabel,
  glossary,
  glossaryLabel,
  isLabelLocked,
  labelFor,
  MAX_LABEL_UNITS,
  needsAutoLabel,
  tokenize
} from './run-labels'

const cmd = (name: string, doc = ''): { name: string; doc: string } => ({ name, doc })

describe('显示宽度', () => {
  it('宽字符算 2,ASCII 算 1', () => {
    expect(displayWidth('部署')).toBe(4)
    expect(displayWidth('deploy')).toBe(6)
    expect(displayWidth('Go 覆盖率')).toBe(3 + 6)
  })

  it('代理对按一个字符算,不会被拆成两个 1', () => {
    expect(displayWidth('🙂')).toBe(1) // 不在宽字符区段里,但必须是 1 而不是 2
  })

  it('没超上限的原样返回', () => {
    expect(clampLabel('部署线上机')).toBe('部署线上机')
    expect(clampLabel('三语言测试覆盖率全跑')).toBe('三语言测试覆盖率全跑') // 正好 20
  })

  it('超了截断加省略号,且截完不超上限', () => {
    const out = clampLabel('Python agent 单元测试') // 21
    expect(out.endsWith('…')).toBe(true)
    expect(displayWidth(out)).toBeLessThanOrEqual(MAX_LABEL_UNITS)
  })
})

describe('docLabel —— 第 2 级', () => {
  it('functree 那几条真实说明都截出好名字', () => {
    expect(docLabel('部署线上机(web-prod-01) 的 后端+agent')).toBe('部署线上机')
    expect(docLabel('部署开发机(dev-box-01) 的 后端+agent')).toBe('部署开发机')
    expect(docLabel('跑核心功能回归用例（单元+集成，用独立 functree_test 库，与开发库隔离）')).toBe(
      '跑核心功能回归用例'
    )
    expect(docLabel('三语言测试覆盖率全跑（Go+Python+前端），各自出报告')).toBe('三语言测试覆盖率全跑')
    expect(docLabel('显示可用目标')).toBe('显示可用目标')
    expect(docLabel('本地开发编排：后端(air 热重载) + Agent(uvicorn 热重载)')).toBe('本地开发编排')
  })

  it('太长的第一小句也会被截', () => {
    const out = docLabel('真机全栈冒烟需要云手机在线并且先起本地全栈服务才行')
    expect(displayWidth(out)).toBeLessThanOrEqual(MAX_LABEL_UNITS)
    expect(out.endsWith('…')).toBe(true)
  })

  it('空说明给空', () => {
    expect(docLabel('')).toBe('')
    expect(docLabel('   ')).toBe('')
  })

  it('开头就是分隔符时不返回空串(cut > 0 而不是 >= 0)', () => {
    expect(docLabel('：怪说明')).toBe('：怪说明')
  })
})

describe('glossary —— 第 4 级', () => {
  it('两个动作词直接拼', () => {
    expect(glossaryLabel('package:install')).toBe('打包安装')
    expect(glossaryLabel('test:coverage')).toBe('测试覆盖率')
  })

  it('限定词提到最前', () => {
    expect(glossaryLabel('deploy-fe')).toBe('前端部署')
    expect(glossaryLabel('typecheck:mobile')).toBe('手机类型检查')
    expect(glossaryLabel('build:mobile')).toBe('手机构建')
  })

  it('dev 当限定词 —— serve:dev 是「开发服务」不是「服务开发」', () => {
    expect(glossaryLabel('serve:dev')).toBe('开发服务')
    expect(glossaryLabel('serve:prod')).toBe('生产服务')
    // 而单独一个 dev(selena 的主命令)拼出来仍然对
    expect(glossaryLabel('dev')).toBe('开发')
  })

  it('未命中的词原样保留,中英之间补空格', () => {
    expect(glossaryLabel('e2e:phonefold')).toBe('端到端 phonefold')
    expect(glossaryLabel('package:dmg')).toBe('打包 dmg')
    expect(glossaryLabel('hooks:install')).toBe('hooks 安装')
  })

  it('拉丁限定词与中文之间也补空格', () => {
    expect(glossaryLabel('typecheck:node')).toBe('Node 类型检查')
    expect(glossaryLabel('coverage-go')).toBe('Go 覆盖率')
  })

  it('一个词都不认识时给空 —— 让调用方回落到原名,而不是把原名换个顺序', () => {
    expect(glossary('frobnicate').label).toBe('')
    expect(glossary('frobnicate').hasUnknown).toBe(true)
  })

  it('hasUnknown 只看有没有词没查到', () => {
    expect(glossary('package:install').hasUnknown).toBe(false)
    expect(glossary('e2e:phonefold').hasUnknown).toBe(true)
  })

  it('分词吃掉 - _ : . / 和空白', () => {
    expect(tokenize('a-b_c:d.e/f g')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
    expect(tokenize('')).toEqual([])
  })
})

describe('labelFor —— 五级顺序', () => {
  it('① 用户手改的赢过一切', () => {
    const c = cmd('deploy', '部署线上机(web-prod-01) 的 后端+agent')
    expect(labelFor(c, { userLabel: '发线上', autoLabel: '部署生产' })).toBe('发线上')
  })

  it('①的锁是真锁:作者改了 ## 说明,按钮名一个字都不动', () => {
    const before = labelFor(cmd('deploy-dev', '部署开发机(dev-box-01) 的 后端+agent'), {
      userLabel: '发测试'
    })
    const after = labelFor(cmd('deploy-dev', '换了一句完全不同的说明'), { userLabel: '发测试' })
    expect(before).toBe('发测试')
    expect(after).toBe('发测试')
  })

  it('删掉 userLabel 就回落到说明(「恢复自动命名」的语义)', () => {
    const c = cmd('deploy-dev', '部署开发机(dev-box-01) 的 后端+agent')
    expect(labelFor(c, { userLabel: '发测试' })).toBe('发测试')
    expect(labelFor(c, {})).toBe('部署开发机')
  })

  it('空白的 userLabel 不算改过 —— 否则一次误清空会把名字变成空按钮', () => {
    const c = cmd('deploy', '部署线上机(x) 的 后端')
    expect(labelFor(c, { userLabel: '   ' })).toBe('部署线上机')
    expect(isLabelLocked({ userLabel: '   ' })).toBe(false)
    expect(isLabelLocked({ userLabel: '发线上' })).toBe(true)
  })

  it('② 说明压过 ③ 模型 —— 作者后补的注释应当立刻生效', () => {
    expect(labelFor(cmd('x', '作者写的说明'), { autoLabel: '模型猜的' })).toBe('作者写的说明')
  })

  it('③ 模型压过 ④ 词表', () => {
    expect(labelFor(cmd('e2e:phonefold'), { autoLabel: '折叠屏端到端' })).toBe('折叠屏端到端')
    expect(labelFor(cmd('e2e:phonefold'))).toBe('端到端 phonefold')
  })

  it('⑤ 全都给不出时是原名', () => {
    expect(labelFor(cmd('frobnicate'))).toBe('frobnicate')
  })
})

describe('dedupeLabels —— functree 上真实撞过的那一对', () => {
  // `## deploy : 部署线上机(…) 的 后端+agent` 与 `## deploy-fe : 部署线上机(…) 的 前端`
  // 第一小句完全相同 —— 而其中一颗是发生产的。
  const pair = [
    { id: 'make::deploy', name: 'deploy', label: '部署线上机' },
    { id: 'make::deploy-fe', name: 'deploy-fe', label: '部署线上机' }
  ]

  it('撞了就缀原名,两边都缀(不让谁看起来是"正牌")', () => {
    const m = dedupeLabels(pair)
    expect(m.get('make::deploy')).toBe('部署线上机 (deploy)')
    expect(m.get('make::deploy-fe')).toBe('部署线上机 (deploy-fe)')
  })

  it('没撞的原样不动', () => {
    const m = dedupeLabels([...pair, { id: 'make::clean', name: 'clean', label: '清理本地构建产物' }])
    expect(m.get('make::clean')).toBe('清理本地构建产物')
  })

  it('缀上去的那段不受长度上限约束 —— 截掉它等于没消歧', () => {
    const m = dedupeLabels([
      { id: 'a', name: 'a-very-long-script-name', label: '三语言测试覆盖率全跑' },
      { id: 'b', name: 'b-very-long-script-name', label: '三语言测试覆盖率全跑' }
    ])
    expect(m.get('a')).toBe('三语言测试覆盖率全跑 (a-very-long-script-name)')
    expect(m.get('b')?.endsWith('(b-very-long-script-name)')).toBe(true)
  })

  it('用户手改过的不缀,但仍然参与撞名判定 —— 要消歧的是自动那一边', () => {
    const m = dedupeLabels([
      { id: 'mine', name: 'deploy', label: '部署线上机', locked: true },
      { id: 'auto', name: 'deploy-fe', label: '部署线上机' }
    ])
    expect(m.get('mine')).toBe('部署线上机')
    expect(m.get('auto')).toBe('部署线上机 (deploy-fe)')
  })

  it('空表不抛', () => {
    expect(dedupeLabels([]).size).toBe(0)
  })
})

describe('cleanAutoLabel —— 模型输出是不可信文本', () => {
  it('非字符串、空串给空', () => {
    expect(cleanAutoLabel(null)).toBe('')
    expect(cleanAutoLabel(42)).toBe('')
    expect(cleanAutoLabel('   ')).toBe('')
  })

  it('控制字符换成空格并合并', () => {
    expect(cleanAutoLabel(`部署${String.fromCharCode(0)}生产`)).toBe('部署 生产')
    expect(cleanAutoLabel('多\n行\t名')).toBe('多 行 名')
  })

  it('超长的整条丢掉 —— 那是一句话,不是名字', () => {
    expect(cleanAutoLabel('这是模型写出来的一整句解释而不是一个按钮名字')).toBe('')
  })

  it('正常的留下', () => {
    expect(cleanAutoLabel('部署生产')).toBe('部署生产')
  })
})

describe('needsAutoLabel —— 第 3 级的触发是确定性的', () => {
  it('用户改过 -> 不问', () => {
    expect(needsAutoLabel(cmd('e2e:phonefold'), { userLabel: '折叠屏' })).toBe(false)
  })

  it('作者写了说明 -> 不问', () => {
    expect(needsAutoLabel(cmd('deploy', '部署线上机(x) 的 后端'))).toBe(false)
  })

  it('词表全命中 -> 不问', () => {
    expect(needsAutoLabel(cmd('package:install'))).toBe(false)
    expect(needsAutoLabel(cmd('serve:dev'))).toBe(false)
  })

  it('有词没命中 -> 问', () => {
    expect(needsAutoLabel(cmd('e2e:phonefold'))).toBe(true)
    expect(needsAutoLabel(cmd('frobnicate'))).toBe(true)
  })
})

describe('selena 与 functree 的真实名字 —— 回归基线', () => {
  // 这张表是"今天这套规则的产出长什么样"。改词表/改拼接规则时它会红,那正是要看的:
  // 红了要么说明改好了(更新期望值),要么说明改坏了。
  it.each([
    ['dev', '开发'],
    ['build', '构建'],
    ['start', '启动'],
    ['preview', '预览'],
    ['typecheck', '类型检查'],
    ['typecheck:node', 'Node 类型检查'],
    ['typecheck:web', '网页类型检查'],
    ['typecheck:mobile', '手机类型检查'],
    ['test', '测试'],
    ['test:watch', '测试监听'],
    ['test:coverage', '测试覆盖率'],
    ['package', '打包'],
    ['package:install', '打包安装'],
    ['package:dmg', '打包 dmg'],
    ['lint', '检查'],
    ['lint:fix', '检查修复'],
    ['verify', '校验'],
    ['build:mobile', '手机构建'],
    ['e2e', '端到端'],
    ['e2e:smoke', '端到端冒烟'],
    ['e2e:all', '端到端 all'],
    ['serve', '服务'],
    ['serve:dev', '开发服务'],
    ['serve:prod', '生产服务'],
    ['deploy', '部署'],
    ['deploy-dev', '开发部署'],
    ['deploy-fe', '前端部署'],
    ['build-fe', '前端构建'],
    ['coverage-go', 'Go 覆盖率'],
    ['coverage-py', 'Python 覆盖率'],
    ['coverage-fe', '前端覆盖率'],
    ['clean', '清理'],
    ['help', '帮助']
  ])('%s -> %s', (name, expected) => {
    expect(glossaryLabel(name)).toBe(expected)
  })
})
