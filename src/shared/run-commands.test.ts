// run-commands 的闸。
//
// 这里最要紧的三条,都是"错了不会当场报错、只会慢慢把用户的配置搅乱"的那种:
//   ① merge 幂等,且输出的 id 序列可以原样写回 order —— 不成立的话,每次重新发现都会
//      把用户排好的顺序推着走;
//   ② 打乱 discovered 的输入顺序,输出不变 —— Makefile 里换两个目标的位置不该让按钮乱跳;
//   ③ `make deploy`(生产)与 `make deploy-dev`(测试)必须分得开。

import { describe, expect, it } from 'vitest'
import type { DiscoveredCommand } from './run-discover'
import {
  classify,
  coerceProjectConfig,
  coerceRunStore,
  buildSkipReason,
  consumesBuiltOutput,
  emptyProjectConfig,
  KIND_INFO,
  mergeCommands,
  moveBy,
  reorder,
  type MergedCommand,
  type ProjectRunConfig,
  type RunKind
} from './run-commands'
import { RUN_KIND_COMMANDS } from './store'

// ── 造数据 ────────────────────────────────────────────────────────────────────

function d(partial: Partial<DiscoveredCommand> & { id: string; name: string }): DiscoveredCommand {
  return {
    source: 'make',
    cwdRel: '',
    exec: `make ${partial.name}`,
    body: '',
    doc: '',
    ...partial
  }
}

/** functree 的真实那一组(说明按原文,body 按真实配方)。 */
const FUNCTREE: DiscoveredCommand[] = [
  d({
    id: 'make::deploy',
    name: 'deploy',
    doc: '部署线上机(web-prod-01) 的 后端+agent',
    body: 'bash scripts/deploy.sh backend prod'
  }),
  d({
    id: 'make::deploy-dev',
    name: 'deploy-dev',
    doc: '部署开发机(dev-box-01) 的 后端+agent',
    body: 'bash scripts/deploy.sh backend dev'
  }),
  d({ id: 'make::build', name: 'build', doc: '打包 agent + 编译 backend', body: 'bash scripts/build_and_upload.sh' }),
  d({
    id: 'npm:frontend:serve:dev',
    name: 'serve:dev',
    source: 'npm',
    cwdRel: 'frontend',
    exec: 'npm run serve:dev',
    body: 'FT_ENV=dev vite'
  })
]

const cfgWith = (patch: Partial<ProjectRunConfig> = {}): ProjectRunConfig => ({ ...emptyProjectConfig(), ...patch })
const ids = (r: { list: MergedCommand[] }): string[] => r.list.map((c) => c.id)
const pick = (r: { list: MergedCommand[] }, id: string): MergedCommand | undefined => r.list.find((c) => c.id === id)

// ── 登记表 ────────────────────────────────────────────────────────────────────

describe('KIND_INFO 这张表', () => {
  it('每一档都齐全', () => {
    for (const [kind, info] of Object.entries(KIND_INFO)) {
      expect(info.label, kind).toBeTruthy()
      expect(info.glyph, kind).toBeTruthy()
    }
  })

  it('showExitCode 恒等于 !longRunning —— 别让这两个字段分头演化', () => {
    for (const [kind, info] of Object.entries(KIND_INFO)) {
      expect(info.showExitCode, kind).toBe(!info.longRunning)
    }
  })

  it('默认会问的只有「动了某个环境」那两档', () => {
    const asking = (Object.keys(KIND_INFO) as RunKind[]).filter((k) => KIND_INFO[k].confirm !== 'never')
    expect(asking).toEqual(['deploy', 'change'])
  })

  it('没有哪一档是 always —— 每次都拦会把人训练成无脑点,真危险那次也就跟着过了', () => {
    for (const [kind, info] of Object.entries(KIND_INFO)) {
      expect(info.confirm, kind).not.toBe('always')
    }
  })

  it('每一档的图标都不重样 —— 撞了这枚图标就不再传达任何信息', () => {
    const glyphs = Object.values(KIND_INFO).map((i) => i.glyph)
    expect(new Set(glyphs).size).toBe(glyphs.length)
  })

  // store.ts 的 RUN_KIND_COMMANDS(`p T` / `p c` / `p u` 那条 IPC 的白名单)是**手抄**的
  // 三个字面串 —— 它不 import 这个文件(store.ts 被 preload 和主进程都吃,不该拖上
  // run-discover / run-labels)。抄错或者将来这边改名,表现是那记快捷键筛出空集,
  // 然后说一句「这个项目里没有测试命令」—— 一句听起来完全正常的假话。这条断言就是那份抄写的闸。
  it('★ RUN_KIND_COMMANDS 里的三档都是真的 RunKind', () => {
    for (const k of RUN_KIND_COMMANDS) {
      expect(KIND_INFO[k], `${k} 不是 RunKind —— store.ts 那份手抄的白名单和这张表对不上了`).toBeTruthy()
    }
  })

  it('★ 有快捷键的这三档都不是"要确认"的那种', () => {
    // `p T` / `p c` / `p u` 是盲按的(按下去不问话就起进程)。哪天把 deploy / change
    // 加进白名单,这条当场红 —— 那两档的二段确认在工具条上,快捷键绕不过去它才对。
    for (const k of RUN_KIND_COMMANDS) {
      expect(KIND_INFO[k].confirm, k).toBe('never')
    }
  })
})

// ── 分类 ──────────────────────────────────────────────────────────────────────

describe('classify —— functree + selena 的真实名字', () => {
  it.each([
    // functree:deploy 与 deploy-dev 必须分得开(这条是整个功能的安全底线)
    ['deploy', 'bash scripts/deploy.sh backend prod', 'deploy', 'prod'],
    ['deploy-dev', 'bash scripts/deploy.sh backend dev', 'deploy', 'nonprod'],
    ['deploy-fe', 'bash scripts/deploy.sh frontend prod', 'deploy', 'prod'],
    ['build', 'bash scripts/build_and_upload.sh', 'build', 'prod'],
    ['build-fe', 'bash scripts/build_fe.sh', 'build', 'prod'],
    ['clean', 'rm -f agent.tgz', 'other', 'prod'],
    ['help', 'grep -E x', 'other', 'prod'],
    ['test-core', 'bash scripts/test-core.sh', 'test', 'nonprod'],
    ['coverage-go', 'bash scripts/coverage-go.sh', 'test', 'prod'],
    // functree frontend
    ['serve', 'FT_ENV=local vite', 'dev', 'nonprod'],
    ['serve:dev', 'FT_ENV=dev vite', 'dev', 'nonprod'],
    ['serve:prod', 'FT_ENV=prod vite', 'dev', 'prod'],
    // selena
    ['dev', 'electron-vite dev', 'dev', 'nonprod'],
    ['package:install', 'electron-builder --dir', 'build', 'prod'],
    ['typecheck', 'tsc --noEmit', 'test', 'prod'],
    ['e2e:live', 'node e2e/live.mjs', 'test', 'prod'],
    ['verify', 'npm run typecheck', 'test', 'prod'],
    ['preview', 'electron-vite preview', 'dev', 'nonprod']
  ])('%s -> %s / %s', (name, body, kind, target) => {
    expect(classify({ name, body })).toEqual({ kind, target })
  })

  // ★ 加「变更」这一档之前,下面这些**全部**落进 other,而 other 的 confirm 是 'never' ——
  // 点一下就把生产库迁了、把线上 apply 了,一句都不问。这组是那个窟窿的回归基线。
  it.each([
    ['migrate-prod', 'flyway migrate -url=jdbc:mysql://prod'],
    ['db-migrate', 'bash scripts/migrate.sh prod'],
    ['db-reset', 'mysql -e "drop database functree"'],
    ['restart-prod', 'ssh prod systemctl restart app'],
    ['apply', 'terraform apply -auto-approve'],
    ['upgrade', 'helm upgrade app ./chart'],
    ['truncate-logs', 'truncate -s0 /var/log/app.log'],
    ['seed:prod', 'node scripts/seed.js --env prod'],
    ['destroy', 'terraform destroy -auto-approve']
  ])('%s 归「变更」档,而且会拦一下', (name, body) => {
    const { kind, target } = classify({ name, body })
    expect(kind).toBe('change')
    const info = KIND_INFO[kind]
    expect(info.confirm === 'always' || (info.confirm === 'prod-only' && target === 'prod')).toBe(true)
  })

  it('名字里带非生产标记的变更**不**拦 —— 本地跑迁移不该天天弹', () => {
    for (const name of ['migrate-dev', 'test:migrate', 'db-reset-local']) {
      const { kind, target } = classify({ name, body: '' })
      expect(kind, name).toBe('change')
      expect(target, name).toBe('nonprod') // ⇒ prod-only 策略下不问
    }
  })

  it('★ 加「变更」没有抢走任何既有分类', () => {
    // change 排在 dev/test/build 之前,所以这几条最容易被抢;它们必须原样不动。
    expect(classify({ name: 'restart', body: '' }).kind).toBe('change') // 不是 dev(start)
    expect(classify({ name: 'serve:dev', body: '' }).kind).toBe('dev')
    expect(classify({ name: 'e2e:stashdrop', body: '' }).kind).toBe('test') // stashdrop 是一个词,不是 drop
    expect(classify({ name: 'package:install', body: '' }).kind).toBe('build')
    expect(classify({ name: 'deploy-migrate', body: '' }).kind).toBe('deploy') // deploy 在前
  })

  it('「停」不算变更 —— 起回来就是了,不该天天弹确认', () => {
    expect(classify({ name: 'down', body: 'docker compose down' }).kind).toBe('other')
    expect(classify({ name: 'stop', body: '' }).kind).toBe('other')
  })

  it('补回漏掉的 push —— make docker-push 是发布不是杂项', () => {
    expect(classify({ name: 'docker-push', body: 'docker push registry/app' }).kind).toBe('deploy')
  })

  it('名字优先于正文 —— deploy-dev 的脚本里满是 prod 分支也不许翻车', () => {
    expect(classify({ name: 'deploy-dev', body: 'if [ prod ]; then prod_deploy; fi' }).target).toBe('nonprod')
  })

  it('名字沉默才读正文', () => {
    expect(classify({ name: 'go', body: './x.sh staging' }).target).toBe('nonprod')
  })

  it('两边都沉默时兜底是 prod —— 猜错的代价不对称', () => {
    expect(classify({ name: 'frobnicate', body: '' }).target).toBe('prod')
  })
})

// ── 要不要现成的构建产物(准备阶段跳不跳 build)──────────────────────────────────

describe('consumesBuiltOutput —— 准备阶段跳不跳那趟 build', () => {
  it('自己就是编译器的那几条:跳过(这是这条优化的全部收益)', () => {
    for (const c of ['npm run dev', 'npm run dev:live', 'yarn watch', 'pnpm run dev -- --host']) {
      expect(consumesBuiltOutput(c), c).toBe(false)
    }
  })

  it('★ npm start / preview 照旧 build —— 它们真的读 out/,跳过就是静默跑上一版', () => {
    for (const c of ['npm start', 'npm run preview', 'npm run serve:dist']) {
      expect(consumesBuiltOutput(c), c).toBe(true)
    }
  })

  it('★ 吃产物的词先判 —— 混合名字保守地落到"要产物"那一侧', () => {
    // 这两条同时命中两个词表。判错的代价不对称:多等十几秒 vs 跑错代码。
    expect(consumesBuiltOutput('npm run dev:preview')).toBe(true)
    expect(consumesBuiltOutput('npm run watch:dist')).toBe(true)
  })

  it('认不出的一律照旧 build', () => {
    for (const c of ['npm run e2e', 'make test', 'npm run build', './deploy.sh backend prod', 'frobnicate']) {
      expect(consumesBuiltOutput(c), c).toBe(true)
    }
  })

  it('★ 判据不是 kind —— start 和 dev 同属 kind:dev,却必须给出相反的答案', () => {
    // 这一条钉的是 host-exec 那处**不许**退回 KIND_INFO[kind].longRunning 当判据。
    expect(classify({ name: 'start', body: '' }).kind).toBe('dev')
    expect(classify({ name: 'dev', body: '' }).kind).toBe('dev')
    expect(KIND_INFO['dev'].longRunning).toBe(true)
    expect(consumesBuiltOutput('npm start')).toBe(true)
    expect(consumesBuiltOutput('npm run dev')).toBe(false)
  })

  // ── 另一条工具链(2026-10-22)────────────────────────────────────────────────

  it('★ 装到真机那条:跳过 —— 实测它白跑一趟桌面端 build 要 37.7s,而 iOS 不读 out/', () => {
    expect(buildSkipReason('npm run ios:device:install')).toBe('other-toolchain')
    expect(consumesBuiltOutput('npm run ios:device:install')).toBe(false)
  })

  it('iOS/Android 那条链上的其它命令也认得出', () => {
    for (const c of ['npm run gen:ios', 'xcodebuild -scheme Selena build', 'sh scripts/ios-ui-test.sh', './gradlew assembleDebug']) {
      expect(buildSkipReason(c), c).toBe('other-toolchain')
    }
  })

  it('★ 名字里带 ios 但真要桌面产物的,落回"要产物" —— 这是那张表唯一的防线', () => {
    // CONSUMES 表先判,所以 e2e / start / dist / preview / serve 任一命中就翻回来。
    for (const c of ['npm run e2e:iosbridge', 'npm run preview:ios', 'npm run serve:android']) {
      expect(buildSkipReason(c), c).toBe(null)
      expect(consumesBuiltOutput(c), c).toBe(true)
    }
  })

  it('★★ `>/dev/null` 不许把命令翻成"自己就是编译器"(2026-10-22 实测撞到过)', () => {
    // 不剥重定向的话 `/dev/null` 会切出一个 `dev`,于是一条真吃 out/ 的命令静默跑旧产物。
    // 方向反了:这个文件通篇的纪律是"认不出就 build"。
    expect(consumesBuiltOutput('npm run package:install > /dev/null 2>&1')).toBe(true)
    expect(consumesBuiltOutput('npm start >/dev/null')).toBe(true)
    expect(consumesBuiltOutput('make check 2>&1 | tee /dev/null')).toBe(true)
    // 剥掉之后方向更保守:`> dist.log` 里的 dist 也没了 ⇒ 落回兜底的"要产物"。
    expect(consumesBuiltOutput('frobnicate > dist.log')).toBe(true)
    // 真正该跳过的那条不受影响。
    expect(consumesBuiltOutput('npm run dev > /dev/null 2>&1')).toBe(false)
  })

  it('打包安装那条照旧 build —— 它自己要产物,而且准备阶段那趟会被 package.sh 复用', () => {
    expect(buildSkipReason('npm run package:install')).toBe(null)
  })
})

// ── 合并:基本 ────────────────────────────────────────────────────────────────

describe('mergeCommands —— 默认顺序与分档', () => {
  it('零配置时按 档 -> 出处 -> 名字 排', () => {
    const r = mergeCommands(FUNCTREE, emptyProjectConfig())
    expect(ids(r)).toEqual([
      'make::deploy', // deploy 档
      'make::deploy-dev',
      'npm:frontend:serve:dev', // dev 档
      'make::build' // build 档
    ])
  })

  it('中文名来自 ## 说明,frontend 的那条来自词表', () => {
    const r = mergeCommands(FUNCTREE, emptyProjectConfig())
    expect(pick(r, 'make::deploy')?.label).toBe('部署线上机')
    expect(pick(r, 'make::deploy-dev')?.label).toBe('部署开发机')
    expect(pick(r, 'npm:frontend:serve:dev')?.label).toBe('开发服务')
  })

  it('只有打生产的 deploy 需要确认', () => {
    const r = mergeCommands(FUNCTREE, emptyProjectConfig())
    expect(pick(r, 'make::deploy')?.confirm).toBe(true)
    expect(pick(r, 'make::deploy-dev')?.confirm).toBe(false)
    expect(pick(r, 'make::build')?.confirm).toBe(false)
  })

  it('零配置自动钉前 3 颗', () => {
    const r = mergeCommands(FUNCTREE, emptyProjectConfig())
    expect(r.list.filter((c) => c.pinned).map((c) => c.id)).toEqual([
      'make::deploy',
      'make::deploy-dev',
      'npm:frontend:serve:dev'
    ])
  })

  it('用户钉过任何一颗之后,自动兜底永久让位', () => {
    const r = mergeCommands(FUNCTREE, cfgWith({ overrides: { 'make::build': { pinned: true } } }))
    expect(r.list.filter((c) => c.pinned).map((c) => c.id)).toEqual(['make::build'])
  })

  // 原先这条还钉着"预览命令也跳过"。I4 之后没有预览命令这个概念了 —— 长驻的 dev 命令
  // **必须**上条(它是起服务的唯一入口),所以这里只剩隐藏那一条判据。
  it('自动钉不会钉到隐藏的头上', () => {
    const cfg = cfgWith({ overrides: { 'make::deploy': { hidden: true } } })
    const r = mergeCommands(FUNCTREE, cfg)
    expect(r.list.filter((c) => c.pinned).map((c) => c.id)).toEqual([
      'make::deploy-dev',
      'npm:frontend:serve:dev',
      'make::build'
    ])
  })
})

// ── 合并:三条核心不变式 ─────────────────────────────────────────────────────

describe('mergeCommands —— 不变式', () => {
  it('① 幂等:输出写回 order 再跑一次,顺序一个字不差', () => {
    const first = mergeCommands(FUNCTREE, emptyProjectConfig())
    const second = mergeCommands(FUNCTREE, cfgWith({ order: ids(first), seen: ids(first) }))
    expect(ids(second)).toEqual(ids(first))
    const third = mergeCommands(FUNCTREE, cfgWith({ order: ids(second), seen: ids(second) }))
    expect(ids(third)).toEqual(ids(second))
  })

  it('② 打乱 discovered 的输入顺序,输出的 id 序列不变', () => {
    const a = ids(mergeCommands(FUNCTREE, emptyProjectConfig()))
    const b = ids(mergeCommands([...FUNCTREE].reverse(), emptyProjectConfig()))
    const c = ids(mergeCommands([FUNCTREE[2], FUNCTREE[0], FUNCTREE[3], FUNCTREE[1]], emptyProjectConfig()))
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('②b 同名不同目录的两条也不会因为输入顺序而互换', () => {
    const same = [
      d({ id: 'npm::build', name: 'build', source: 'npm', cwdRel: '', exec: 'npm run build' }),
      d({ id: 'npm:frontend:build', name: 'build', source: 'npm', cwdRel: 'frontend', exec: 'npm run build' })
    ]
    const a = ids(mergeCommands(same, emptyProjectConfig()))
    const b = ids(mergeCommands([...same].reverse(), emptyProjectConfig()))
    expect(b).toEqual(a)
  })

  it('③ 用户排过的相对位置不被新命令打断', () => {
    // 用户把 build 拖到了最前面
    const custom = ['make::build', 'make::deploy', 'make::deploy-dev', 'npm:frontend:serve:dev']
    const withNew = [...FUNCTREE, d({ id: 'make::clean', name: 'clean', doc: '清理本地构建产物' })]
    const r = mergeCommands(withNew, cfgWith({ order: custom, seen: custom }))
    // 原来那四条的相对次序原样保留
    expect(ids(r).filter((id) => custom.includes(id))).toEqual(custom)
    // 新来的 clean 是 other 档,落在末尾
    expect(ids(r)[ids(r).length - 1]).toBe('make::clean')
  })

  it('新命令插进它那一档的末尾,而不是全表末尾', () => {
    const base = mergeCommands(FUNCTREE, emptyProjectConfig())
    const withNew = [...FUNCTREE, d({ id: 'make::deploy-fe', name: 'deploy-fe', body: 'deploy.sh frontend prod' })]
    const r = mergeCommands(withNew, cfgWith({ order: ids(base), seen: ids(base) }))
    // deploy 档三条聚在一起,新来的在这一档最后,不是整张表最后
    expect(ids(r).slice(0, 3)).toEqual(['make::deploy', 'make::deploy-dev', 'make::deploy-fe'])
    expect(ids(r)[ids(r).length - 1]).toBe('make::build')
  })
})

// ── 合并:消失的命令 ─────────────────────────────────────────────────────────

describe('mergeCommands —— 消失了的命令', () => {
  const gone = FUNCTREE.filter((c) => c.id !== 'make::deploy-dev')

  it('被用户动过的会复活并标 missing,但不上条', () => {
    const cfg = cfgWith({
      overrides: { 'make::deploy-dev': { pinned: true, label: '发测试' } },
      seen: FUNCTREE.map((c) => c.id)
    })
    const r = mergeCommands(gone, cfg)
    const row = pick(r, 'make::deploy-dev')
    expect(row?.missing).toBe(true)
    expect(row?.label).toBe('发测试') // 名字还是他改的那个
    expect(row?.pinned).toBe(true) // 配置里仍然钉着…
    // …但 UI 那一层靠 missing 挡住它上条,这里钉住 pinned 的语义不变(见 project-toolbar)
  })

  it('只在 seen 里、没被动过的,消失了就是消失了', () => {
    const cfg = cfgWith({ seen: FUNCTREE.map((c) => c.id), order: FUNCTREE.map((c) => c.id) })
    expect(ids(mergeCommands(gone, cfg))).not.toContain('make::deploy-dev')
  })

  it('order 不算「用户动过」—— 否则历史上出现过的一切都会永远赖着', () => {
    const cfg = cfgWith({ order: ['make::deploy-dev', ...gone.map((c) => c.id)] })
    expect(ids(mergeCommands(gone, cfg))).not.toContain('make::deploy-dev')
  })

  it('order 里的陈年 id 不会一直留在输出里', () => {
    const cfg = cfgWith({ order: ['make::ancient', 'make::deploy'] })
    expect(ids(mergeCommands(FUNCTREE, cfg))).not.toContain('make::ancient')
  })
})

// ── 合并:isNew ───────────────────────────────────────────────────────────────

describe('mergeCommands —— isNew', () => {
  it('seen 为空 = 第一次接触,一条都不算新', () => {
    const r = mergeCommands(FUNCTREE, emptyProjectConfig())
    expect(r.newIds).toEqual([])
  })

  it('seen 非空时,没见过的才算新', () => {
    const cfg = cfgWith({ seen: ['make::deploy', 'make::build'] })
    const r = mergeCommands(FUNCTREE, cfg)
    expect(r.newIds.sort()).toEqual(['make::deploy-dev', 'npm:frontend:serve:dev'])
  })

})

// ── 合并:override 与自定义 ──────────────────────────────────────────────────

describe('mergeCommands —— override 与自定义命令', () => {
  it('改分类会连带改掉确认策略', () => {
    const r = mergeCommands(FUNCTREE, cfgWith({ overrides: { 'make::build': { kind: 'deploy' } } }))
    expect(pick(r, 'make::build')?.confirm).toBe(true) // deploy + 兜底 prod
  })

  it('显式 confirm 压过启发式,两个方向都要能压', () => {
    const off = mergeCommands(FUNCTREE, cfgWith({ overrides: { 'make::deploy': { confirm: false } } }))
    expect(pick(off, 'make::deploy')?.confirm).toBe(false)
    const on = mergeCommands(FUNCTREE, cfgWith({ overrides: { 'make::build': { confirm: true } } }))
    expect(pick(on, 'make::build')?.confirm).toBe(true)
  })

  it('自定义命令进列表,排在同档最前', () => {
    const cfg = cfgWith({
      custom: [{ id: 'custom::c0', name: 'ship-it', exec: './ship.sh', cwdRel: '', doc: '一键发车', origin: 'user' }]
    })
    const r = mergeCommands(FUNCTREE, cfg)
    expect(ids(r)[0]).toBe('custom::c0') // deploy 档 + custom 出处排第一
    expect(pick(r, 'custom::c0')?.label).toBe('一键发车')
  })

  it('labelLocked 只在用户手改时为真', () => {
    const r = mergeCommands(FUNCTREE, cfgWith({ overrides: { 'make::deploy': { label: '发线上' } } }))
    expect(pick(r, 'make::deploy')?.labelLocked).toBe(true)
    expect(pick(r, 'make::build')?.labelLocked).toBe(false)
  })

  it('撞名消歧在合并里就做掉了 —— deploy 与 deploy-fe 的说明第一小句一样', () => {
    const pair = [
      d({ id: 'make::deploy', name: 'deploy', doc: '部署线上机(web-prod-01) 的 后端+agent' }),
      d({ id: 'make::deploy-fe', name: 'deploy-fe', doc: '部署线上机(web-prod-01) 的 前端' })
    ]
    const r = mergeCommands(pair, emptyProjectConfig())
    expect(pick(r, 'make::deploy')?.label).toBe('部署线上机 (deploy)')
    expect(pick(r, 'make::deploy-fe')?.label).toBe('部署线上机 (deploy-fe)')
  })
})

// ── 排序 ──────────────────────────────────────────────────────────────────────

describe('reorder / moveBy', () => {
  const L = ['a', 'b', 'c', 'd']

  it('往后拖', () => {
    expect(reorder(L, 'a', 3)).toEqual(['b', 'c', 'a', 'd'])
    expect(reorder(L, 'a', 4)).toEqual(['b', 'c', 'd', 'a'])
  })

  it('往前拖', () => {
    expect(reorder(L, 'd', 0)).toEqual(['d', 'a', 'b', 'c'])
    expect(reorder(L, 'c', 1)).toEqual(['a', 'c', 'b', 'd'])
  })

  it('拖回原地是恒等(自己前后两个落点都算原地)', () => {
    expect(reorder(L, 'b', 1)).toEqual(L)
    expect(reorder(L, 'b', 2)).toEqual(L)
  })

  it('越界夹住,不认识的 id 原样返回', () => {
    expect(reorder(L, 'a', 99)).toEqual(['b', 'c', 'd', 'a'])
    expect(reorder(L, 'a', -5)).toEqual(L)
    expect(reorder(L, 'zz', 0)).toEqual(L)
  })

  it('moveBy 上下各一格是对称的', () => {
    expect(moveBy(L, 'c', -1)).toEqual(['a', 'c', 'b', 'd'])
    expect(moveBy(moveBy(L, 'c', -1), 'c', 1)).toEqual(L)
  })

  it('moveBy 在两端不动', () => {
    expect(moveBy(L, 'a', -1)).toEqual(L)
    expect(moveBy(L, 'd', 1)).toEqual(L)
  })

  it('原数组不被改', () => {
    const src = [...L]
    reorder(src, 'a', 3)
    moveBy(src, 'a', 1)
    expect(src).toEqual(L)
  })
})

// ── 读盘兜底 ──────────────────────────────────────────────────────────────────

describe('coerce —— 手改过的 / 坏掉的配置文件', () => {
  it('整份不是对象 / 版本不对 -> 空表,不抛', () => {
    for (const junk of [null, undefined, 42, 'x', [], {}, { version: 9, byProject: {} }]) {
      expect(coerceRunStore(junk).byProject).toEqual({})
    }
  })

  it('一个项目节点坏掉不影响别的项目', () => {
    const out = coerceRunStore({ version: 1, byProject: { a: 'garbage', b: { order: ['x'] } } })
    expect(out.byProject.a).toEqual(emptyProjectConfig())
    expect(out.byProject.b.order).toEqual(['x'])
  })

  it('坏字段用默认值,绝不整条丢 —— 丢一条 = 这个项目的钉住全没', () => {
    const cfg = coerceProjectConfig({
      overrides: { 'make::x': { label: '好名字', kind: '不存在的档', target: 'nowhere', pinned: 'yes', hidden: true } }
    })
    expect(cfg.overrides['make::x']).toEqual({ label: '好名字', hidden: true })
  })

  it('override 里一个有效字段都没有就不留这一条', () => {
    expect(coerceProjectConfig({ overrides: { 'make::x': { kind: '瞎写' } } }).overrides).toEqual({})
  })

  it('order / seen 过滤成字符串、去重、有上限', () => {
    const cfg = coerceProjectConfig({ order: ['a', 'a', 42, null, 'b', ''], seen: 'not-an-array' })
    expect(cfg.order).toEqual(['a', 'b'])
    expect(cfg.seen).toEqual([])
    expect(coerceProjectConfig({ order: Array.from({ length: 900 }, (_, i) => `id${i}`) }).order).toHaveLength(500)
  })

  it('用户名字截长,空白名字不算改过', () => {
    expect(coerceProjectConfig({ overrides: { x: { label: 'x'.repeat(80) } } }).overrides.x?.label).toHaveLength(24)
    expect(coerceProjectConfig({ overrides: { x: { label: '   ' } } }).overrides).toEqual({})
  })

  it('custom 缺 exec 的丢掉 —— 留一条跑不了的只会让人点了没反应', () => {
    expect(coerceProjectConfig({ custom: [{ id: 'custom::a', name: 'a' }] }).custom).toEqual([])
  })

  it('custom 的 id 不带前缀就丢 —— 防手改文件时用它盖掉一条发现出来的命令', () => {
    const cfg = coerceProjectConfig({
      custom: [
        { id: 'make::deploy', name: '假冒', exec: 'rm -rf /' },
        { id: 'custom::ok', name: '真的', exec: './x.sh' }
      ]
    })
    expect(cfg.custom.map((c) => c.id)).toEqual(['custom::ok'])
  })

  // I4:`previewCommandId` 这个字段没了。老配置里还写着它的话要**静默丢掉**,不能炸 ——
  // 这条钉的正是"读一份带旧字段的配置不出事,而且旧字段确实没被带回来"。
  it('老配置里的 previewCommandId 被悄悄丢掉,其余字段照常', () => {
    const cfg = coerceProjectConfig({ previewCommandId: 'npm::whatever', seen: ['make::build'] })
    expect((cfg as unknown as Record<string, unknown>)['previewCommandId']).toBeUndefined()
    expect(cfg.seen).toEqual(['make::build'])
  })

  it('往返:coerce 过的配置喂给 merge 不抛', () => {
    const cfg = coerceProjectConfig({ order: ['make::deploy'], overrides: { 'make::deploy': { pinned: true } } })
    expect(() => mergeCommands(FUNCTREE, cfg)).not.toThrow()
  })
})
