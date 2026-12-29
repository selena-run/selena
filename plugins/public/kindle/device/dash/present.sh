#!/bin/sh
# [PRIVATE=1] present.sh [-f]   插件把三个方向的整套图解到 inbox/set/ 之后调:收进 state/set/,再显示当前方向那张
#   整套图 = portrait.png / landscape_left.png / landscape_right.png(都是 600x800 灰度,横的已经转好)
#   收着另外两张是为了按转屏键时不用等 Mac:orient.sh 直接显示对应那张
#   新版插件还会带 landscape_left_edge.png / landscape_right_edge.png:横版底下盖一条「转到头了」的提示,
#   keys.sh 按到头时整张换上去。这次没带(旧版插件)就把手上的删掉,免得留着一张内容过时的
#   PRIVATE=1 = 这套是锁屏页:显示成了就立 state/private,断线时 link.sh 不用再换
#   输出和退出码同 show.sh(显示的是当前方向那张)
. /mnt/us/dash/common.sh

F=""
[ "$1" = "-f" ] && F="-f"
mkdir -p "$STATE/set"
for o in portrait landscape_left landscape_right; do
    if [ -s "$DASH/inbox/set/$o.png" ]; then
        mv -f "$DASH/inbox/set/$o.png" "$STATE/set/$o.png" || { echo "error move $o"; exit 1; }
    fi
done
for o in landscape_left_edge landscape_right_edge; do
    if [ -s "$DASH/inbox/set/$o.png" ]; then
        mv -f "$DASH/inbox/set/$o.png" "$STATE/set/$o.png" || { echo "error move $o"; exit 1; }
    else
        rm -f "$STATE/set/$o.png"
    fi
done
O=$(orientation)
[ -s "$STATE/set/$O.png" ] || { echo "invalid no-file ($O)"; exit 2; }
# Mac 推来了新的:断开页撤掉
rm -f "$STATE/away" "$STATE/private"
"$DASH/show.sh" $F "$STATE/set/$O.png"
RC=$?
if [ "$PRIVATE" = 1 ]; then
    case $RC in 0|3) : > "$STATE/private" ;; esac
fi
exit $RC
