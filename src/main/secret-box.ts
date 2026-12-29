// ─────────────────────────────────────────────────────────────────────────────
// secret-box —— 本机密钥盒。**safeStorage 的替代品,签名逐字相同。** MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 全仓五个密钥面(account-store / phone-store / stt-secrets / mcp / harness-secrets)原先
// 都直接 `import { safeStorage } from 'electron'`。这个模块导出**同名同签名**的三个方法,
// 那五处只要把 `safeStorage` 换成 `secretBox`,其余一个字都不用动。
//
// ── 为什么要换掉 safeStorage(2026-09-03 实测 + 09-04 决定)────────────────────────
// 症状:每次 `package.sh --install` 之后**首启弹一次钥匙串授权框**,要人输密码。
//
// 根因**不是**签名证书(那条推理已被推翻,全文在 `scripts/make-signing-cert.sh` 文件头):
// keychain 条目的 ACL 有两道闸,第二道 partition list 里存的是**请求进程自己的 partition
// 身份**,而这个身份只有两种取值 —— 有 TeamIdentifier 取 `teamid:XXXXXXXXXX`,没有则取
// `cdhash:<每次打包都变>`。它**不看**指定要求,所以固定自签名证书在这条路上一点用没有。
// 四条免费出路(自签证书混 OU / 清空 partition list / 「允许所有应用程序访问」/ `-A` 重建
// 条目)已在 09-03 逐条实测否掉。剩下的只有三条:买 Apple Developer ID($99/年,拿到稳定
// `teamid:`)、把登录密码存进 keychain 让脚本去读(**否掉**:登录密码是这台机器上最高权限的
// 凭据之一,任何本地进程 `security` 一句就读走了,降级比它解决的问题严重)、或者这一条。
//
// ⚠️ 这个弹框不只是烦 —— `harness-secrets.ts` 里锁着的是**执行节点的令牌**,不输密码就连不回
//    VM。也就是说它是自举重装(设计文档 §11)里「结果回到发起它的那段对话」的
//    **前置阻塞**,不是一条并列的小毛病。
//
// ── 安全上换了什么(要说清楚,别粉饰)────────────────────────────────────────────
// 从「macOS keychain(登录后解锁 + ACL 两道闸)」降到「文件权限 0600」。这是一次真实的降级。
// 之所以判它可接受,是因为**这个 app 里 keychain 保护的那几样,旁边早就躺着同等敏感度的明文**:
//   · `~/selena-node/.token`(执行节点令牌)是 chmod 600 的明文;
//   · `<userData>/claude-home` 里的 Claude OAuth 凭据是文件。
// 也就是说安全模型本来就不是 "keychain 级",换成 0600 文件不是新开一个洞,是把口径统一。
// 真正的边界仍然是「能读你 home 的进程 = 已经拿到你的一切」,这条没变。
//
// ⚠️ **它不防的**:同一个用户下跑的任何进程(包括每一路 agent)。防的是别的用户、以及从
//    备份/磁盘镜像里翻文件的人 —— 后者正是 phone-store 那条 ⚠️ 关心的场景。
//
// ── 2026-09-04 后记:曾经有一套"双读 + 就地迁移"的过渡逻辑,现已删掉 ──────────────
// 刚换后端时,五个密钥面读到 safeStorage 时代的旧密文(`v10`/`v11` 前缀)会回落给
// `safeStorage.decryptString` 解一次、再用 SB1 重新加密落盘,一台机器一辈子只回落一轮。
// 那套逻辑(`isOurs` 判新旧格式、`migrateEncMap`/`migrateEncValue`、外加一份诊断用的
// `keychain-fallback.log` 面包屑)已经在这台唯一的机器上完成过一轮真实迁移并验证过
// (密文头三字节计数 v10×N → SB1×N),Selena 是单用户单机应用,不存在"别的机器还在用旧格式"
// 的场景。留着它意味着每次启动五个调用面都要扫一遍早就全是 SB1 的表,却再也没有实际会触发
// 的旧密文——纯粹的死代码,所以删掉。**代价说清楚**:如果哪天从迁移完成之前的旧备份里恢复出
// `v10` 密文,`decryptString` 会直接抛(不识别、不回落),表现是那几样凭据要重新登录 ——
// 这不是新引入的风险,是"不给明文降级"这条本来就有的纪律的自然结果。

import { chmodSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { app } from 'electron'
import { writeFileAtomic } from './store-file'

/** 我们自己那份密文的魔数。见 `decryptString` 上关于"为什么这样判得住"的说明。 */
const MAGIC = 'SB1'
const MAGIC_LEN = 3
/** AES-GCM 的 nonce。12 字节是 GCM 的标准长度(96 bit),不要改成 16。 */
const IV_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32
const KEY_MODE = 0o600

/** 密文布局:`SB1` ‖ iv(12) ‖ tag(16) ‖ ciphertext。 */
const HEADER_LEN = MAGIC_LEN + IV_LEN + TAG_LEN

let cachedKey: Buffer | null = null

function keyPath(): string {
  return join(app.getPath('userData'), 'secret.key')
}

/**
 * 权限自愈:文件权限比 0600 宽就修回去。
 *
 * 会宽掉的现实路径:从备份/时间机器恢复、`cp` 到别处再拷回来、用户手贱 `chmod -R`。
 * 修而不是拒绝 —— 拒绝的话用户会突然失去全部凭据,而这个文件的内容并没有因为权限宽了
 * 就不能用。但**要出声**:静默修复等于把一次真实的暴露咽掉了。
 */
function ensureMode(p: string): void {
  try {
    const mode = statSync(p).mode & 0o777
    if (mode !== KEY_MODE) {
      chmodSync(p, KEY_MODE)
      console.warn(`[secret-box] ${p} 的权限是 ${mode.toString(8)},已改回 600 —— 期间它对本机其他用户可读。`)
    }
  } catch {
    /* 读不到就算了,下面 readFileSync 会给出真正的错 */
  }
}

/**
 * 拿密钥;没有就生成一把落盘。**拿不到一律回 null,绝不静默换一把新的。**
 *
 * ⚠️ 这条是本文件最容易被"顺手优化"掉的一条:文件存在但长度不对(截断、被别的东西覆盖)时
 *    **不重新生成**。重新生成的后果是所有已加密的数据当场变成解不开的垃圾,而且是**静默**的
 *    —— 五个调用面都 catch 住解密异常当作"没存过",于是用户看到的是"我的令牌怎么全没了",
 *    没有任何一处报错。宁可回 null 让 `isEncryptionAvailable()` 变 false、让功能明着禁用。
 *    (同样的推理写在 phone-store.ts 的 VAPID 那条 ⚠️ 上,是这个仓库里反复栽出来的口径。)
 */
function loadOrCreateKey(): Buffer | null {
  if (cachedKey) return cachedKey
  const p = keyPath()
  try {
    const buf = readFileSync(p)
    if (buf.length !== KEY_LEN) {
      console.error(`[secret-box] ${p} 长度是 ${buf.length},不是 ${KEY_LEN} —— 密钥文件坏了。不重新生成(那会静默毁掉所有已存的凭据),这台机器上的密钥面从现在起一律报"不可用"。`)
      return null
    }
    ensureMode(p)
    cachedKey = buf
    return buf
  } catch (e) {
    // ENOENT 是正常的首次运行;别的错(权限、盘满)落到下面那次写,写不成也会回 null。
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`[secret-box] 读 ${p} 失败:${(e as Error)?.message}`)
    }
  }
  try {
    const key = randomBytes(KEY_LEN)
    // ⚠️ **必须原子写**(eslint 的 no-restricted-syntax 会拦裸 writeFileSync,这次是它救的场):
    //    裸写先截断再填,进程在中间死掉就留下一个半截的密钥文件 —— 而按上面那条纪律,长度不对
    //    = 永久禁用所有密钥面。也就是说一次不巧的崩溃会把用户的全部凭据锁死。
    //    `writeFileAtomic` 是 write tmp + fsync + rename,`p` 上要么是旧的完整内容、要么是新的。
    //    它顺带 mkdir 了父目录 —— 这一步也不能省:safeStorage 写钥匙串、不碰盘,所以"目录得存在"
    //    是换后端才冒出来的新前提(第一次跑单测就撞上了,clean() 会把 userData 整个删掉)。
    if (!writeFileAtomic(p, key)) {
      console.error(`[secret-box] 写不进密钥文件 ${p}`)
      return null
    }
    // ⚠️ `writeFileAtomic` 不设 mode,rename 进来的是 0644(umask 削过的默认值),所以这一步
    //    不能省。**这中间有一个极短的窗口密钥是 0644 的** —— 收下这个代价,因为替代方案是
    //    自己复刻一遍原子写(那就把上面那条纪律绕过去了);而读路径上的 `ensureMode` 会兜底,
    //    即使这次 chmod 没成,下一次读会再修一遍并出声。
    chmodSync(p, KEY_MODE)
    cachedKey = key
    return key
  } catch (e) {
    console.error(`[secret-box] 建不出密钥文件 ${p}:${(e as Error)?.message}`)
    return null
  }
}

/**
 * 能不能存密钥。**这是 fail-closed 的判据,不是恒真的摆设** —— 密钥文件建不出来
 * (盘满 / 目录只读 / 上面那条"坏了不重生成")时它就是 false,调用方照旧禁用整个功能。
 *
 * 换句话说:phone-store.ts 文件头那条「不可用时整个功能禁用,不给明文降级」**原样成立**,
 * 只是判据从"钥匙串可用吗"换成了"密钥文件可用吗"。
 */
function isEncryptionAvailable(): boolean {
  return loadOrCreateKey() !== null
}

/** 加密。**只产出新格式**,不再写 safeStorage 密文。密钥不可用时抛(与 safeStorage 同)。 */
function encryptString(plain: string): Buffer {
  const key = loadOrCreateKey()
  if (!key) throw new Error('secret-box:密钥不可用,拒绝加密(不做明文降级)')
  const iv = randomBytes(IV_LEN)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return Buffer.concat([Buffer.from(MAGIC, 'ascii'), iv, c.getAuthTag(), ct])
}

/**
 * 解密。**只认自己的格式**:头三字节不是魔数 `SB1` 就抛,不回落、不猜。
 *
 * 判据是头三个字节的魔数。**为什么这判得住**:旧的 `safeStorage` 底下是 Chromium 的
 * OSCrypt,mac/Linux 上的密文以 ASCII `v10`/`v11` 开头,Windows 上是 DPAPI blob(头四字节
 * `01 00 00 00`)—— 都不可能是 `SB1`。而不识别的密文(旧格式 / 已损坏)一律抛,不静默给
 * 出错的明文,也不再像曾经那样回落给 `safeStorage` 解一次(那套过渡逻辑已删,见文件头注)。
 */
function decryptString(enc: Buffer): string {
  if (enc.length < HEADER_LEN || enc.subarray(0, MAGIC_LEN).toString('ascii') !== MAGIC) {
    throw new Error('secret-box:密文不是本机 SB1 格式(旧 safeStorage 密文或已损坏)—— 不回落,不给明文降级')
  }
  const key = loadOrCreateKey()
  if (!key) throw new Error('secret-box:密钥不可用,解不了')
  const iv = enc.subarray(MAGIC_LEN, MAGIC_LEN + IV_LEN)
  const tag = enc.subarray(MAGIC_LEN + IV_LEN, HEADER_LEN)
  const d = createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(enc.subarray(HEADER_LEN)), d.final()]).toString('utf8')
}

/**
 * **与 `safeStorage` 逐字同签名的替身。** 五个密钥面把 `safeStorage` 换成它即可,别的不动。
 */
export const secretBox = {
  isEncryptionAvailable,
  encryptString,
  decryptString
}

/** 测试用:丢掉内存里缓存的密钥,下次调用重新从盘上读。 */
export function __resetSecretBoxForTest(): void {
  cachedKey = null
}
