#!/usr/bin/env bash
# 把 Selena 打成本机能双击运行的 app。
#
#   ./scripts/package.sh                 # 构建 + 打包 → dist/mac*/Selena.app
#   ./scripts/package.sh --install       # 顺便装进 /Applications(会覆盖旧的)
#   ./scripts/package.sh --dmg           # 额外出一个 .dmg(想拷到另一台机器时用)
#   ./scripts/package.sh --installer     # 出对外的安装包,收进 dist/release/(文件名固定,官网链接靠它):
#                                        # mac 是 dmg,Linux 是 AppImage + deb,Windows 是 NSIS 的 exe。
#                                        # 只能配公共发行配置;mac 上固定 ad-hoc 签,见签名那段
#   ./scripts/package.sh --no-build      # 跳过 typecheck+vite 构建(out/ 已是最新)
#   ./scripts/package.sh --arch=x64      # 交叉打 Intel 版(默认跟随本机架构)
#   ./scripts/package.sh --profile=<文件> # 按发行配置打:带哪些插件、默认插件源是哪几个(格式见
#                                        # scripts/stage-distribution.mjs 文件头)
#   ./scripts/package.sh --public        # 公共包:用 scripts/profiles/public.json(不带插件、默认带官网的插件源)
#   ./scripts/package.sh --no-profile    # 不用任何发行配置:不带插件、也没有默认源
#
# 三个都不给时:有 private/profiles/default.json 就用它(可选的本地目录,
# 想固定自己的配置就放这儿),没有就等于 --public。
#
# 关于签名:这台机器没有开发者证书,而 Apple Silicon 上「完全没签名」的 .app 会被
# 内核直接拒掉(报「已损坏」)。所以打完包后统一签一次 —— 用的是**本机固定的自签名证书**
# (`make-signing-cert.sh` 造的 "Selena Local Signing"),只在本机有效,不能拿去分发。
# ⚠️ 这里原先写的是 ad-hoc(`codesign --sign -`),**已经不是了**(见下面签名那段的长注释):
#    ad-hoc 的指定要求就是 CDHash、每次重打包都变,产物侧的授权(防火墙/TCC)全部失效。
#
# --install 会**先把旧 app 暂存到 /Applications/Selena.app.prev**,新版起不来就搬回来。
# 理由见下面 DO_INSTALL 那段 —— 一句话:这条命令常常是 Selena 自己派出来的。
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"

DO_BUILD=1
DO_INSTALL=0
INSTALLER=0
TARGET=dir
ARCH=""
PROFILE=""
NO_PROFILE=0
PUBLIC=0
PUBLIC_PROFILE=scripts/profiles/public.json

for arg in "$@"; do
  case "$arg" in
    --install) DO_INSTALL=1 ;;
    --dmg) TARGET=dmg ;;
    --installer) INSTALLER=1; TARGET=dmg ;;
    --no-build) DO_BUILD=0 ;;
    --arch=*) ARCH="${arg#--arch=}" ;;
    --profile=*) PROFILE="${arg#--profile=}" ;;
    --public) PUBLIC=1 ;;
    --no-profile) NO_PROFILE=1 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数:$arg(用 --help 看用法)" >&2; exit 2 ;;
  esac
done

# Electron 二进制的下载源。electron-builder 打包时要按版本拉 electron-v*.zip(和
# node_modules/electron/install.js 共用 @electron/get 的缓存),默认源在国内网络/公司代理下
# 经常半途而废。外面已经设了就尊重外面的。
# ⚠️ 用环境变量、不用 .npmrc 的 electron_mirror:npm 11 对不认识的配置键报
#    `Unknown project config "electron_mirror"`,而且外层 `npm run` 会把它导出成
#    npm_config_electron_mirror,里层每个 npm/npx 再报一遍 `Unknown env config`;npm 12 起直接不认。
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"

PLATFORM="$(uname -s)"
# Linux 的 ARM 机器 `uname -m` 报 aarch64 不是 arm64 —— 只认 arm64 的话会按 x64 去重建 node-pty,
# g++ 报 `unrecognized command-line option '-m64'`(5.4 在 aarch64 VM 上打包撞到的)。
[ -z "$ARCH" ] && case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; *) ARCH=x64 ;; esac

echo "==> 平台 $PLATFORM / 架构 $ARCH / 目标 $TARGET"

if [ $(( NO_PROFILE + PUBLIC + (${#PROFILE} > 0) )) -gt 1 ]; then
  echo "--profile、--public、--no-profile 只能给一个" >&2; exit 2
fi
# 对外的安装包只能是公共那份:别的配置可能带着不该公开的插件或插件源。
if [ "$INSTALLER" = 1 ]; then
  if [ "$NO_PROFILE" = 1 ] || [ -n "$PROFILE" ] || [ "$DO_INSTALL" = 1 ]; then
    echo "--installer 不能和 --profile、--no-profile、--install 一起用" >&2; exit 2
  fi
  PUBLIC=1
fi
if [ -z "$PROFILE" ] && [ "$NO_PROFILE" = 0 ]; then
  if [ "$PUBLIC" = 0 ] && [ -f private/profiles/default.json ]; then
    PROFILE=private/profiles/default.json
  else
    PROFILE="$PUBLIC_PROFILE"
  fi
fi
if [ -n "$PROFILE" ] && [ ! -f "$PROFILE" ]; then
  echo "发行配置 $PROFILE 不存在" >&2; exit 2
fi

# electron-builder 是打包期才用的工具,没装就现装(devDependency)。
if [ ! -x node_modules/.bin/electron-builder ]; then
  echo "==> 安装 electron-builder(首次会拉几十 MB)"
  npm install --save-dev electron-builder
fi

if [ "$DO_BUILD" = 1 ]; then
  # ⚠️ 这里走 `build-if-stale` 而不是直接 `npm run build`(2026-10-22 改)。
  #   这条脚本最常见的入口是工具条上的「打包安装」,而那条路**准备阶段已经跑过一趟**
  #   `node e2e/build-if-stale.mjs`(见 src/main/harness/host-exec.ts 的 buildHostExecScript)。
  #   到这儿再无条件 `npm run build`,就是第二趟:`build-targets.mjs` 自己是增量的,四个目标
  #   全跳过,但 typecheck 它**永远跑**,实测那台 mac 上空转 2.88s。换成同一道闸之后,
  #   stamp 新鲜就在比对那一步直接返回,这 2.88s 是白送的。
  #   判据和准备阶段**用的是同一个** `out/.build-stamp` —— 刻意的:两处对"要不要 build"
  #   的答案必须一致,否则会出现"一处说新鲜、另一处又打一趟"这种看不懂的现象。
  #   代价说清楚:src 没动时这一趟不再跑 typecheck。打包要的是 `out/`,而 `out/` 是上一趟
  #   **typecheck 过了才写下的 stamp** 认证的,所以不会把没过类型检查的产物打进去。
  echo "==> 构建(stamp 新鲜就跳过;要打的话 = typecheck + electron-vite build)"
  node e2e/build-if-stale.mjs
  # 执行节点(colima harness)的 bundle。**不在 `npm run build` 里** —— 它是给另一台机器上的
  # 裸 node 跑的产物,与 electron-vite 那三个目标(main/preload/renderer)没有关系,自己一条 esbuild。
  # electron-builder.yml 的 extraResources 从 dist/harness-node 取它;这一步漏了,那边会静默拷 0 个
  # 文件,装好的 Selena 里一切 colima 就报「找不到 bundle」。所以放在打包**之前**、且不给开关。
  echo "==> npm run build:harness-node(执行节点 bundle,给 extraResources 取用)"
  npm run build:harness-node
else
  [ -f out/main/index.js ] || { echo "out/ 里没有构建产物,别加 --no-build" >&2; exit 1; }
  # --no-build 也得有 bundle:extraResources 是**打包期**读的,缺了照样出一个不能切 colima 的 app。
  [ -f dist/harness-node/selena-harness-node.cjs ] || {
    echo "dist/harness-node/selena-harness-node.cjs 不在 —— 先跑 npm run build:harness-node" >&2; exit 1; }
fi


# 发行配置:按 profile 只构建列出的插件收进 dist/bundled-plugins/<id>/,默认插件源写进
# dist/distribution/distribution.json;electron-builder.yml 的 extraResources 从这两处拷进 Contents/Resources/。
# 没有 profile 就两处都是空的(不带插件、没有默认源)。每次都整个清掉重建,上一趟别的配置打进去的插件不会残留。
# --no-build 也跑:esbuild 打插件几十毫秒,而漏了它的后果是装好的 Selena 里插件静默消失。
if [ -n "$PROFILE" ]; then
  echo "==> 发行配置 $PROFILE(构建其中列的插件 + 写默认插件源)"
  node scripts/stage-distribution.mjs --profile "$PROFILE"
else
  echo "==> 没有发行配置:不带插件、没有默认插件源"
  node scripts/stage-distribution.mjs
fi

echo "==> 收依赖的许可原文"
node scripts/gen-third-party-licenses.mjs

# 自己的打包前检查(可选):想在这儿多核点什么就放一个 private/prepackage.sh。
if [ -f private/prepackage.sh ]; then
  bash private/prepackage.sh
fi

# ── 直接拿 node_modules 里已经解压好的 Electron.app,不让 builder 再解一遍 zip ──────────
# 2026-12-13 在那台 mac 上实测:不给 electronDist 时,builder 每次打包都把缓存里的
# electron-v*.zip(下载那步命中 ~/Library/Caches/electron,1.6s 就 100%)重新解压到
# dist/mac-arm64,**这一步独占 55s**,整段 electron-builder 59s;给了之后整段 3.7s。
# 和镜像/网络无关 —— 慢的是本地解压,不是下载。
# 产物逐文件比过(路径+大小+类型 6031 项全同,主可执行文件和 Electron Framework 的
# sha256 相同),唯一多出 Resources/default_app.asar(npm 包自带的「拖个 app 进来」
# 默认页,builder 解 zip 时会剔掉),下面签名前删掉它,两条路的产物就一致了。
# 只在两种情况下退回解 zip:
#   · 交叉打包(--arch=x64 跑在 arm64 上):node_modules 里的 Electron 是按本机架构下的;
#   · node_modules 里的 electron 是空壳(下载被打断,见 check-electron-binary.mjs)。
# 版本不用另外核:builder 本来就是从 node_modules/electron/package.json 取的版本号。
EB_DIST_ARG=""
if [ "$PLATFORM" = Darwin ]; then
  EL_BIN=node_modules/electron/dist/Electron.app/Contents/MacOS/Electron
  WANT_LIPO_ARCH="$ARCH"; [ "$ARCH" = x64 ] && WANT_LIPO_ARCH=x86_64
  if [ -x "$EL_BIN" ] && lipo -archs "$EL_BIN" 2>/dev/null | tr ' ' '\n' | grep -qx "$WANT_LIPO_ARCH"; then
    EB_DIST_ARG="-c.electronDist=node_modules/electron/dist"
    echo "==> 用 node_modules/electron/dist 里现成的 Electron.app(跳过 zip 解压)"
  else
    echo "==> node_modules 里没有 $ARCH 的 Electron.app,退回解压 electron zip(要多等一分钟左右)"
  fi
fi

echo "==> electron-builder 打包"
# --publish never:builder 在 CI 上见到 tag 会自己去传 Release,那一步归工作流管。
if [ "$INSTALLER" = 1 ] && [ "$PLATFORM" != Darwin ]; then
  rm -rf dist/release
  rm -f dist/*.AppImage dist/*.deb dist/*.exe
  mkdir -p dist/release
  case "$PLATFORM" in
    Linux)
      npx electron-builder --linux AppImage deb --"$ARCH" --publish never
      mv dist/*.AppImage "dist/release/Selena-linux-$ARCH.AppImage"
      mv dist/*.deb "dist/release/Selena-linux-$ARCH.deb" ;;
    *)
      npx electron-builder --win nsis --"$ARCH" --publish never
      mv dist/*.exe "dist/release/Selena-windows-$ARCH.exe" ;;
  esac
  echo "==> 安装包:"
  ls -lh dist/release
  exit 0
fi
case "$PLATFORM" in
  # $EB_DIST_ARG 故意不加引号:空串时要展开成「没有参数」;值里没有空格。
  # mac 上这一趟**永远只出目录**,dmg 放到签名之后用 hdiutil 封(见下面「封 dmg」)。2026-12-22 撞到:
  # 原来直接 `--mac dmg`,builder 在**本脚本签名之前**就把 app 封进了 dmg,dmg 里是没签过的那份。
  Darwin) npx electron-builder --mac dir --"$ARCH" $EB_DIST_ARG ;;
  Linux)  npx electron-builder --linux "$TARGET" --"$ARCH" ;;
  *)      npx electron-builder --win "$TARGET" --"$ARCH" ;;
esac

if [ "$PLATFORM" != "Darwin" ]; then
  echo "==> 完成,产物在 dist/"
  exit 0
fi

APP="$(find dist -maxdepth 2 -name 'Selena.app' -print -quit)"
[ -n "$APP" ] || { echo "没找到 dist/**/Selena.app,打包可能失败了" >&2; exit 1; }
# electronDist 那条路会把 npm 包自带的默认页一起拷进来(解 zip 那条路不会),必须在签名之前删。
rm -f "$APP/Contents/Resources/default_app.asar"

# 签名。--deep 会签内嵌的 Electron Framework 和 Helper;SDK 自带的 claude 在 Resources/ 下,只被当成资源
# 记哈希,不会重签(2026-12-30 比过:和 npm 包里那份逐字节相同,Anthropic 的签名还在)。对外分发要求它
# 原样不动,别加会逐个重签 Resources/ 里可执行文件的写法。
echo "==> ad-hoc 签名 $APP"
# 用本机固定的自签名证书,不再 ad-hoc(`--sign -`)。
# ad-hoc 的"指定要求"就是 CDHash,每次重打包都变 → macOS 当成另一个 app →
# **被签出来的 app** 那一侧全部失效:safeStorage 授权(同步阻塞、启动卡死)、防火墙、TCC。
# 固定证书的指定要求是 `certificate root = H"<指纹>"`,跨构建逐字不变(实测)。
# 没有证书时自动造一张;它只在本机有效,不能拿去分发。
#
# ⚠️ 别把这段和「下面这句 codesign 自己弹框」搞混 —— 是两码事(2026-08-30 栽在这儿):
#   · 上面说的是**产物**被系统怎么认,固定证书解决的是这个;
#   · 下面这句要从登录钥匙串**取私钥**,那是**签名方**的授权,固定证书管不着。
#     它每次都弹、且点「始终允许」无效,根因是私钥的 partition list 没设 ——
#     修法和完整解释在 make-signing-cert.sh 文件头(`--fix-acl`)。
#
# ── 通知中心小组件把这件事搅复杂了(2026-09-16)────────────────────────────────
# 小组件是个 app extension,要进通知中心图库有两条硬要求,都落在签名上:
#   ① 扩展自己必须带 app-sandbox entitlement(chronod 会当场拒掉不带的);
#   ② 签名必须是**苹果签发的证书** —— 自签证书的 `TeamIdentifier` 永远是 not set
#      (原因见 make-signing-cert.sh 第 12-14 行),而扩展与宿主要靠它认父子关系。
# 所以:**有苹果签发的证书就用它签整个 app(含小组件),没有就退回自签、且不装小组件**。
# 两者不能混着签 —— 扩展和宿主的 TeamIdentifier 对不上,系统一样不收。
# ⚠️ **不加 `-v`**(2026-09-16 实测):`find-identity -v` 只列"trust 评估通过"的,而这台机器上
# 那张 Apple Development 证书评不过(登录钥匙串搜索路径里没有系统根钥匙串),于是加了 -v 就
# 一张都找不到、静默退回自签、小组件悄悄不见了。不带 -v 列的是"有私钥的",这才是我们要的;
# 签完之后有 TeamIdentifier 那道断言兜底,不靠这一步筛。
#
# 对外的安装包(--installer)不看钥匙串,固定 ad-hoc:开发证书里写着本人的名字和邮箱,会跟着包公开出去,
# 而且它和自签证书一样过不了别人机器上的 Gatekeeper。以后有了 Developer ID,用 SELENA_SIGN_ID 指定。
APPLE_ID_LINE=""
[ "$INSTALLER" = 1 ] || APPLE_ID_LINE=$(security find-identity -p codesigning 2>/dev/null \
  | grep -m1 -E "Apple Development|Developer ID Application|Mac Developer" || true)
WIDGET_APPEX="$ROOT/.selena-out/SelenaWidget.appex"
WANT_WIDGET=0
if [ "$INSTALLER" = 1 ]; then
  SIGN_ID="${SELENA_SIGN_ID:--}"
  echo "==> 对外安装包,签名身份:$SIGN_ID(- 是 ad-hoc),不带小组件"
elif [ -n "$APPLE_ID_LINE" ]; then
  SIGN_ID=$(echo "$APPLE_ID_LINE" | awk '{print $2}')   # 用指纹,免得名字里的括号/空格被 shell 搅了
  SIGN_DESC=$(echo "$APPLE_ID_LINE" | sed 's/^[^"]*"//;s/"$//')
  WANT_WIDGET=1
  echo "==> 用苹果签发的证书签:$SIGN_DESC"
  # ⚠️ 换签名身份 = 换「指定要求」,macOS 会把这个 app 当成新的一个:safeStorage 授权、
  #    防火墙、TCC 全部要重授一次。**只在第一次换的时候发生**,之后同一张证书是稳定的。
  echo "    (第一次从自签换成它的话,防火墙/钥匙串授权会重弹一次,这是预期的)"
else
  SIGN_ID="Selena Local Signing"
  # `grep -c … >/dev/null` 而不是 `grep -q`:后者一匹配就退出,pipefail 下会把上游的 SIGPIPE
  # 当成失败(踩过,见 build-widget.sh 的入口点守卫)。这里输出短、大概率不会触发,但误判的
  # 后果是"以为没证书、现造一张新的" = 又换一次签名身份,不值得赌。
  if ! security find-identity -p codesigning 2>/dev/null | grep -c "$SIGN_ID" >/dev/null; then
    echo "==> 没有本机签名证书,先造一张"
    bash "$(dirname "$0")/make-signing-cert.sh"
  fi
fi

# ── 先探一次:这把私钥让不让 codesign 非交互地用 ──────────────────────────────
# Xcode 建 Apple Development 证书时,私钥的 partition list 是 `apple-tool:,apple:`,**没有
# codesign:**。图形会话里表现为每次签都弹框,非交互直接 `errSecInternalComponent` ——
# 而 codesign 同时会打一句 "unable to build chain to self-signed root",那句是误导,
# 和证书链一点关系没有(2026-09-16 用 SystemRootCertificates 做过单变量,排除了)。
#
# 探一下再干活,是因为不探的话失败点会落在 `codesign --deep` 那一步:一个 245MB 的 app
# 签到一半报一句看不懂的错,而真正该做的事(跑一次 --fix-acl)一个字都没提。
if [ "$WANT_WIDGET" = 1 ]; then
  PROBE=$(mktemp -d)/probe
  printf 'int main(void){return 0;}\n' > "$PROBE.c"
  xcrun clang -o "$PROBE" "$PROBE.c" 2>/dev/null
  if ! codesign --force --sign "$SIGN_ID" --timestamp=none "$PROBE" >/dev/null 2>&1; then
    echo "✗ 这把私钥 codesign 非交互用不了(errSecInternalComponent)。跑一次这个再来:" >&2
    echo "    bash scripts/make-signing-cert.sh --fix-acl \"$SIGN_DESC\"" >&2
    echo "  (会问一次登录密码;只改这一把密钥的 partition list,不碰别的)" >&2
    rm -rf "$(dirname "$PROBE")"
    exit 1
  fi
  rm -rf "$(dirname "$PROBE")"
fi

# ── 装配小组件 ───────────────────────────────────────────────────────────────
if [ "$WANT_WIDGET" = 1 ]; then
  if bash "$(dirname "$0")/build-widget.sh"; then
    mkdir -p "$APP/Contents/PlugIns"
    rm -rf "$APP/Contents/PlugIns/SelenaWidget.appex"
    cp -R "$WIDGET_APPEX" "$APP/Contents/PlugIns/SelenaWidget.appex"
    # widget-poke 要跟 app 同签名才推得动小组件(见它的文件头),所以放进来一起签。
    # 落点和 src/main/widget-bridge.ts 的 `resolvePoke()` 对齐:Contents/Resources/widget-poke。
    cp "$ROOT/.selena-out/widget-poke" "$APP/Contents/Resources/widget-poke"
    echo "==> 小组件已装进 $APP/Contents/PlugIns/"
  else
    echo "==> 小组件没编出来,这一趟不带它(app 其余部分照常)" >&2
    WANT_WIDGET=0
  fi
fi

# ── 签。顺序是有讲究的,别改回一句 --deep ─────────────────────────────────────
#   `--force --deep` 会**无条件重签**所有内嵌件,包括 appex,而且重签时**不带**我们给它
#   单独指定的 entitlements —— 沙盒那两条就这么没了,然后 chronod 拒收,现象是"图库里找不到"。
# 所以拆成三步:先 --deep 把 Electron Framework / Helper / claude 那堆签掉,再单独把 appex
# 用它自己的 entitlements 重签一遍,最后**只签最外层**把新的 appex 哈希重新封进 CodeResources。
codesign --force --deep --sign "$SIGN_ID" "$APP"
if [ "$WANT_WIDGET" = 1 ]; then
  codesign --force --sign "$SIGN_ID" \
    --entitlements "$ROOT/macos/SelenaWidget/widget.entitlements" \
    "$APP/Contents/PlugIns/SelenaWidget.appex"
  codesign --force --sign "$SIGN_ID" "$APP"   # 不带 --deep:只重封最外层
  # ⚠️⚠️ 换完二进制**必须**把常驻的扩展进程杀掉,否则新代码根本不会被加载。
  # chronod 会把 SelenaWidget 这个扩展进程**保活复用**(实测同一个 pid 跨多次 timeline
  # 请求一直活着),磁盘上的 appex 换了、签了、poke 了,跑的仍然是内存里的旧映像。
  # 最坑的是它**毫无提示**:日志里 Request began/ended 一切正常、Archiving entry 照常,
  # 你会以为"代码生效了但没效果",然后回头去改早就正确的地方。
  # 2026-09-16 我在这上面连着判错好几轮 —— 之前几次改动碰巧生效,是因为进程正好被
  # 系统回收过,属于撞运气,不是机制。
  killall SelenaWidget 2>/dev/null || true
  TEAM=$(codesign -dvvv "$APP/Contents/PlugIns/SelenaWidget.appex" 2>&1 | grep -m1 "^TeamIdentifier=" | sed 's/TeamIdentifier=//')
  echo "    小组件 TeamIdentifier = ${TEAM:-?}"
  # `|| true` 不是装饰:set -e 下,`[ ... ] && echo` 在测试为假时整条返回 1,会把脚本掐了。
  [ "$TEAM" = "not set" ] && echo "    ⚠️ not set —— 这张证书不是苹果签发的,小组件进不了图库" >&2 || true
fi
codesign --verify --deep --strict "$APP" && echo "    签名校验通过"
xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true

echo "==> 产物:$APP($(du -sh "$APP" | cut -f1))"

# ── 封 dmg:从**已签名**的 app 封,用系统自带的 hdiutil ──────────────────────────
# 不用 builder 的 dmg 目标:① 它在本脚本签名之前就封,dmg 里是没签过的 app(见上面打包那段);
# ② 2026-12-22 它的 dmgbuild 那步(要先下 dmgbuild-bundle)在那台 mac 上卡了 6 分钟零产出。
# hdiutil 只要 app + 一个指向 /Applications 的软链,拖进去就是装。封完挂载一次核签名,
# 确保 dmg 里那份就是上面验过的那份。
if [ "$TARGET" = dmg ]; then
  VERSION=$(node -p "require('./package.json').version")
  DMG="dist/Selena-$VERSION-$ARCH.dmg"
  echo "==> 封 dmg(用上面签好的 $APP)→ $DMG"
  rm -f dist/*.dmg dist/*.dmg.blockmap
  STAGE=$(mktemp -d)
  ditto "$APP" "$STAGE/Selena.app"          # ditto 保留扩展属性/签名,cp -R 在个别情况下会丢
  ln -s /Applications "$STAGE/Applications"
  hdiutil create -volname Selena -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null
  rm -rf "$STAGE"
  [ -f "$DMG" ] || { echo "hdiutil 没产出 $DMG" >&2; exit 1; }
  MNT=$(mktemp -d)
  hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG" >/dev/null
  if codesign --verify --deep --strict "$MNT/Selena.app"; then
    echo "    dmg 里的 app 签名校验通过"
    hdiutil detach "$MNT" >/dev/null
  else
    hdiutil detach "$MNT" >/dev/null
    echo "✗ dmg 里的 app 签名校验不过" >&2; exit 1
  fi
  echo "==> dmg:$DMG($(du -h "$DMG" | cut -f1))"
  if [ "$INSTALLER" = 1 ]; then
    rm -rf dist/release && mkdir -p dist/release
    mv "$DMG" "dist/release/Selena-mac-$ARCH.dmg"
    echo "==> 安装包:dist/release/Selena-mac-$ARCH.dmg"
  fi
fi

if [ "$DO_INSTALL" = 1 ]; then
  DEST="/Applications/Selena.app"
  # ⚠️ 旧 app 的暂存位。**reinstall-detached.sh 也认这个路径**(它的 finish() 要在本脚本
  # 被打断、留下「DEST 没了但 PREV 还在」的中间态时把它搬回来)。改这里要连着改那边。
  PREV="$DEST.prev"

  # ── 为什么这一段要有备份和回滚(2026-09-04 补,别简化回 `rm -rf && cp -R`)──────────
  #   原来是先 `rm -rf "$DEST"` 再 `cp -R`:旧 app **先死后拷**,中间没有任何后路。
  #   而这条命令常常是 **Selena 自己派出来的**(宿主执行通道的 MCP server 就在它主进程里),
  #   于是失败形态是:新包装坏 → app 起不来 → 通道没了 → **修 Selena 的唯一手段也没了**,
  #   只能去终端手敲。reinstall-detached.sh 文件头那句「这一轮没装成,旧的也没了」说的就是它。
  #   现在改成 mv 暂存 + 起不来回滚,最坏结果从「没有 Selena」降到「白跑一趟」。
  #
  #   顺带:`mv` 也比 `rm -rf` 对「进程还攥着那个二进制」更宽容 —— rename 不动 inode。
  app_alive() { pgrep -f "$DEST/Contents/MacOS/Selena" >/dev/null 2>&1; }

  # 记下"本来是开着的",装完再把它拉回来 —— 不拉回来的效果就是「点一下打包安装,
  # 自己的窗口没了」,得手动去启动台再开一次。
  WAS_RUNNING=0
  if app_alive; then
    echo "==> Selena 正在运行,先退出"
    WAS_RUNNING=1
    # 先放标记再 quit:⌘Q 现在每次都问「退出 Selena?」,不放的话这一下会停在框上等人点,
    # 下面 15s 等不到、照样换包,`open -a` 叫醒的还是旧进程(src/main/quit-guard.ts 的
    # consumeScriptedQuitMarker;文件名和那边的 SCRIPTED_QUIT_MARKER 绑死)。
    # 数据目录名和下面「好了」那句里说的是同一个。
    QUIT_MARKER="$HOME/Library/Application Support/selena/.quit-without-confirm"
    mkdir -p "$(dirname "$QUIT_MARKER")" && touch "$QUIT_MARKER" || true
    osascript -e 'quit app "Selena"' || true
    # 死等而不是 `sleep 2`:退出要跑完保存、收子进程、断 ssh 隧道,2 秒是拍脑袋的。
    # 等不到也继续(下面是 mv 不是 rm,攥着也搬得走),只是如实说一声。
    for _ in $(seq 1 15); do app_alive || break; sleep 1; done
    app_alive && echo "    (15s 还没退干净,继续 —— 下面是 mv,不会写坏正在跑的二进制)"
    # 退干净了标记已经被消费掉;没退(旧版还不认标记、或卡住了)就别把它留给之后的 ⌘Q。
    rm -f "$QUIT_MARKER"
  fi

  echo "==> 安装到 $DEST(旧的先暂存到 $PREV)"
  rm -rf "$PREV"                      # 上一轮留下的暂存,现在才是能删它的时候
  HAD_PREV=0
  if [ -d "$DEST" ]; then mv "$DEST" "$PREV" && HAD_PREV=1; fi

  # 回滚:把暂存的搬回去并拉起来。没有暂存(首次安装)时只能如实说没有后路。
  rollback() {
    if [ "$HAD_PREV" = 1 ] && [ -d "$PREV" ]; then
      echo "!!! 回滚:把上一版搬回 $DEST"
      rm -rf "$DEST"
      mv "$PREV" "$DEST"
      open -a "$DEST" || echo "    ⚠️ 旧版也没拉起来,手动开一下 $DEST"
    else
      echo "!!! 没有可回滚的上一版(这是首次安装)—— $DEST 现在是空的,手动查上面的日志"
    fi
  }

  if ! cp -R "$APP" "$DEST"; then
    echo "!!! cp 失败"
    rollback
    exit 1
  fi
  xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
  echo "    好了,启动台里能搜到 Selena。数据目录和 npm run dev 共用"
  echo "    (~/Library/Application Support/selena),已有的对话/待办都在。"

  # 只在"本来开着"时拉回来:从终端手敲 `--install` 的人没打算让它顺手弹个 app 出来。
  # `open -a` 而不是直接 exec 二进制 —— 走 LaunchServices,新进程不挂在这条 pty 下面,
  # 否则它会随着这次命令结束一起被收走。
  if [ "$WAS_RUNNING" = 1 ]; then
    echo "==> 刚才是开着的,再拉起来并确认它真的活着"
    open -a "$DEST" || echo "    (open 报错了)"
    # ⚠️ 判据是「起来了、并且 3 秒后还在」。只判前者的话,一个启动即崩的包也会被判成成功。
    #    注意首启的钥匙串弹框**不影响**这条:弹框期间进程是在的。
    ok=0
    for _ in $(seq 1 20); do app_alive && { ok=1; break; }; sleep 1; done
    if [ "$ok" = 1 ]; then sleep 3; app_alive || ok=0; fi
    if [ "$ok" != 1 ]; then
      echo "!!! 新版起不来(20s 内没出现,或出现后 3s 内就没了)"
      rollback
      exit 1
    fi
    echo "    新版起来了"
  else
    echo "    (本来没开着,没有拉起来 —— 所以这一轮**没有**验证过新版能不能启动)"
  fi

  # 走到这儿:要么验过能起,要么调用方本来就没开着。暂存留着不删 —— 它是下一轮的后路,
  # 而且占的是一份 app 的盘(~几百 MB),下一次 --install 会自己清掉。
  [ "$HAD_PREV" = 1 ] && echo "    上一版留在 $PREV(下次 --install 时自动清)"
fi

echo "==> 完成"
