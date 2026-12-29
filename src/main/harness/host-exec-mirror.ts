// ─────────────────────────────────────────────────────────────────────────────
// host-exec-mirror —— 宿主执行通道里「验证镜像」那一半的**纯函数**:派生路径、闸 ③ 的自检、
// rsync 的 argv、`sync=reuse` 的判据与那句警告。MAIN PROCESS ONLY(跑在这台 mac 上)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 从 host-exec.ts 原样搬出来的(2026-10-31,优化方案 A3「纯函数先拆」)。**这里没有一行 IO、
// 没有一个模块级可变状态** —— rsync 的互斥锁、同步序号、`syncedAt` 那几张表仍然在 host-exec.ts,
// 因为它们是状态,不是规则。
//
// ⚠️ 调用方照旧从 `./host-exec` import(那边原样 re-export)。别把 `verify-ipc.ts` 之类的
//    import 改指到这儿:`verify-ipc.test.ts` 是按 `./harness/host-exec` 这个路径 mock
//    `verifyDirFor` 的,改了路径那份 mock 就落空,测试会真往 `~/workspace` 下派生。
//
// 为什么是「验证镜像」而不是直接跑在某个真项目目录里,以及闸的顺序,见 host-exec.ts 文件头。

import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { HostExecSync } from '../../shared/host-exec'
import type { ColimaTarget } from './colima-node'

/** 验证镜像的家。写死在这:它是「我这台 mac 上放代码的地方」,不是项目配置。 */
export const WORKSPACE_ROOT = join(homedir(), 'workspace')

/** 镜像目录名后缀。`selena` → `selena-verify`,一眼看得出这不是你在改的那份。 */
const VERIFY_SUFFIX = '-verify'

/**
 * 镜像里**在这台 mac 上产出**的东西放哪儿 —— 写在这儿的路径能活过下一次同步。
 *
 * 机制:`buildRsyncArgs` 有 `--delete` 但**没有** `--delete-excluded`,所以被 `--exclude`
 * 挡住的路径对 rsync 是不可见的,`--delete` 也就碰不到它们。`e2e/shots` 早就在吃这个待遇
 * (注释见 {@link RSYNC_EXCLUDES}),这里只是把它从"一个具体目录的补丁"变成一条规矩。
 *
 * ⚠️ **别加 `--delete-excluded`**。那一个选项就会把下面这些全部删掉,而症状是"agent 跑完
 *    测试、下一条命令去读结果,文件不见了" —— 2026-09-09 用户报的正是这个,当时的原因是
 *    产出物落在排除项**之外**。
 */
const RSYNC_OUTPUT_KEEP = [
  // 给 agent 的通用产出区。工具描述里让她把要留下来的东西写这儿(见 node/host-exec-tool.ts)。
  '.selena-out',
  // playwright 两个默认输出目录。它们**在 mac 这边产出**,同步过来的那份没有意义。
  'test-results',
  'playwright-report'
] as const

/**
 * rsync 排除项。两类混在一起,但理由不同,别合并着读:
 *
 *  · 前半是**不该传**的(装出来的、build 出来的、.git);
 *  · 后半是 {@link RSYNC_OUTPUT_KEEP} —— **要保住**的产出物。`e2e/shots` 是这一类的老成员
 *    (截图是在 mac 这边产出的,不该被 VM 那份覆盖),它先于这条规矩存在,所以留在原位。
 *
 * ⚠️ 截图目录**不止一个**。`e2e/labs/shots` 是 2026-10-22 补的:它和 `e2e/shots` 同性质
 *    (mac 这边产出的 png),但路径带一层 `labs/`,而 rsync 里**带斜杠的 pattern 是锚在传输
 *    根上的** —— `e2e/shots` 匹配不到它。漏了的代价是每趟宿主执行白传 61MB / 260 张 png。
 */
const RSYNC_EXCLUDES = [
  'node_modules',
  'out',
  'dist',
  'coverage',
  'e2e/shots',
  'e2e/labs/shots',
  '.git',
  ...RSYNC_OUTPUT_KEEP
] as const

/**
 * 节点上的项目路径 → 这台 mac 上的验证镜像路径。规则写死,**不做配置项**(§2.2 决策 ①):
 * `/home/xxx/work/selena` → `~/workspace/selena-verify`。
 *
 * 绑定关系是**项目 ↔ 镜像**,不是 harness ↔ 镜像:一台 mac 上的多个远程项目若共用一个镜像,
 * 第二个项目的 `--delete` 会清空第一个的内容(然后两边的测试互相"莫名其妙地"失败)。
 *
 * ⚠️ 已知小尾巴,第一版不管:两个**不同 harness 上的同名项目**会派生出同一个路径。真撞上时
 *    症状是反复全量重同步(慢,但不会跑错代码),不是静默错误。
 *
 * @param nodeDir 节点上的 POSIX 绝对路径(SessionConfig.cwd)。
 */
export function verifyDirFor(nodeDir: string, workspaceRoot: string = WORKSPACE_ROOT): string {
  // 手写 basename 而不是 path.basename:nodeDir 是**节点上的 POSIX 路径**,而这段代码跑在 mac
  // 上——今天两边都是 POSIX 所以等价,但把它写成"按 / 切"是在声明这一点,免得哪天有人在
  // Windows 控制面上跑起来、path.basename 开始把 `\` 也当分隔符。
  const base = nodeDir.split('/').filter(Boolean).pop() ?? ''
  if (!base) throw new Error(`拿不到项目目录名(节点路径:${nodeDir || '(空)'})。`)
  return join(workspaceRoot, `${base}${VERIFY_SUFFIX}`)
}

/**
 * 这一趟能不能跳过 rsync。**判据只有两件事**,所以做成纯函数(副作用那半 —— 镜像在不在盘上
 * —— 留在调用点),这样"少了哪一条"能被单测直接钉住。
 *
 *  · 人/agent 明确要了 `reuse`(缺席和任何别的值都算 `refresh`,见 `coerceHostExecSync`);
 *  · 镜像**真的在盘上**。
 *
 * ⚠️ 第二条不是客套。第一次跑时那个目录压根没建过,少了它就是让她在一个空目录里跑命令、
 *    拿一句 `No such file or directory` 去怀疑自己的代码。判据刻意用"盘上在不在"而不是
 *    "我们记过一次 seq":`syncSeqs` 是**进程内**的簿记,重开一次 app 就归零,而镜像还在盘上
 *    —— 拿它当判据会在每次重启后白同步一趟(而那正是这一档要省的东西)。
 */
export function shouldReuseMirror(sync: HostExecSync | undefined, mirrorExists: boolean): boolean {
  return sync === 'reuse' && mirrorExists
}

/**
 * 闸 ③:派生出来的镜像路径撞上真项目了吗?撞上返回那个项目的路径(给人看),否则 null。
 *
 * 「撞上」= 相等 **或** 互为祖先。两个方向都要判:
 *  · 镜像 == 项目 / 镜像是项目的祖先 → rsync 的 `--delete` 会清掉你的工作区;
 *  · 镜像在项目**里面** → 同样不行,那是往你的工作树里塞一份副本(git status 立刻炸)。
 */
export function verifyDirConflict(verifyDir: string, projectDirs: readonly string[]): string | null {
  const v = resolve(verifyDir)
  for (const raw of projectDirs) {
    if (!raw) continue
    const p = resolve(raw)
    if (v === p) return p
    if (v.startsWith(p + sep)) return p
    if (p.startsWith(v + sep)) return p
  }
  return null
}

/**
 * rsync 的完整 argv。**没有一个字符来自 agent** —— 源、目标、排除项全是我们派生出来的,
 * agent 那条 command 只在第 ④ 步进 shell,进不到这里。
 *
 * ⚠️ `-e` 的值是一整个字符串,rsync 用**朴素空格切分**来解析它(不认引号)。所以 sshConfig
 *    路径里若含空格就会切坏。今天它恒是 `~/.colima/_lima/<实例>/ssh.config`,而 macOS 的
 *    homedir 不含空格 —— 真出现时报错是 ssh 的 `-F` 找不到文件,不是静默连错机器。
 *
 * ⚠️ **`ControlMaster=no` / `ControlPath=none` 是刻意的,别为了"少一次握手"去开连接复用。**
 *    (2026-09-09 查启动耗时时评估过,结论是不动。)理由原文在 `colima-node.ts` 的
 *    `baseSshArgs`:挂上 colima 自己的共享 master 之后,杀我们的子进程可能拆不干净、还会
 *    干扰 colima 自身的 ssh 复用。技术上可以另起一个**我们自己的** ControlPath 来绕开那条
 *    (不碰 colima 的 master),但代价/收益不成比例:目标是本机 VM,握手只有百毫秒级,而换来
 *    的是一个长驻 master 进程 + 一个要负责回收的 socket;同步那一趟真正的成本是 2653 个文件
 *    的列表比对,不是握手。要提速该往"少同步点东西"的方向走。
 */
export function buildRsyncArgs(opts: { target: Pick<ColimaTarget, 'sshConfig' | 'host'>; nodeDir: string; verifyDir: string }): string[] {
  const { target, nodeDir, verifyDir } = opts
  const sshCmd = ['ssh', '-F', target.sshConfig, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'].join(' ')
  return [
    '-az',
    '--delete',
    ...RSYNC_EXCLUDES.map((e) => `--exclude=${e}`),
    '-e',
    sshCmd,
    // 两头都必须**带尾斜杠**:源带 = 「同步这个目录的内容」(不带会在目标里多套一层同名目录),
    // 目标带 = 「放进这个目录」。少一个,`--delete` 作用的层级就错了。
    `${target.host}:${nodeDir.replace(/\/+$/, '')}/`,
    `${verifyDir.replace(/\/+$/, '')}/`
  ]
}

/**
 * `sync=reuse` 那一趟要给 agent 的那句话。
 *
 * **为什么必须有它**:`shouldReuseMirror` 跳过同步是**设计**(见它的头注),契约里也警告过
 * (`shared/host-exec-contract.ts` 的 `sync` 那段)。但 2026-09-16 那次连烧三轮说明警告不够:
 * 编译成功、退出码 0、探针照常出数,**三趟输出一模一样**,于是"旧代码"被读成了"方案无效"。
 *
 * ⚠️ 关键在于**谁看得见**。`o.onSync?.({ phase: 'reused' })` 走的是 `announceSync` →
 *    preload → renderer,那是**给人看的那条路**;而 `hostExecResultText`(agent 真正读到的
 *    东西)里一个字都没有。选 `reuse` 的是 agent、被误导的是 agent,它却是唯一被蒙在鼓里的。
 *
 * 处理方式照抄「运行期间镜像被另一次同步改动过」那条(见 host-exec.ts runner 尾巴的 `churned`):
 * **不阻止、不失败,只是不让她拿着一个悄悄错掉的结果去改代码** —— 那正是本通道要消灭的失效类型。
 *
 * `agoMs` 是 `null` 时**不编一个数**:那表示这个进程没同步过这份镜像(重开过 app),
 * 而"不知道多旧"和"刚同步的"差了十万八千里 —— 后者正是这条警告要防的误读。
 */
export function reuseWarning(agoMs: number | null | undefined): string {
  const age =
    agoMs == null
      ? '上次同步是什么时候**不知道**(这个 app 重开过)'
      : `上次同步在 ${Math.round(agoMs / 1000)} 秒前`
  return `⚠️ 这一趟给了 \`sync=reuse\`,**没有重新同步代码** —— ${age}。如果这条命令读了项目代码,你读到的是旧的,而输出里看不出来。要跑你刚改的代码就重跑一次、别给 \`sync\`。`
}
