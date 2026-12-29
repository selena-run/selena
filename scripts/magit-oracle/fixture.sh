#!/usr/bin/env bash
# 造一个什么都有一点的仓库:用法 fixture.sh <目录>。只写这个目录。
set -euo pipefail
D="$1"; rm -rf "$D"; mkdir -p "$D"; cd "$D"
export GIT_CONFIG_GLOBAL="$PWD/gitconfig" GIT_CONFIG_NOSYSTEM=1
printf '[user]\n name = Tester\n email = t@example.com\n[init]\n defaultBranch = main\n[protocol "file"]\n allow = always\n' > "$GIT_CONFIG_GLOBAL"
export GIT_AUTHOR_DATE='2026-12-20T10:00:00+0800' GIT_COMMITTER_DATE='2026-12-20T10:00:00+0800'
sub() { perl -pi -e "$1" "$2"; }   # mac 与 linux 的 sed -i 不一样
git init -q --bare up.git; git init -q --bare fork.git; git init -q r; cd r
git remote add origin ../up.git; git remote add fork ../fork.git
for i in $(seq 1 40); do echo "line $i"; done > a.txt
printf 'function foo() {\n  const x = 1\n  return x\n}\n' > b.js; mkdir dir; echo d > dir/d.txt; echo del > gone.txt; echo mv > old-name.txt; printf '\0\1\2\3bin' > bin.dat; echo t0 > mode.sh
git add .; git commit -qm 'Initial commit'; git tag v1.0; echo 2 >> dir/d.txt; git commit -qam 'Second commit' -m 'Body text here.'; git push -q origin main; git push -q fork main
echo up > up.txt; git add .; git commit -qm 'Upstream only commit'; git push -q origin main; git reset -q --hard HEAD~1
git branch -q --set-upstream-to=origin/main; git config remote.pushDefault fork
git checkout -qb topic; echo t > t.txt; git add .; git commit -qm 'Topic work'; git checkout -q main; git merge -q --no-ff topic -m "Merge branch 'topic'"
echo local > local.txt; git add .; git commit -qm 'Local commit'
echo s1 >> dir/d.txt; git stash push -qm 'my stash'
sub 's/^line 3$/line three/; s/^line 30$/line thirty/' a.txt
echo st >> local.txt; git add local.txt; git mv old-name.txt new-name.txt; git rm -q gone.txt; echo n > new.txt; git add new.txt
mkdir unt; echo u > unt/u.txt; echo x > 'untracked 中文.txt'; printf 'z' >> bin.dat; sub 's/const x = 1/const x = 2/' b.js; chmod +x mode.sh
