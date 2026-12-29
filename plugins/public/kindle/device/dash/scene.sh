#!/bin/sh
# scene.sh compose lock|away <输出>   拼出这会儿的锁屏页 / 离线页(整张 PNG)。0 拼好了 / 1 拼不出
# scene.sh lock      屏上换成锁屏页,之后由 link.sh 每 5 分钟换一次钟点。输出和退出码同 show.sh,外加
#                    noscene(退出 4):没有离线包、或者这台拼出来的图显示不了,屏上没动,插件改推整张的锁屏页
# scene.sh install   插件把离线包解到 inbox/scene/ 之后调:核对过再换上。installed <版本> | bad-pack | busy
#
# 离线包(README §7.8)是 Mac 预先压好的一段段 PNG 数据,state/scene/ 里四个文件:
#   head       每张图共用的开头(PNG 签名、宽高)
#   pack.bin   各段,都占整数个 32 字节的块,dd 直接按块取
#   pack.idx   每行「<场景> <方向> <段> <从第几块起> <几块>」,同一场景同一方向的行按顺序接起来就是一张图。
#              场景 = 日期(没有那天的用 any)+ l 锁屏 / a 离线;方向 = p / l / r
#              段 = -(每个钟点都一样)、hNN / mNN(横版的时、分)、clock-<字体>(竖版的钟,去查「clock <字体> <HHMM>」那行)、
#              end(收尾:一天 288 张各一块,最后一栏是这张图该有几段)
#   pack.md5   前三个文件接起来的 md5,也是这个包的版本
# 这里只搬字节,不解码、不压缩、不算校验和:K3 上只有 busybox。
. /mnt/us/dash/common.sh

DIR=$STATE/scene
IN=$DASH/inbox/scene

compose() {  # $1 l|a  $2 输出
    KIND=$1; OUT=$2
    [ -s "$DIR/pack.idx" ] && [ -s "$DIR/pack.bin" ] || return 1
    set -- $(scene_slot)
    DAY=$1; HH=$2; MM=$3
    case "$(orientation)" in landscape_left) O=l ;; landscape_right) O=r ;; *) O=p ;; esac
    ROWS=$(grep "^$DAY$KIND $O " "$DIR/pack.idx")
    [ -n "$ROWS" ] || ROWS=$(grep "^any$KIND $O " "$DIR/pack.idx")
    [ -n "$ROWS" ] || return 1
    cat "$DIR/head" > "$OUT" || return 1
    N=0; BLOCKS=0; WANT=
    # here-doc 喂:用管道的话循环在子 shell 里跑,数的数带不出来
    while read _s _o TAG SKIP COUNT; do
        case "$TAG" in
            -|"h$HH"|"m$MM") ;;
            clock-*)
                set -- $(grep "^clock ${TAG#clock-} $HH$MM " "$DIR/pack.idx")
                SKIP=$4; COUNT=$5
                [ -n "$COUNT" ] || return 1
                ;;
            end)
                WANT=$COUNT
                SKIP=$((SKIP + (${HH#0} * 60 + ${MM#0}) / 5)); COUNT=1
                ;;
            *) continue ;;
        esac
        dd if="$DIR/pack.bin" bs=32 skip="$SKIP" count="$COUNT" 2>/dev/null >> "$OUT" || return 1
        N=$((N + 1)); BLOCKS=$((BLOCKS + COUNT))
    done <<EOF
$ROWS
EOF
    # 少一段的图 eips 可能照样画一半:段数、字节数都要对
    [ -n "$WANT" ] && [ "$N" = "$((WANT + 1))" ] || return 1
    [ "$(($(wc -c < "$OUT")))" = "$(($(wc -c < "$DIR/head") + BLOCKS * 32))" ]
}

case "$1" in
    compose)
        case "$2" in lock) K=l ;; away) K=a ;; *) exit 2 ;; esac
        [ -n "$3" ] || exit 2
        compose "$K" "$3" && exit 0
        rm -f "$3"
        exit 1
        ;;
    lock)
        scene_usable || { echo noscene; exit 4; }
        WAS=none; [ -f "$STATE/private" ] && WAS=$(cat "$STATE/private")
        AWAY=0; is_away && AWAY=1
        # 先立锁屏的记号再撤断开的:中间不留「两个都没有」的空当
        echo scene > "$STATE/private"
        rm -f "$STATE/away" "$STATE/scene.slot"
        R=$(SCENE_STRICT=1 "$DASH/show.sh")
        RC=$?
        case "$R" in
            # 正忙:记号留着,link.sh 十秒内会补上
            shown*|unchanged*|busy) ;;
            *)
                if [ "$WAS" = none ]; then rm -f "$STATE/private"; else echo "$WAS" > "$STATE/private"; fi
                [ $AWAY = 1 ] && : > "$STATE/away"
                ;;
        esac
        echo "$R"
        exit $RC
        ;;
    install)
        V=$(cat "$IN/pack.md5" 2>/dev/null)
        SUM=$(cat "$IN/head" "$IN/pack.bin" "$IN/pack.idx" 2>/dev/null | md5sum | cut -d' ' -f1)
        if [ -z "$V" ] || [ "$V" != "$SUM" ]; then
            rm -rf "$IN"
            echo bad-pack; log "scene bad-pack"
            exit 2
        fi
        # 别在 show.sh 正拼着的时候换
        n=0
        until lock show; do
            n=$((n + 1))
            [ $n -lt 10 ] || { echo busy; exit 1; }
            sleep 1
        done
        rm -rf "$DIR.old"
        [ -d "$DIR" ] && mv "$DIR" "$DIR.old"
        mv "$IN" "$DIR" || { echo "error move"; exit 1; }
        # 删掉 scene.slot:屏上正是这种页的话,link.sh 十秒内用新包重画
        rm -rf "$DIR.old" "$STATE/scene.bad" "$STATE/scene.ok" "$STATE/scene.slot"
        log "scene $V"
        echo "installed $V"
        ;;
    *) echo "usage: scene.sh compose lock|away <out> | lock | install"; exit 2 ;;
esac
