#!/usr/bin/env bash
# 给 Selena 造一张**本机固定的自签名代码签名证书**,导入登录钥匙串。
#
# 为什么需要它(别删):ad-hoc 签名(`codesign --sign -`)的"指定要求"**就是 CDHash**,
# 每次重新打包都变 —— macOS 眼里就是另一个 app,应用防火墙 / TCC 的授权对不上新二进制,
# 授了也白授。换成固定证书之后指定要求变成 `certificate root = H"<证书指纹>"`,跨构建逐字不变。
#
# ── ⚠️ 但它治不了 safeStorage 那个启动弹框(2026-09-03 实测,推翻本文件原来的说法)─────────
#   这里原先写着"ad-hoc 签名会让钥匙串 ACL 失效、固定证书能修好",**是错的**,别再照着它排查。
#   app 侧的条目是 svce="selena Safe Storage"(acct 有 "selena" 和 "selena Key" 两个,
#   不是 "Electron Safe Storage" —— 那个是开发态跑未打包 electron 留下的,与 /Applications 无关)。
#   闸② partition list 里存的是**请求进程自己的 partition 身份**,而这个身份只有两种取值:
#   有 TeamIdentifier 的取 `teamid:XXXXXXXXXX`,没有的取 `cdhash:<每次打包都变>`。
#   它**不看**指定要求 —— 所以固定证书在这条路上一点用没有。
#   四条免费出路,逐条实测否掉:
#     · 自签名证书写个 OU 混一个 team id → codesign 只认**苹果签发**证书的 OU,
#       自签名的照样 `TeamIdentifier=not set`;
#     · `security set-generic-password-partition-list -S ""` 清空 → rc=0 但**是 no-op**,
#       dump 前后逐字相同;
#     · 钥匙串访问「允许所有应用程序访问此项目」 → 只拆闸①(requirement 那几条确实没了),
#       闸② 纹丝不动,用 `security` 去读照样弹框;
#     · `security add-generic-password -A` 重建条目 → partition_id 条目**永远存在**,
#       值是 `apple-tool:`,照样不含 Selena 的 cdhash。
#   结论:除非买 Apple Developer ID(拿到稳定的 `teamid:`)或弃用 safeStorage 自管密钥文件,
#   否则**每次 `package.sh --install` 之后首启弹一次框是躲不掉的**。输密码点「始终允许」=
#   往 partition list 追加当前 cdhash,这个 build 之后就不再弹;两个 acct 可能要各点一次。
#   2026-09-03 决定:就这么用,不为它改代码。
#
# ⚠️ 私钥只在这台机器的登录钥匙串里,**不进仓库**。重新生成 = 换了身份 = 上面那些授权
# 要再给一次(仅一次)。
#
# ── ⚠️ 光有证书还不够:不设 partition list,codesign 每次都会弹框 ──────────────────
#   2026-08-30 实测:换成固定证书之后,**每次重装仍然弹钥匙串授权框**,而且点「始终允许」
#   完全不管用 —— 下一轮照弹。
#   原因:macOS 10.12 起,钥匙串密钥的 ACL 是**两道闸**,两道都过才放行:
#     ① trusted application list —— `security import -T/-A` 设的,「始终允许」改的也是这道;
#     ② **partition list** —— 只有 `security set-key-partition-list` 能设,`import` **不设**。
#   导进来时 ② 是空的 ⇒ ① 无论怎么放行,② 一直拦 ⇒ 弹框永远来。
#   所以下面 import 完必须紧跟一条 set-key-partition-list。它自己会问一次登录密码
#   (**不要**用 `-k` 把密码写进命令行 —— 会落进 shell history 和任何抓命令的日志)。
#
#   已经建过证书、正在被这个问题烦的机器,单独跑:  bash scripts/make-signing-cert.sh --fix-acl
set -euo pipefail
NAME="Selena Local Signing"
KC="$HOME/Library/Keychains/login.keychain-db"

# 把那把私钥的 partition list 设成 codesign 能过的三个分区。
#
# ⚠️ `-l` 匹配的是**私钥条目的 PrintName**,不是证书的名字 —— 这两个经常不一样(2026-09-16
#    实测):自签证书是从 p12 用 `-name "$NAME"` 导进来的,PrintName 就等于证书名;而 Xcode
#    建的 Apple Development 私钥,PrintName 字面就是四个字符 `<key>`(dump-keychain 里
#    `0x00000001 <blob>="<key>"`),传证书名进去一条都匹配不上。
#    更坑的是 `security` **先问密码再找条目**,所以选择器写错时你看到的是"输了密码然后没反应",
#    而不是"没找到" —— 别把这个当成"改好了"。
# 所以下面按可能性依次试,第一个真正生效的就停。每试一次会问一次登录密码。
PROBE_ID=""   # 给 verify_sign 用:要验的那个签名身份(指纹或名字)
verify_sign() {
  [ -n "$PROBE_ID" ] || return 0
  local d; d=$(mktemp -d)
  printf 'int main(void){return 0;}\n' > "$d/t.c"
  xcrun clang -o "$d/t" "$d/t.c" 2>/dev/null || { rm -rf "$d"; return 0; }
  codesign --force --sign "$PROBE_ID" --timestamp=none "$d/t" >/dev/null 2>&1
  # 判据不是退出码 —— codesign 失败时退出码也可能是 0(实测)。看签上去没有:
  # 没签成功的话留下的还是链接器那个 adhoc,flags 里带 linker-signed。
  local flags; flags=$(codesign -dvvv "$d/t" 2>&1 | grep -m1 -o 'flags=0x[0-9a-f]*([^)]*)')
  rm -rf "$d"
  case "$flags" in *linker-signed*|"") return 1 ;; *) return 0 ;; esac
}

# `--check [label]` —— 拿一个几百字节的小二进制真签一次,把结果和环境一起打出来。
#
# 为什么要有它:codesign 失败时的 `errSecInternalComponent` 有两种完全不同的成因,
# 而报错一模一样,只能靠"换个环境再签一次"来分辨:
#   ① 私钥 ACL 不放行 —— 那是钥匙串的事,换哪个终端跑都一样失败;
#   ② **当前进程没有安全会话**(SECURITYSESSIONID 空)—— Security 框架弹不出"允许访问"的框,
#      于是直接返回这个错。Selena 的宿主执行通道就是这种。在你自己的 Terminal.app 里跑
#      同一条命令会弹框,点「始终允许」之后就一劳永逸了。
# 所以:在你自己的 Terminal 里跑一次这个,和从 Selena 里跑一次,对比两边的结论。
if [ "${1:-}" = "--check" ]; then
  LBL="${2:-$NAME}"
  PROBE_ID=$(security find-identity -p codesigning 2>/dev/null | grep -m1 -F "$LBL" | awk '{print $2}')
  [ -n "$PROBE_ID" ] || { echo "✗ 钥匙串里没有叫「${LBL}」的签名身份" >&2; exit 2; }
  echo "==> 身份: $PROBE_ID  ($LBL)"
  echo "    安全会话 SECURITYSESSIONID = ${SECURITYSESSIONID:-<空 —— 没有会话,弹不出授权框>}"
  echo "    终端: ${TERM_PROGRAM:-<非终端程序>}  tty: $( [ -t 0 ] && tty || echo '<不是 tty>')"
  D=$(mktemp -d); printf 'int main(void){return 0;}\n' > "$D/t.c"
  xcrun clang -o "$D/t" "$D/t.c" || { echo "✗ 编不出小二进制,先看 xcode-select" >&2; exit 1; }
  echo "==> 签(要弹框就点「始终允许」,那一下是一劳永逸的)"
  codesign --force --sign "$PROBE_ID" --timestamp=none "$D/t" 2>&1 | sed 's/^/    /'
  echo "==> 结果"
  codesign -dvvv "$D/t" 2>&1 | grep -E '^(Authority|TeamIdentifier|CodeDirectory)' | sed 's/^/    /'
  if verify_sign; then echo "    ✅ 签得上 —— 这个环境下没问题"; RC=0
  else echo "    ✗ 还是签不上"; RC=1; fi
  rm -rf "$D"; exit $RC
fi

fix_acl() {
  local label="${1:-$NAME}"
  # 只传 tag,参数在循环里现组 —— label 里有空格和括号,不能靠未加引号的 $var 展开来传。
  local -a tags=(cert-name)
  # 给了非默认 label(= 苹果那张证书)才需要后面两个后备选择器。
  [ "$label" = "$NAME" ] || tags+=(printname all-signing)
  local tag
  for tag in "${tags[@]}"; do
    local -a sel
    case "$tag" in
      cert-name)   sel=(-s -l "$label") ;;   # 自签证书那张:PrintName == 证书名
      printname)   sel=(-s -l '<key>') ;;    # Xcode 建的私钥,PrintName 字面就是 <key>
      all-signing) sel=(-s)
        echo "    ⚠️ 这一个不带 label,会给登录钥匙串里**所有能签名的私钥**都加上 codesign: 分区" >&2 ;;
    esac
    echo "==> 试选择器[$tag]:security set-key-partition-list -S … ${sel[*]}"
    echo "    (接下来问的是你的登录密码;不要用 -k 把它写进命令行,会落进 shell history)"
    if security set-key-partition-list -S apple-tool:,apple:,codesign: "${sel[@]}" "$KC"; then
      if verify_sign; then echo "    ✓ 生效了(拿一个小二进制真签了一次验的)"; return 0; fi
      echo "    密码收了,但签还是签不上 —— 说明这个选择器没匹配到那把私钥,换下一个" >&2
    fi
  done
  echo "✗ 三个选择器都没修好。把 dump 发我:" >&2
  echo "    security dump-keychain $KC | grep -A22 'class: 0x0000000F'" >&2
  return 1
}

# `--fix-acl [label]` —— label 省略就是本机那张自签证书。
#
# ⚠️ **苹果签发的证书也要跑这一下**(2026-09-16 实测):Xcode 建 Apple Development 证书时,
#    给私钥设的 partition list 是 `apple-tool:,apple:`,**没有 codesign:**。图形会话里表现为
#    每次签都弹一个"允许访问"的框;非交互(比如从 Selena 的宿主执行通道跑打包)直接报
#    `errSecInternalComponent`,而 codesign 同时会打一句 "unable to build chain to
#    self-signed root" —— 那句是**误导**,和根证书一点关系没有(加上 SystemRootCertificates
#    搜索路径照样失败,而同一条通道用自签证书签得好好的)。别顺着那句话去查证书链。
#
#    用法:bash scripts/make-signing-cert.sh --fix-acl "Apple Development: 你@邮箱 (XXXXXXXXXX)"
#    完整名字从 `security find-identity -p codesigning` 里抄(**不带 -v**,理由见下面那段)。
#    它会按三个选择器依次试、每试一次问一次登录密码,并且**当场拿一个小二进制真签一次**来验,
#    所以你看到 ✓ 就是真的好了 —— 不必再靠肉眼判断"密码输了好像没报错"。
if [ "${1:-}" = "--fix-acl" ]; then
  LBL="${2:-$NAME}"
  # 拿指纹当 verify_sign 的签名身份:名字里有空格和括号,指纹省事且唯一。
  # ⚠️ 不加 `-v` —— 这台机器上两张证书 trust 都评不过(登录钥匙串里没有系统根),
  #    `-v` 会一张都不剩。见 scripts/package.sh 里同一处注释。
  PROBE_ID=$(security find-identity -p codesigning 2>/dev/null \
    | grep -m1 -F "$LBL" | awk '{print $2}')
  # ⚠️ 这里必须写 ${LBL} 不能写 $LBL —— 后面紧跟着全角「」,某些 locale 下 bash 会把那个
  #    高位字节也当成变量名的一部分(变量变成 `LBL」`),set -u 当场判 unbound variable。
  #    2026-09-16 就是这么炸的,报错长得跟 partition list 一点关系没有。
  [ -n "$PROBE_ID" ] || { echo "✗ 钥匙串里没有叫「${LBL}」的签名身份" >&2; exit 2; }
  fix_acl "$LBL"; exit $?
fi

# `grep -c … >/dev/null` 而不是 `grep -q` —— 同 package.sh 那处,理由见 build-widget.sh
# 的入口点守卫:pipefail 下 grep -q 提前退出会把上游的 SIGPIPE 读成"没匹配上"。
# 这里误判 = 明明有证书还再造一张,等于换签名身份。
if security find-identity -p codesigning 2>/dev/null | grep -c "$NAME" >/dev/null; then
  echo "已经有了:$NAME"
  echo "⚠️ 如果 codesign 仍然每次弹框,跑一次:bash $0 --fix-acl"
  exit 0
fi

D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
cat > "$D/ext.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3
[dn]
CN = Selena Local Signing
O  = Selena
[v3]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -keyout "$D/key.pem" -out "$D/cert.pem" -config "$D/ext.cnf" >/dev/null 2>&1
# ⚠️ 必须用 legacy 算法导出 p12:OpenSSL 3 默认的 AES-256/SHA-256 macOS 的 Security
# 框架读不了,报 "MAC verification failed (wrong password?)" —— 会让人以为是密码错了。
openssl pkcs12 -export -inkey "$D/key.pem" -in "$D/cert.pem" -out "$D/id.p12" \
  -name "$NAME" -passout pass:selena \
  -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 >/dev/null 2>&1
security import "$D/id.p12" -k "$KC" -P selena \
  -T /usr/bin/codesign -T /usr/bin/security -A >/dev/null

# ⚠️ 别删这一行 —— 少了它,上面那句 `-T/-A` 是白设的,codesign 会永远弹框(见文件头)。
PROBE_ID="$NAME"   # 让 fix_acl 设完当场真签一次来验,别只看 security 的退出码
fix_acl

# 不需要把它加进信任链 —— 本机签名不要求 trusted(`find-identity -v` 会显示
# CSSMERR_TP_NOT_TRUSTED,但 `codesign --sign` 照样能用,实测)。
echo "建好了:$NAME"
security find-identity -p codesigning | grep "$NAME" || true
