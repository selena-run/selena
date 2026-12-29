#!/usr/bin/env bash
# 造一个固定的小项目。$1 = 目录(会清空重建)
set -euo pipefail
P="$1"; rm -rf "$P"; mkdir -p "$P"/{src/emacs,src/shared,docs,bin}
cd "$P"
for f in src/App.tsx src/helm.tsx src/helm-sources.ts src/swoop.ts src/emacs/helm.ts src/emacs/keymap.ts src/shared/path-match.ts src/shared/ag-query.ts 设计文档 docs/helm-notes.md package.json; do
  printf '// %s\nexport const name = "%s"\n// openHelm here\nfunction foo() {}\n' "$f" "$f" > "$f"
done
{ for i in $(seq 1 60); do case $((i%6)) in 0) echo "const helm$i = openHelm($i)";; 3) echo "function render$i() { return Helm }";; *) echo "// line $i";; esac; done; } > src/swoop.ts
printf '#!/bin/bash\n' > bin/rg   # 垫片:helm-ag 只认输出格式
cat > bin/rg <<'RG'
#!/bin/bash
# 只支持 smart-case + 路径参数
pat=""; paths=(); for a in "$@"; do case "$a" in --*|-*) ;; *) if [ -z "$pat" ]; then pat="$a"; else paths+=("$a"); fi;; esac; done
i=-i; [[ "$pat" =~ [A-Z] ]] && i=
[ ${#paths[@]} = 0 ] && paths=(.)
grep -rnE $i --exclude-dir=.git --exclude-dir=bin -- "$pat" "${paths[@]}" | sed 's|^\./||' | sort -t: -k1,1 -k2,2n
RG
chmod +x bin/rg
git init -q . && git add -A && git -c user.name=o -c user.email=o@o commit -qm init
