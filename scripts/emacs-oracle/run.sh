#!/usr/bin/env bash
# 用真 Emacs 把 cases.mjs 跑一遍,写进 golden.json(几秒)。
# EMACS=可执行文件  MWIM_EL=mwim.el 的路径(他的 C-a / C-e 用它)  SPACEMACS_DIR=装着 Spacemacs 的 ~/.emacs.d
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
: "${MWIM_EL:?要给出 mwim.el 的路径}" "${SPACEMACS_DIR:?要给出装着 Spacemacs 的 .emacs.d}"
node --input-type=module -e 'import { pathToFileURL } from "url"; import { writeFileSync } from "fs"
const { CASES } = await import(pathToFileURL(process.argv[1])); writeFileSync(process.argv[2], JSON.stringify(CASES))' "$HERE/cases.mjs" "$W/cases.json"
FID_PROFILE=his MWIM_EL="$MWIM_EL" SPACEMACS_DIR="$SPACEMACS_DIR" ${EMACS:-emacs} -Q --batch -l "$HERE/runner.el" "$W/cases.json" "$W/out.json"
python3 -I -c 'import json, sys
r = json.load(open(sys.argv[1])); print(len(r), "条")
open(sys.argv[2], "w").write("[\n" + ",\n".join(json.dumps(x, ensure_ascii=False) for x in r) + "\n]\n")' "$W/out.json" "$HERE/golden.json"
