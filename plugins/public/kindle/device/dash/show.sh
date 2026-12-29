#!/bin/sh
# show.sh [-f] <png>   显示一张 600x800 8bit 灰度 PNG
#   -f  内容没变也刷，而且整屏刷（默认 md5 与上次相同就跳过）
#   平时局部刷新:只有变了的像素动,别处不闪。换了页面或方向、满 FULL_EVERY 次、原生界面开着时整屏刷(README §3.2)
#   电脑断开着、或者锁屏页由这边自己走时,不管传来哪张都换成当下的离线页 / 锁屏页(scene.sh 拼的,拼不出就用 away/ 里那张)
#   QUIET=1         换上了也不写日志(link.sh 每 5 分钟换钟点用)
#   SCENE_STRICT=1  拼不出就不动屏幕,输出 noscene、退出 4(scene.sh lock 用)
# 退出码：0 已显示 / 3 内容未变已跳过 / 2 图片不合规 / 1 其他错误（加锁失败等）
# 输出一行：shown <md5> | unchanged <md5> | invalid <原因>
. /mnt/us/dash/common.sh

FORCE=0
[ "$1" = "-f" ] && { FORCE=1; shift; }
SRC="$1"

lock show || { echo "busy"; exit 1; }

# 按转屏键、撤提示、切回看板都走到这里:可爱页挂着的时候,谁都别把收着的看板翻出来
KIND=$(scene_kind)
TMP=
if [ -n "$KIND" ]; then
    SRC="$DASH/away/$(orientation).png"
    TMP=/tmp/scene.$$.png
    trap 'rm -rf "$LOCKDIR" "$TMP"' EXIT INT TERM
    SLOT=$(scene_slot)
    if scene_usable && "$DASH/scene.sh" compose "$KIND" "$TMP"; then
        SRC="$TMP"
    else
        TMP=
        [ "$SCENE_STRICT" = 1 ] && { echo noscene; exit 4; }
    fi
    # 拼不出也记上:到下一个 5 分钟再试,别每 10 秒来一次
    echo "$SLOT" > "$STATE/scene.slot"
fi
[ -n "$SRC" ] && [ -s "$SRC" ] || { echo "invalid no-file"; exit 2; }

# PNG 头校验：签名 + IHDR 宽 600 高 800、位深 8、颜色类型 0(灰度)
HDR=$(hexdump -n 26 -e '26/1 "%02x"' "$SRC" 2>/dev/null)
SIG=$(echo "$HDR" | cut -c1-16)
W=$(echo "$HDR" | cut -c33-40)
H=$(echo "$HDR" | cut -c41-48)
BD=$(echo "$HDR" | cut -c49-50)
CT=$(echo "$HDR" | cut -c51-52)
[ "$SIG" = "89504e470d0a1a0a" ] || { echo "invalid not-png"; log "invalid not-png $SRC"; exit 2; }
[ "$W" = "00000258" ] && [ "$H" = "00000320" ] || { echo "invalid size w=$W h=$H (need 600x800)"; log "invalid size $W $H"; exit 2; }
[ "$BD" = "08" ] && [ "$CT" = "00" ] || { echo "invalid mode bitdepth=$BD colortype=$CT (need 8bit gray)"; log "invalid mode $BD $CT"; exit 2; }
# 文件要完整：最后 12 字节必须是 IEND 块。eips 遇到截断的 PNG 不报错（rc=0）、屏幕也不变 ——
# 不查这一步，show.sh 会回 "shown" 并把半张图记成 current.png（2026-12-21 实测：200 字节的截断图就这样过去了）。
# 查不出「完整但中间数据坏了」的图，那种要解码才知道。
END=$(tail -c 12 "$SRC" | hexdump -e '12/1 "%02x"' 2>/dev/null)
[ "$END" = "0000000049454e44ae426082" ] || { echo "invalid truncated (no IEND)"; log "invalid truncated $SRC"; exit 2; }

SUM=$(md5sum "$SRC" | cut -d' ' -f1)
LAST=$(cat "$STATE/last.md5" 2>/dev/null)
if [ $FORCE -eq 0 ] && [ "$SUM" = "$LAST" ] && [ ! -f "$STATE/offline" ]; then
    echo "unchanged $SUM"
    exit 3
fi

if [ "$SRC" != "$STATE/current.png" ]; then
    cp "$SRC" "$STATE/current.png.tmp" && mv "$STATE/current.png.tmp" "$STATE/current.png" || { echo "error copy"; exit 1; }
fi
lipc-set-prop com.lab126.powerd preventScreenSaver 1 >/dev/null 2>&1
# eips -g = 局部刷新:图是整张给的,屏上只有变了的像素会动。eips -f -g = 整屏刷新(黑白闪一次),清残影。
# 不要再单独 eips -c（多闪一次）
# state/paint =「<哪种页面>:<方向> <上次整屏刷新之后局部刷了几次>」
FULL_EVERY=12
PAGE="${KIND:+scene}:$(orientation)"
WASPAGE=; N=
read WASPAGE N 2>/dev/null < "$STATE/paint"
case "$N" in ''|*[!0-9]*) N=$FULL_EVERY ;; esac
N=$((N + 1))
FULL=
if [ $FORCE -eq 1 ] || [ "$PAGE" != "$WASPAGE" ] || [ $N -gt $FULL_EVERY ] || framework_running; then
    FULL=-f
    N=0
fi
# 先删:画到一半断了的话,下一次整屏刷
rm -f "$STATE/paint"
draw() { eips $FULL -g "$STATE/current.png" >/dev/null 2>&1; }
fb() { md5sum /dev/fb0 2>/dev/null | cut -d' ' -f1; }
# 每个离线包第一次用时验一次:eips 不认的图它不报错、屏幕也不变,那样屏上还是待办和日程。
# 看帧缓冲变没变;读不到帧缓冲就不验
CHECK=
[ -n "$TMP" ] && [ "$SUM" != "$LAST" ] && [ ! -f "$STATE/scene.ok" ] && CHECK=$(fb)
draw
RC=$?
if [ -n "$CHECK" ] && [ $RC -eq 0 ]; then
    if [ "$(fb)" = "$CHECK" ]; then
        cp "$STATE/scene/pack.md5" "$STATE/scene.bad"
        log "scene bad: eips did not draw $SUM"
        rm -f "$STATE/last.md5"
        [ "$SCENE_STRICT" = 1 ] && { echo noscene; exit 4; }
        SRC="$DASH/away/$(orientation).png"
        SUM=$(md5sum "$SRC" | cut -d' ' -f1)
        cp "$SRC" "$STATE/current.png"
        FULL=-f
        N=0
        draw
        RC=$?
    else
        : > "$STATE/scene.ok"
    fi
fi
if [ $RC -ne 0 ]; then
    echo "error eips rc=$RC"; log "eips rc=$RC"; exit 1
fi
echo "$SUM" > "$STATE/last.md5"
echo "$PAGE $N" > "$STATE/paint"
now_s > "$STATE/last_show"
rm -f "$STATE/offline"
[ "$QUIET" = 1 ] || log "shown $SUM"
echo "shown $SUM"
exit 0
