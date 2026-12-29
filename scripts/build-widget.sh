#!/usr/bin/env bash
# 编出通知中心小组件的两件产物。**只编,不签、不装** —— 签和装是 scripts/package.sh 的事,
# 那边才有整个 app 的签名上下文(见文件末尾的说明)。
#
#   .selena-out/SelenaWidget.appex   小组件本体,最终落在 Selena.app/Contents/PlugIns/
#   .selena-out/widget-poke          推一下让系统重画的小 CLI,落在 Contents/Resources/
#
# ── 需要完整的 Xcode,Command Line Tools 不够 ─────────────────────────────────
# spike 第一轮的结论是"编不需要 Xcode",**那条已经作废**(2026-09-16):
#   · 编本体确实只要 CLT 的 swiftc + MacOSX.sdk;
#   · 但用了 AppIntents 的扩展还要 `appintentsmetadataprocessor` 生成元数据,
#     那个工具**只在完整 Xcode 的工具链里**,CLT 没有。缺它的话小组件装上去一起来就崩。
# 签也需要苹果签发的证书(自签证书的 `TeamIdentifier` 永远是 not set),那张证书同样
# 只能从 Xcode 的账号面板里申请(免费 Apple ID 就行)。
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
OUT="$ROOT/.selena-out"
SRC="$ROOT/macos"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "只在 macOS 上有意义(通知中心小组件是 macOS 独有的)"; exit 1
fi

SDK=$(xcrun --show-sdk-path --sdk macosx)
SDKVER=$(xcrun --show-sdk-version --sdk macosx)
ARCH=$(uname -m)   # arm64 / x86_64,跟着本机走
# ⚠️ 别再把 deployment target 顶到当前系统去换玻璃效果 —— 2026-09-16 v14 试过,没用。
#    当时的猜想是"macOS 26 起按构建年份发 Liquid Glass,旧 minos 走兼容外观",证据是
#      苹果 电池/启动磁盘 minos 27.0 → 玻璃 · WPS 最近文件 minos 11.0 → 实心 · 我们 14.0 → 实心
#    把 minos 和 LSMinimumSystemVersion 一起顶到 27.0 重装之后**卡还是实心**,而代价是
#    这个 appex 只能装在 macOS 27 上。真正的分水岭是 chronod 描述符里的
#    `preferredBackgroundStyle`(我们 0 / 那五个透明的苹果小组件 2),设它的
#    `WidgetConfiguration.preferredBackgroundStyle(_:)` 不在公开 SDK 里 —— 见
#    macos/SelenaWidget/SelenaWidget.swift 里 containerBackground 那一段。
#    留这个开关只是为了以后试别的 target,默认跟着 LSMinimumSystemVersion 走。
DEPLOY="${SELENA_WIDGET_DEPLOY:-14.0}"
TARGET="$ARCH-apple-macos$DEPLOY"

mkdir -p "$OUT"
APPEX="$OUT/SelenaWidget.appex"
STAMP="$OUT/widget-build-stamp"

# ── 没改过就别重编(2026-10-22 加)─────────────────────────────────────────────
# 实测那台 mac 上这个脚本要 **6.3s**(swiftc `-O -wmo` 两趟 + appintentsmetadataprocessor
# + actool),而 package.sh 每次 `--install` 都无条件跑它一遍。`macos/` 下那几个文件是整个
# 仓库里改得最少的,绝大多数打包趟次里它编出来的是逐字节相同的东西。
#
# 判据用**内容指纹**,不是文件时间。两个理由:
#   · 产物落在 `.selena-out/`(rsync 的排除项),而**源码是同步过来的** —— rsync 保 mtime,
#     但 `git checkout` 会把 mtime 刷成"现在",于是按时间判会天天误判成脏。
#   · 这道闸判错的方向是致命的那一侧:跳过了不该跳的,装进 app 的是旧 appex,而
#     chronod 还会**保活复用**扩展进程(见 package.sh 里 killall 那段),现象是"改了没反应"
#     且日志一切正常。内容指纹对不上就重编,没有模糊地带。
#
# ⚠️ 指纹里**必须**把环境折进去,不能只摘源码(光排除
#    会变的产物会留盲区,要把源头折进去)。这里折的是:
#      · `$TARGET`(arch + deployment target)和 SDK 版本 —— 它们直接进 swiftc/actool 的参数;
#      · `swiftc --version` —— 换了 Xcode 就变。**AIMP 那个 `--xcode-version` 没有单独量**,
#        因为升 Xcode 必然同时换 swiftc 版本串,而 `xcodebuild -version` 要起一个慢得多的
#        进程;折一次就够,不折两次。
#      · **这个脚本自己**(`cat "$0"`)—— 改编译参数、加一道守卫,都该让下一趟重编。
#    路径类的东西(SDK 路径、toolchain 路径)**不进**指纹:它们跟着 Xcode 安装位置变,
#    而版本串已经代表了同一件事,混进去只会让"换个盘符"也触发重编。
widget_sig() {
  {
    printf '%s\n%s\n' "$TARGET" "$SDKVER"
    xcrun swiftc --version
    cat "$0"
    # 相对路径入哈希(在 $SRC 里 find),绝对路径换台机器就不一样,那是环境不是内容。
    # `-exec … +` 而不是 `| xargs`:文件列表为空时 BSD xargs 会**把命令照跑一遍**,
    # 于是 shasum 转去读 stdin,整个脚本静默挂住 —— `-exec +` 没文件就不执行。
    # 排序放在 shasum **之后**(按 "哈希+路径" 整行排),顺序一样是定的。
    ( cd "$SRC" && find SelenaWidget widget-poke -type f -exec shasum -a 256 {} + | LC_ALL=C sort )
  } | shasum -a 256 | awk '{print $1}'
}
# `SELENA_WIDGET_FORCE=1` 强制重编。留这个开关、而不留"强制跳过"的那一个,是因为两个方向
# 的代价不对称:多编一趟只花 6s,少编一趟是装进 app 一个旧 appex(而且现象是"改了没反应")。
SIG=$(widget_sig)
if [ "${SELENA_WIDGET_FORCE:-0}" != 1 ] && [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$SIG" ] \
   && [ -x "$APPEX/Contents/MacOS/SelenaWidget" ] && [ -x "$OUT/widget-poke" ]; then
  echo "==> 小组件源码/工具链都没变,产物还在 —— 跳过重编($SIG)"
  echo "产物:"
  echo "  $APPEX"
  echo "  $OUT/widget-poke"
  exit 0
fi
# ⚠️ 这里就把旧 stamp 删掉,别等到最后才覆盖:下面任何一步失败(swiftc 挂了、Metadata
#    没生成)都会留下一个**半成品 appex**,而旧 stamp 还在的话,下一趟会拿它当"编好了"。
rm -f "$STAMP"

rm -rf "$APPEX"
mkdir -p "$APPEX/Contents/MacOS"

SOURCES=("$SRC/SelenaWidget/Bridge.swift" "$SRC/SelenaWidget/SelenaWidget.swift")

echo "==> 编 SelenaWidget.appex($TARGET, SDK $SDKVER)"
# -parse-as-library:单文件 Swift 默认按"顶层脚本"解释,那样 @main 会报重复入口。
# -application-extension:告诉编译器这是扩展,用了扩展里不许用的 API 会当场报错而不是
#   运行时才炸。(spike 测过它对能不能被系统收下**没有**影响,留着是为了编译期那道检查。)
#
# ── -wmo 和 -emit-const-values-path 是一对,少一个小组件就起不来 ──────────────────
# 这个扩展用了 `Button(intent:)`,于是链接了 AppIntents。链接了 AppIntents 的 bundle
# **必须**带 Contents/Resources/Metadata.appintents/,否则扩展进程一被 chronod 拉起来就
# EXC_BREAKPOINT —— 栈停在 ExtensionFoundation 的 `_EXRunningExtension._shared` 里,
# 还没轮到我们任何一行代码,现象是"图库里就是没有它",没有任何错误提示。
# (2026-09-16 第九轮 A/B 实测:同一个 widget 摘掉 AppIntents 就不崩;第十轮补上元数据,
#  带 Button 的那版也不崩了。)
#
# 元数据由 Xcode 工具链里的 appintentsmetadataprocessor 生成,它要两个输入:源文件清单、
# 以及 swiftc 吐的 .swiftconstvalues。而 `-emit-const-values-path` **只在 -wmo 下才会被
# 调度** —— 不加 -wmo 时它一声不响地不生成文件,下一步才报"文件不存在"。别删 -wmo。
CONSTVALS="$OUT/SelenaWidget.swiftconstvalues"
PROTOS="$OUT/appintents-protocols.json"
# "要收集哪些协议的一致性"。Xcode 构建时临时生成这份,工具链里没有现成的,所以自己写。
# 多写几个协议名是无害的(只是让 swiftc 多找几种一致性),漏写才会让元数据缺东西。
cat > "$PROTOS" <<'EOF'
["AppIntent","AppEntity","AppEnum","AppShortcutsProvider","DynamicOptionsProvider",
 "EntityQuery","EntityStringQuery","EntityPropertyQuery","IndexedEntity","PersistentAppEntity",
 "TransientAppEntity","WidgetConfigurationIntent","ControlConfigurationIntent",
 "URLRepresentableEntity","URLRepresentableEnum","URLRepresentableIntent",
 "AssistantIntent","AssistantEntity","AssistantEnum","AssistantSchemaIntent"]
EOF
# ⚠️⚠️ `-Xlinker -e -Xlinker _NSExtensionMain` 是这一整套里最不显眼、也最要命的一行。
#    app extension 的入口点必须是 Foundation 的 `_NSExtensionMain`(走传统扩展宿主那条路),
#    不能是 Swift `@main` 生成的 `_main`。少了它,进程起来之后会从 WidgetKit 直接冲进
#    ExtensionKit 的 `_EXExtension.bootstrap` → `_EXRunningExtension._shared`,那里拿不到
#    宿主给的扩展上下文,一条裸 `brk #0x1` 当场 EXC_BREAKPOINT —— 崩溃报告里连原因字符串
#    都没有(asi 为空),现象只是"图库里就是没有它"。
#    这条是 2026-09-16 用 `nm -m` 比出来的:苹果自带的 CalculatorWidget / TipsWidgetExtension
#    都同时有 `_main` 和对 `_NSExtensionMain` 的引用,我们手搓的只有 `_main`。加上之后
#    最小 widget 当场跑通(`Archiving entry 0..3` / `Request ended … - success`,
#    通知中心开始渲染 timelineLiveView)。Xcode 是在 app extension 目标里自动加的,
#    手搓 swiftc 没人替你加。
xcrun swiftc \
  -target "$TARGET" -sdk "$SDK" \
  -parse-as-library -O -wmo -application-extension \
  -module-name SelenaWidget \
  -framework WidgetKit -framework SwiftUI -framework AppIntents -framework Foundation \
  -Xlinker -e -Xlinker _NSExtensionMain \
  -emit-const-values-path "$CONSTVALS" \
  -Xfrontend -const-gather-protocols-file -Xfrontend "$PROTOS" \
  -o "$APPEX/Contents/MacOS/SelenaWidget" \
  "${SOURCES[@]}"
[ -s "$CONSTVALS" ] || { echo "✗ swiftc 没吐出 .swiftconstvalues —— 检查 -wmo 还在不在" >&2; exit 1; }
# 入口点盯死:链接器不报错但没换入口的话,后面一切正常、装上去就是不出现。
#
# ⚠️ 别写成 `nm -m … | grep -q NSExtensionMain || { … }`。这个文件开头是 `set -euo pipefail`,
#    而 `grep -q` 一匹配到就立刻退出 → 上游 `nm` 吃 SIGPIPE 死掉(141) → pipefail 取最右边
#    那个非零码 → **匹配成功反而判成失败**。2026-09-16 实测:二进制里符号明明在,守卫照样
#    报"没有 _NSExtensionMain",把小组件从打包里踢了出去。
#    先落到变量再匹配,管道里就没有提前关闭的读端了。
WIDGET_SYMS=$(nm -m "$APPEX/Contents/MacOS/SelenaWidget")
case "$WIDGET_SYMS" in
  *NSExtensionMain*) ;;
  *) echo "✗ 二进制里没有 _NSExtensionMain —— 入口点没换成功,装上去必崩在 bootstrap" >&2; exit 1 ;;
esac

echo "==> 生成 AppIntents 元数据"
TOOLCHAIN=$(xcrun --find swiftc | sed 's|/usr/bin/swiftc$||')
AIMP="$TOOLCHAIN/usr/bin/appintentsmetadataprocessor"
[ -x "$AIMP" ] || { echo "✗ 找不到 $AIMP(需要完整的 Xcode,不是 Command Line Tools)" >&2; exit 1; }
mkdir -p "$APPEX/Contents/Resources"
printf '%s\n' "${SOURCES[@]}" > "$OUT/appintents-sources.txt"
printf '%s\n' "$CONSTVALS" > "$OUT/appintents-constvals.txt"
"$AIMP" \
  --output "$APPEX/Contents/Resources" \
  --toolchain-dir "$TOOLCHAIN" \
  --module-name SelenaWidget \
  --sdk-root "$SDK" \
  --xcode-version "$(xcodebuild -version 2>/dev/null | tail -1 | awk '{print $NF}')" \
  --platform-family macOS \
  --deployment-target "$DEPLOY" \
  --target-triple "$TARGET" \
  --source-file-list "$OUT/appintents-sources.txt" \
  --swift-const-vals-list "$OUT/appintents-constvals.txt"
[ -f "$APPEX/Contents/Resources/Metadata.appintents/extract.actionsdata" ] || {
  echo "✗ Metadata.appintents 没生成 —— 装上去的小组件会一起来就崩,这里必须硬停" >&2; exit 1; }

echo "==> 编资源目录(Assets.car)"
# 2026-09-16:查"为什么我们的小组件在通知中心里是白卡、苹果自家的是玻璃"时,把这台机器上
# 32 个 widget 扩展挨个比了一遍,**唯一**剩下的结构性差异就是资源目录 —— 真第三方
# (wpsoffice 的 recentfiles.appex,Xcode 编的)有 Assets.car,我们手搓的没有。
# WidgetKit 按约定会去找名为 `WidgetBackground` 的颜色资源;找不到会落到什么默认值,
# 文档没写。所以这里补上,把它设成全透明,再由 Info.plist 的 NSWidgetBackgroundColorName
# 指名道姓(电池那个 appex 就是这么写的)。
# ⚠️ 这一步失败不能静默跳过:没有 Assets.car 时上面那两个键指向空气,行为只会更奇怪。
ASSETS="$SRC/SelenaWidget/Assets.xcassets"
if [ -d "$ASSETS" ]; then
  xcrun actool "$ASSETS" \
    --compile "$APPEX/Contents/Resources" \
    --platform macosx --minimum-deployment-target "$DEPLOY" \
    --output-format human-readable-text \
    --output-partial-info-plist "$OUT/assets-partial.plist" >/dev/null
  [ -f "$APPEX/Contents/Resources/Assets.car" ] || {
    echo "✗ actool 没吐出 Assets.car" >&2; exit 1; }
fi

# Info.plist 里那两个占位符按实际 SDK 填掉(DT* 那一组是给日志/公证工具看的,见 plist 注释)。
sed -e "s/__DTSDKNAME__/macosx$SDKVER/" -e "s/__DTPLATFORMVERSION__/$SDKVER/" \
    -e "s/__LSMINIMUM__/$DEPLOY/" \
  "$SRC/SelenaWidget/Info.plist" > "$APPEX/Contents/Info.plist"

echo "==> 编 widget-poke"
# ⚠️ `-sectcreate __TEXT __info_plist` 不是可选项 —— 少了它这支 CLI **一点作用都没有**,
#    而且不报错(2026-09-16 真机踩到:主进程每次改待办都 spawn 它,小组件纹丝不动)。
#    原因:`WidgetCenter.reloadAllTimelines()` 靠 `Bundle.main.bundleIdentifier` 认调用方
#    属于哪个 app,而一个**裸 Mach-O 可执行文件没有 bundle**,那个值是 nil,于是它不知道
#    该去重载谁,消息投出去就没了。
#    "跟着外层 app 一起被签就行"是错的 —— 签名管的是身份校验,不提供 bundle 归属。
#    单文件可执行的标准做法就是把 Info.plist 塞进 __TEXT 段,让 Bundle.main 读得到。
POKE_PLIST="$OUT/widget-poke-Info.plist"
cat > "$POKE_PLIST" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- ⚠️ 必须和宿主 app 的 id 逐字一致(electron-builder.yml 的 appId)。
       小组件的 id 是它加 `.widget`,系统靠这条前缀关系把两者连起来。 -->
  <key>CFBundleIdentifier</key>
  <string>com.selena.app</string>
  <key>CFBundleName</key>
  <string>widget-poke</string>
  <key>CFBundleExecutable</key>
  <string>widget-poke</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
</dict>
</plist>
EOF
xcrun swiftc \
  -target "$TARGET" -sdk "$SDK" \
  -O -framework WidgetKit \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$POKE_PLIST" \
  -o "$OUT/widget-poke" \
  "$SRC/widget-poke/main.swift"
# 盯死:段没塞进去的话,现象和上面说的一样 —— 不报错、不生效。
POKE_SECTS=$(otool -l "$OUT/widget-poke")
case "$POKE_SECTS" in
  *__info_plist*) ;;
  *) echo "✗ widget-poke 里没有 __TEXT,__info_plist 段 —— 推不动小组件" >&2; exit 1 ;;
esac

# 走到这儿 = 上面每一道守卫都过了(入口点、Metadata、Assets.car、__info_plist 段)。
# stamp 只在这一刻写,所以"有 stamp"等价于"上一趟是完整成功的那一趟"。
echo "$SIG" > "$STAMP"

echo
echo "产物:"
echo "  $APPEX"
echo "  $OUT/widget-poke"
echo
# ── 为什么这里不签 ────────────────────────────────────────────────────────────
# 扩展的签名不是独立的一件事:它必须和外层 app 用**同一张**证书,而且顺序是从内往外
# (先签 appex、再签 app)。`codesign --deep` 会把已经签好的内嵌件重签一遍、并且**丢掉
# 我们给 appex 单独指定的 entitlements**(沙盒那两条) —— 所以 package.sh 那句 --deep
# 必须拆开写。整条链只有一个地方拿得到证书,就放在那儿一次做完。
echo "签名与装配由 scripts/package.sh 负责(它会把 appex 放进 Contents/PlugIns/、"
echo "widget-poke 放进 Contents/Resources/,再从内往外签)。"
