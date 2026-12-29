#!/usr/bin/env bash
# 在 fixture.sh 造好的目录里再长出几个「做了一半」的仓库:用法 states.sh <目录>。只写这个目录。
set -uo pipefail
cd "$1"; T="$PWD"
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_EDITOR=true
export GIT_AUTHOR_DATE='2026-12-20T10:00:00+0800' GIT_COMMITTER_DATE='2026-12-20T10:00:00+0800'
rm -rf s; mkdir s
(cp -R r s/base; cd s/base; git remote set-url origin ../../up.git; git remote set-url fork ../../fork.git
 git reset -q --hard; git clean -fdq
 git checkout -q -b c1; printf 'one\n' > b.js; git commit -qam 'c1 edit'; echo c1 > c1.txt; git add .; git commit -qm 'c1 more'
 git checkout -q -b c2 main; printf 'two\n' > b.js; git commit -qam 'c2 edit'; echo c2 > c2.txt; git add .; git commit -qm 'c2 more')
new() { cp -R s/base "s/$1"; cd "s/$1"; }
(new merge; git merge c1)
(new rebase; git rebase c1)
(new rebase-edit; GIT_SEQUENCE_EDITOR="perl -pi -e 's/^pick/edit/ if \$. == 1'" git rebase -i main)
(new pick; git cherry-pick main..c1)
(new revert; git checkout -q -b rv c1; git revert --no-edit main..c2)
(new bisect; git bisect start; git bisect bad c2; git bisect good v1.0)
(new am; git format-patch -q -o ../patches main..c1; git am ../patches/*.patch)
(new detached; git checkout -q c1~1; echo z > z.txt)
(new sub; git submodule --quiet add "$T/up.git" mod; git submodule --quiet add "$T/fork.git" lib/two; git config -f .gitmodules submodule.mod.url ../up.git; git config -f .gitmodules submodule.lib/two.url ../fork.git; git add .gitmodules; git commit -qm 'add modules'; cd mod; git checkout -q -b work; echo q > q; git add q; git commit -qm 'in mod'; cd ../lib/two; echo dirty > d; git branch x; git branch y)
(new conflict-del; git rm -q b.js; git commit -qm 'del b'; git merge c1)
(mkdir s/empty; cd s/empty; git init -q; echo a > a; git add a; echo b > b)
exit 0
