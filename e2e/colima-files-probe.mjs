// ─────────────────────────────────────────────────────────────────────────────
// 拖文件进输入框 · 远程项目那一路 —— 手测单 §2 的自动化替身(2.1 / 2.2 / 2.3 / 2.5 / 2.6)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单独一支:§2 那六条是**回归重灾区**。2026-08-27 的 B4(秘书拖 VM 文件却收到一句
// 项目相对路径)就出在这条路上,而它逃过了当时**已经存在**的单测 —— 因为那份 mock 把"电脑此刻
// 停在哪个项目"写死成本机项目,于是「秘书 + 当前项目是远程」这个真实现场在测试里根本构造不出来。
// 这支探针里的 **F-e** 就是那个现场的真机版。
//
// ── 断的是哪一层 ────────────────────────────────────────────────────────────
// `window.api.files.read(paths, projectId)`,也就是渲染层拖放处理器最后调的那一个 IPC
// (`file-intake.ts` 取到绝对路径之后就交给它)。**刻意不去造 DataTransfer 事件**:
//   · 拖放事件那一层的行为由渲染层单测管;
//   · 而"chip 上写的是相对路径还是绝对路径还是一句人话"——全部由这个 IPC 的返回值决定。
// 用 DOM 去测的话,失败模式会从"分类判错了"糊成"没找到选择器"(同 colima-harness-probe 的取舍)。
//
// ── manual 档 ───────────────────────────────────────────────────────────────
// 要一台在跑的 colima VM。前置不齐时**明确 SKIP 并说清缺哪一条**,绝不静默变绿。
//
// 跑法:`npm run build` 之后 `node e2e/colima-files-probe.mjs`
//       (⚠️ 别用 `npm run dev` 的实例 —— harness.mjs 铁律 5:环境里留着 `ELECTRON_RENDERER_URL`
//        的话应用会去加载 dev server 的渲染层,测的根本不是产物。)

import { execFile } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { api, check, eq, group, launchApp, ok, report, skip } from './harness.mjs'
import { butler, tasks } from './seeds.mjs'

const execFileP = promisify(execFile)

// ── VM 侧常量:与 src/main/harness/colima-node.ts 同源 ────────────────────────
const SSH_CONFIG = join(homedir(), '.colima/_lima/colima/ssh.config')
const SSH_HOST = 'lima-colima'
const SSH_BASE = ['-F', SSH_CONFIG, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
/** VM 内沙箱根(= 节点的 SELENA_NODE_CWD_ROOT)。远端项目的 dir 必须落其内。 */
// colima 的 VM 用户是 mac 用户名 + `.guest`;在 VM 里跑时用户名本身就带 .guest。
const VM_WORK = process.env.SELENA_VM_WORK || `/home/${((u) => (u.endsWith('.guest') ? u : `${u}.guest`))(userInfo().username)}/selena-node/work`
/** 这一轮的远端项目。和 H4h 那支**刻意不同名**:两支探针可以并排跑,谁也别删谁的现场。 */
const VM_PROJ = `${VM_WORK}/e2e-files`
/** 项目根**之外**、但仍在 VM 里的一个文件 —— 2.3 那条("chip 上是绝对路径")的靶子。 */
const VM_OUTSIDER = `${VM_WORK}/e2e-files-outsider.log`

/** 1×1 透明 png 的 base64 —— 2.2 要一个**真**图片扩展名的文件,内容不重要。 */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/** 在 VM 里跑一条命令,回 stdout(trim)。失败抛(带 stderr)。 */
const vm = async (cmd) => {
  const { stdout } = await execFileP('ssh', [...SSH_BASE, SSH_HOST, cmd], { timeout: 30_000 })
  return stdout.trim()
}

/** 前置自检。返回 null = 齐了;返回一句人话 = 缺这个。 */
async function preflight() {
  if (!existsSync(SSH_CONFIG)) return `没有 ${SSH_CONFIG}(colima 没起过?先 \`colima start default\`)`
  try {
    await vm('true')
  } catch (e) {
    return `ssh 进不去 ${SSH_HOST}:${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
  }
  return null
}

const main = async () => {
  const missing = await preflight()
  if (missing) {
    group('§2 拖文件 · 远程那一路')
    for (const [id, name] of [
      ['F-a', '2.1 项目内文本 ⇒ 相对路径'],
      ['F-b', '2.2 项目内 png ⇒ 也是 chip,不是待发送图片'],
      ['F-c', '2.3 项目根之外 ⇒ 绝对路径'],
      ['F-d', '2.5 助理(无 projectId)⇒ 一句人话'],
      ['F-e', '★★ 2.5 的真形状:助理 + 电脑正停在那个远程项目上'],
      ['F-f', '2.6 本机项目:行为一字不变']
    ]) {
      skip(id, name, `前置不满足:${missing}`)
    }
    process.exit(report() ? 0 : 1)
  }

  // 造现场。**每次重造**:留着上一轮的文件,"读得到"可能是上一轮的假绿。
  await vm(
    `rm -rf "${VM_PROJ}" "${VM_OUTSIDER}"; ` +
      `mkdir -p "${VM_PROJ}/src/main" "${VM_PROJ}/assets"; ` +
      `printf 'export const x = 1\\n' > "${VM_PROJ}/src/main/agent.ts"; ` +
      `printf '%s' '${PNG_B64}' | base64 -d > "${VM_PROJ}/assets/shot.png"; ` +
      `printf 'outside the project root\\n' > "${VM_OUTSIDER}"`
  )

  // `homeLinks: ['.colima']`:harness 默认把 HOME 指进临时 profile(铁律 1),而 colima-node.ts
  // 用 `homedir()` 找 ssh.config —— 不开这条缝,ssh 一律 "Can't open user config file"。
  const { page, profile } = await launchApp({
    seed: { 'butler.json': butler(), 'tasks.json': tasks() },
    homeLinks: ['.colima']
  })

  // 本机对照组的靶子:两个**真在这台 mac 上**的文件,放临时 profile 里(跑完随 profile 一起清)。
  const localPng = join(profile, 'local-shot.png')
  const localTxt = join(profile, 'local-note.txt')
  writeFileSync(localPng, Buffer.from(PNG_B64, 'base64'))
  writeFileSync(localTxt, 'hello from the host\n')

  group('§2 拖文件 · 远程那一路(真 VM)')

  let vmPid = null

  await check('F-0', '登记一个只在 VM 里存在的项目', async () => {
    const list = await api(page, (d) => window.api.harness.addRemoteProject(d, 'colima', '拖文件探针'), VM_PROJ)
    ok(list, 'addRemoteProject 应返回新的项目列表(null = 被校验拒了)')
    const p = list.projects.find((x) => x.dir === VM_PROJ)
    ok(p, `列表里应有这个远端项目(实际 ${JSON.stringify(list.projects.map((x) => x.dir))})`)
    eq(p.harnessId, 'colima', '项目绑的 harness')
    vmPid = p.id
    // ★ 顺带把「远程项目的目录不该在 mac 上被造出来」再钉一次(H4h-d 同款,这里免费)。
    eq(existsSync(VM_PROJ), false, `宿主上是否存在 ${VM_PROJ}`)
  })

  const read = (paths, projectId) =>
    api(page, ([ps, pid]) => window.api.files.read(ps, pid), [paths, projectId])

  await check('F-a', '2.1 项目内的文本文件 ⇒ project-file + **相对**路径,一个字节都不读', async () => {
    ok(vmPid, '前一条得先登记出项目来')
    const [got] = await read([`${VM_PROJ}/src/main/agent.ts`], vmPid)
    eq(got.kind, 'project-file', `分类(实际回的是 ${JSON.stringify(got)})`)
    eq(got.path, 'src/main/agent.ts', '相对路径')
    // ⚠️ 「一个字节都没读」在这儿是**自动成立**的:这条路径在 mac 上根本不存在(F-0 刚断过),
    //    真去读只会拿到 ENOENT ⇒ `unsupported`。所以 kind 是 project-file 本身就是证据。
    eq(got.content, undefined, '不该带 content(带了 = 有人去读了字节)')
  })

  await check('F-b', '2.2 项目内的 png ⇒ 仍是 project-file,**不是**待发送图片', async () => {
    ok(vmPid, '前一条得先登记出项目来')
    const [got] = await read([`${VM_PROJ}/assets/shot.png`], vmPid)
    // ★ 这是本条的全部内容:走进 `image` 那一支就意味着有人把 VM 里的图片字节**搬到了 mac 内存**
    //   再 base64 进消息体 —— 既读不到(路径不在本机)也不该读(远端文件不在本机留副本)。
    eq(got.kind, 'project-file', `分类(实际回的是 ${JSON.stringify(got).slice(0, 160)})`)
    eq(got.path, 'assets/shot.png', '相对路径')
    eq(got.dataBase64, undefined, '不该带 dataBase64')
  })

  await check('F-c', '2.3 项目根**之外**的 VM 文件 ⇒ project-file + 绝对路径', async () => {
    ok(vmPid, '前一条得先登记出项目来')
    const [got] = await read([VM_OUTSIDER], vmPid)
    eq(got.kind, 'project-file', `分类(实际回的是 ${JSON.stringify(got)})`)
    eq(got.path, VM_OUTSIDER, '绝对路径(VM 坐标系里有效)')
  })

  await check('F-d', '2.5 助理那儿拖(没有 projectId)⇒ 一句说清它在哪台引擎上的人话', async () => {
    const [got] = await read([`${VM_PROJ}/src/main/agent.ts`], undefined)
    eq(got.kind, 'unsupported', `分类(实际回的是 ${JSON.stringify(got)})`)
    ok(
      /引擎|里,这边读不到/.test(got.reason ?? ''),
      `理由里要说清它在哪台引擎上(实际:${got.reason ?? '(空)'})`
    )
  })

  await check('F-e', '★★ 2.5 的真形状:助理拖 + 电脑此刻正停在那个远程项目上', async () => {
    ok(vmPid, '前一条得先登记出项目来')
    // 这一步是全支探针的理由。`projectId` 没指名时,main 那边有一条**会退到「当前项目」**的
    // 老路(`dirForRequest(undefined)`)—— 2026-08-26 加远程分支时漏了这道闸,于是:
    //   秘书(projectId 恒 undefined,因为她不在任何项目里)拖一个 VM 文件,
    //   而电脑刚好停在那个远程项目上 ⇒ 她收到一句**项目相对路径**,
    //   可她的会话跑在这台 mac 上、没有那个落点 ⇒ 附件挂得好好的,她却说找不到文件。
    // 单测那份 mock 当时把"当前项目"写死成本机项目,构造不出这个现场,所以放它过去了。
    await api(page, (id) => window.api.project.setCurrent(id), vmPid)
    const [got] = await read([`${VM_PROJ}/src/main/agent.ts`], undefined)
    ok(
      got.kind !== 'project-file',
      `★ 这就是那个 bug 的形状:回了一句相对路径给一个不在那台机器上的人(实际 ${JSON.stringify(got)})`
    )
    eq(got.kind, 'unsupported', '分类')
  })

  await check('F-f', '2.6 本机文件:行为一字不变(png 仍进待发送图片、文本仍内联)', async () => {
    // 对照组。远程那一支只该在"这条路径归某台远程引擎"时才醒 —— 本机路径必须原封不动走老路。
    const [png] = await read([localPng], undefined)
    eq(png.kind, 'image', `本机 png 的分类(实际 ${JSON.stringify(png).slice(0, 120)})`)
    ok(png.dataBase64?.length > 0, '本机 png 该带字节(它就在这台机器上)')
    const [txt] = await read([localTxt], undefined)
    eq(txt.kind, 'text', `本机文本的分类(实际 ${JSON.stringify(txt).slice(0, 120)})`)
    ok(txt.content?.includes('hello from the host'), '本机文本该带内容')
  })

  // 收拾自己造的现场。⚠️ 放在 report() **之前**,但用 try 包住:清理失败不该把一整轮绿判红。
  try {
    await vm(`rm -rf "${VM_PROJ}" "${VM_OUTSIDER}"`)
  } catch (e) {
    console.log(`\x1b[33m⚑ VM 侧现场没清掉(下一轮会重造,不影响):${e instanceof Error ? e.message : e}\x1b[0m`)
  }

  process.exit(report() ? 0 : 1)
}

await main()
