#!/usr/bin/env bash
# 从 resources/icon-square.svg 生成手机端(PWA / iOS 主屏)那几档 PNG。
#
# **不挂进 npm run build**:图标一年改不了一次,而 rsvg-convert 是 brew 装的、不在
# package.json 的依赖里 —— 挂进构建就等于给每台机器加一条隐式的系统依赖。产物是
# 提交进仓库的(src/mobile/public/),改画面时手工跑这一下,把 PNG 一起提交。
#
# 为什么是 rsvg-convert 而不是 magick:那张 SVG 里有 feGaussianBlur/feMerge(月晕和
# 星芒的光),ImageMagick 内置的 MSVG 渲染器不认滤镜,出来的图会**丢掉全部光效**
# 且不报错 —— 一种很安静的坏。librsvg 认。
#
#   brew install librsvg   # rsvg-convert
#
# 尺寸这三档的由来:
#   180 = iPhone @3x 的主屏图标原生尺寸(apple-touch-icon 的首选档)
#   192 = manifest 的最小档(Android / Chrome 判"能不能装"的门槛)
#   512 = manifest 的大档(启动画面、应用列表)
set -euo pipefail
cd "$(dirname "$0")/.."

command -v rsvg-convert >/dev/null || { echo "缺 rsvg-convert:brew install librsvg" >&2; exit 1; }

SRC=resources/icon-square.svg
OUT=src/mobile/public

for s in 180 192 512; do
  rsvg-convert -w "$s" -h "$s" "$SRC" -o "$OUT/icon-$s.png"
  echo "  $OUT/icon-$s.png"
done

# 满幅不透明是 iOS 主屏的硬要求(见 icon-square.svg 顶上那段)—— 出了带 alpha 的图就是
# 源文件被改坏了,当场停下比等到真机上发现"图标四角发黑"便宜。
for s in 180 192 512; do
  if [ "$(magick identify -format '%A' "$OUT/icon-$s.png")" != "Undefined" ]; then
    echo "icon-$s.png 带了 alpha 通道 —— iOS 会把透明像素合成成黑色。检查 SVG 是不是又加了圆角/留白。" >&2
    exit 1
  fi
done
echo "好了。"
