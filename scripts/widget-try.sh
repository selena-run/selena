#!/usr/bin/env bash
# 编 → 换进已装好的 Selena.app → 杀掉常驻扩展进程 → 推一下 → 量通知中心里的卡片颜色。
# 用法: bash scripts/widget-try.sh "<这一趟在试什么>"
#
# 为什么不用 package.sh --install:那一步会把正在跑的 Selena.app `mv` 掉,
# 而这条 host-exec 通道就挂在它身上。这里只换 PlugIns 里那一个 appex。
set -euo pipefail
cd "$(dirname "$0")/.."
TAG="${1:-?}"
APP=/Applications/Selena.app
# ⚠️ 这张证书是本机现造的,没备份私钥 —— 重造一次指纹就换了(见 scripts/make-signing-cert.sh)。
#    所以别写死:按名字现查,查不到就停,不要拿一个空的 -s 往下走。
SIGN=$(security find-identity -v -p codesigning | awk '/Apple Development/{print $2; exit}')
[ -n "$SIGN" ] || { echo "✗ 钥匙串里没有 Apple Development 证书 —— appex 签不了,别往下装"; exit 1; }

bash scripts/build-widget.sh >/dev/null 2>&1 || {
  echo "BUILD FAILED"; bash scripts/build-widget.sh 2>&1 | tail -25; exit 1; }

rm -rf "$APP/Contents/PlugIns/SelenaWidget.appex"
cp -R .selena-out/SelenaWidget.appex "$APP/Contents/PlugIns/"
# ⚠️ 别把它 `>/dev/null 2>&1` 掉。签名失败在这里是**静默的**:装进去一个没签的 appex,
#    chronod 照样收,只是永远不出内容 —— 又是一个"改了没生效"长得像"改了没用"的坑。
codesign --force --sign "$SIGN" \
  --entitlements macos/SelenaWidget/widget.entitlements \
  "$APP/Contents/PlugIns/SelenaWidget.appex"

# ⚠️ 删掉磁盘上归档好的 timeline。这是 2026-09-16 v6 判活那趟挖出来的**根因候选**:
#    换成不透明大红之后屏幕上依然是白卡,而这几个 `*.chrono-timeline` 的 mtime 一直停在
#    21:41:56(二进制是 22:04:40 换的)。也就是说 chronod 重启后是从磁盘**恢复老归档**,
#    压根没去问扩展要新的 —— 光 killall 扩展 + killall chronod 是打不掉它的。
rm -rf ~/Library/Containers/com.selena.app.widget/Data/SystemData/com.apple.chrono/timelines/* 2>/dev/null || true

# 让 pluginkit 重新认一遍这个 appex。⚠️ 它报的版本是 **CFBundleShortVersionString**,
# 光顶 CFBundleVersion 它的 Timestamp 不会刷新 —— v3~v5 就是这么卡住的。
pluginkit -r "$APP/Contents/PlugIns/SelenaWidget.appex" >/dev/null 2>&1 || true
pluginkit -a "$APP/Contents/PlugIns/SelenaWidget.appex" >/dev/null 2>&1 || true

# 渲染方案表(Include=系统垫白画布 / Remove=真透)只在**重建渲染会话**那一刻打一次,
# 而且是 debug 级 —— 所以必须在 killall chronod **之前**就把 log stream 挂上,一直挂到
# 探针把通知中心开完。事后 `log show` 取不回 info/debug,那条路是死的。
mkdir -p .selena-out/probe
LOGF=.selena-out/probe/chronod.log
/usr/bin/log stream --level debug --predicate 'process == "chronod"' > "$LOGF" 2>&1 &
LOGPID=$!
sleep 2

# ⚠️ 必须 killall:chronod 会保活复用扩展进程,不杀就一直跑内存里的旧映像,而且毫无提示。
#    chronod 本身也要杀 —— 只杀扩展不会让已经在屏上的实例重建渲染会话。
killall SelenaWidget 2>/dev/null || true
killall chronod 2>/dev/null || true
sleep 2
"$APP/Contents/Resources/widget-poke" >/dev/null 2>&1 || true
sleep 6

# ⚠️ 量的是**桌面上那个小组件窗口自己**,不是整屏截图里的通知中心。
#    通知中心没法用脚本打开(ControlCenter 的菜单栏额外项不走 AX),而 widget-glass-probe.py
#    的前提就是它开着 —— 用户一关,那个探针会在别的窗口上乱找卡片,读出假数据。
python3 scripts/widget-window-probe.py "$TAG"

kill $LOGPID 2>/dev/null || true
echo "--- 渲染方案(⚠️ 原样打印,**不要去重** —— 去重把 color= 那一列合并掉,害我下过按尺寸的错结论):"
grep -i "Environment modifiers did change" "$LOGF" | sed 's/^.*widgetRendererSession\]//' | cut -c1-260 | head -12

# 判活用的三个事实。⚠️ 放在**探针之后**打:run_on_host 只回传输出尾部,ASCII 那一大段
# 会把前面的内容顶掉 —— 上一趟就是这么丢的。
echo "--- 装进去的 CFBundleVersion: $(plutil -extract CFBundleVersion raw "$APP/Contents/PlugIns/SelenaWidget.appex/Contents/Info.plist" 2>/dev/null)"
echo "--- pluginkit: $(pluginkit -mAvvv -p com.apple.widgetkit-extension 2>/dev/null | grep -A2 'com.selena' | tr '\n' ' ')"
echo "--- 归档 mtime(该是刚才,不是几十分钟前); 现在 $(date +%H:%M:%S)"
ls -lT ~/Library/Containers/com.selena.app.widget/Data/SystemData/com.apple.chrono/timelines/SelenaTasks/ 2>/dev/null | awk 'NR>1{print "      "$6,$7,$8,substr($9,1,40)}'
