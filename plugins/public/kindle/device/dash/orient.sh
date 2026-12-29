#!/bin/sh
# orient.sh portrait|landscape_left|landscape_right   设方向;看板模式下立刻换成那个方向的图
# orient.sh cw|ccw    画面跟着顺时针 / 逆时针转 90°(顺时针键、逆时针键调的就是它):
#                     cw:竖放 -> landscape_right,landscape_left -> 竖放;ccw 反过来。
#                     已经转到头(cw 时是 landscape_right,ccw 时是 landscape_left)不转,输出「<当前方向> edge」
# orient.sh toggle    竖放 <-> 上次用的横向(没用过横向就是 landscape_left);旧式「来回切」的键调的是它
# orient.sh [status]  打印当前方向
#
# 方向(README §3.4):landscape_left = 逆时针转 90°、键盘在右;landscape_right = 顺时针转 90°、键盘在左
# 输出一行「<新方向> <结果>」,结果是 show.sh 的第一个词(shown / unchanged / busy / invalid / error),
# 或 saved(普通模式,只记下、不动屏幕)/ noimage(还没收到过这个方向的图,等插件下次推)
. /mnt/us/dash/common.sh

CUR=$(orientation)
case "$1" in
    ""|status) echo "$CUR"; exit 0 ;;
    toggle)
        if [ "$CUR" = portrait ]; then
            NEW=$(cat "$STATE/landscape" 2>/dev/null)
            case "$NEW" in landscape_left|landscape_right) ;; *) NEW=landscape_left ;; esac
        else
            NEW=portrait
        fi
        ;;
    cw)
        case "$CUR" in
            portrait) NEW=landscape_right ;;
            landscape_left) NEW=portrait ;;
            *) echo "$CUR edge"; exit 0 ;;
        esac
        ;;
    ccw)
        case "$CUR" in
            portrait) NEW=landscape_left ;;
            landscape_right) NEW=portrait ;;
            *) echo "$CUR edge"; exit 0 ;;
        esac
        ;;
    portrait|landscape_left|landscape_right) NEW=$1 ;;
    *) echo "usage: orient.sh portrait|landscape_left|landscape_right|cw|ccw|toggle|status"; exit 2 ;;
esac

echo "$NEW" > "$STATE/orientation"
case "$NEW" in landscape_*) echo "$NEW" > "$STATE/landscape" ;; esac
log "orient $CUR -> $NEW"

if framework_running; then echo "$NEW saved"; exit 0; fi
IMG="$STATE/set/$NEW.png"
if [ ! -s "$IMG" ]; then echo "$NEW noimage"; exit 0; fi
# 插件正在推(show.sh 拿着锁)时等一等:不然方向记下了、屏上却还是旧方向,要等下一次推送才转过来
n=0
while :; do
    R=$("$DASH/show.sh" "$IMG")
    RC=$?
    [ "$R" = busy ] && [ $n -lt 8 ] || break
    n=$((n + 1))
    sleep 1
done
echo "$NEW ${R%% *}"
[ $RC -eq 3 ] && RC=0
exit $RC
