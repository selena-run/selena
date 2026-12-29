// 由 scripts/magit-oracle/gen-spec.py 从真 magit 4.5.0 导出,别手改。
import type { Keymap, Menu } from './spec-types'

export const MENUS: Record<string, Menu> = {
  "git-commit-insert-trailer": {"groups":[
    {"cols":[
      {"d":"Insert ... by yourself","items":[
        {"k":"a","c":"git-commit-ack","d":"Ack"},
        {"k":"m","c":"git-commit-modified","d":"Modified"},
        {"k":"r","c":"git-commit-review","d":"Reviewed"},
        {"k":"s","c":"git-commit-signoff","d":"Signed-off"},
        {"k":"t","c":"git-commit-test","d":"Tested"}]},
      {"d":"Insert ... by someone","items":[
        {"k":"C-c","c":"git-commit-cc","d":"Cc"},
        {"k":"C-r","c":"git-commit-reported","d":"Reported"},
        {"k":"C-i","c":"git-commit-suggested","d":"Suggested"},
        {"k":"C-a","c":"git-commit-co-authored","d":"Co-authored"},
        {"k":"C-d","c":"git-commit-co-developed","d":"Co-developed"}]}]}]},
  "magit-am": {"value":["--3way"],"groups":[
    {"d":"Arguments","if":"!magit-am-in-progress-p","items":[
      {"k":"-3","c":"magit-am:--3way","d":"Fall back on 3way merge","t":"switch","a":"--3way"},
      {"k":"-p","c":"magit-apply:-p","d":"Remove leading slashes from paths","t":"option","a":"-p","r":"transient-read-number-N+","e":true},
      {"k":"-c","c":"magit-am:--scissors","d":"Remove text before scissors line","t":"switch","a":"--scissors"},
      {"k":"-k","c":"magit-am:--keep","d":"Inhibit removal of email cruft","t":"switch","a":"--keep"},
      {"k":"-b","c":"magit-am:--keep-non-patch","d":"Limit removal of email cruft","t":"switch","a":"--keep-non-patch"},
      {"k":"-d","c":"magit-am:--committer-date-is-author-date","d":"Use author date as committer date","t":"switch","a":"--committer-date-is-author-date"},
      {"k":"-t","c":"magit-am:--ignore-date","d":"Use current time as author date","t":"switch","a":"--ignore-date"},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"}]},
    {"d":"Apply","if":"!magit-am-in-progress-p","items":[
      {"k":"m","c":"magit-am-apply-maildir","d":"maildir"},
      {"k":"w","c":"magit-am-apply-patches","d":"patches"},
      {"k":"a","c":"magit-patch-apply","d":"plain patch"}]},
    {"d":"Actions","if":"magit-am-in-progress-p","items":[
      {"k":"w","c":"magit-am-continue","d":"Continue"},
      {"k":"s","c":"magit-am-skip","d":"Skip"},
      {"k":"a","c":"magit-am-abort","d":"Abort"}]}]},
  "magit-bisect": {"groups":[
    {"if":"!magit-bisect-in-progress-p","sub":true,"cols":[
      {"d":"Arguments","items":[
        {"k":"-n","c":"magit-bisect:--no-checkout","d":"Don't checkout commits","t":"switch","a":"--no-checkout"},
        {"k":"-p","c":"magit-bisect:--first-parent","d":"Follow only first parent of a merge","t":"switch","a":"--first-parent"},
        {"k":"=o","c":"magit-bisect:--term-old","d":"Old/good term","l":6,"t":"option","a":"--term-old="},
        {"k":"=n","c":"magit-bisect:--term-new","d":"New/bad term","l":6,"t":"option","a":"--term-new="}]},
      {"d":"Actions","items":[
        {"k":"B","c":"magit-bisect-start","d":"Start"},
        {"k":"s","c":"magit-bisect-run","d":"Start script"}]}]},
    {"d":"Actions","if":"magit-bisect-in-progress-p","items":[
      {"k":"B","c":"magit-bisect-bad","d":"Bad"},
      {"k":"g","c":"magit-bisect-good","d":"Good"},
      {"k":"m","c":"magit-bisect-mark","d":"Mark","l":6},
      {"k":"k","c":"magit-bisect-skip","d":"Skip"},
      {"k":"r","c":"magit-bisect-reset","d":"Reset"},
      {"k":"s","c":"magit-bisect-run","d":"Run script"}]}]},
  "magit-blame": {"value":["-w"],"groups":[
    {"d":"Arguments","items":[
      {"k":"-w","c":"magit-blame:-w","d":"Ignore whitespace","t":"switch","a":"-w"},
      {"k":"-r","c":"magit-blame:--root","d":"Do not treat root commits as boundaries","t":"switch","a":"--root"},
      {"k":"-P","c":"magit-blame:--first-parent","d":"Follow only first parent","t":"switch","a":"--first-parent"},
      {"k":"-M","c":"magit-blame:-M","d":"Detect lines moved or copied within a file","t":"option","a":"-M","r":"transient-read-number-N+","e":true},
      {"k":"-C","c":"magit-blame:-C","d":"Detect lines moved or copied between files","t":"option","a":"-C","r":"transient-read-number-N+","e":true}]},
    {"d":"Actions","items":[
      {"k":"b","c":"magit-blame-addition","d":"Show commits adding lines"},
      {"k":"r","c":"magit-blame-removal","d":"Show commits removing lines"},
      {"k":"f","c":"magit-blame-reverse","d":"Show last commits that still have lines"},
      {"k":"m","c":"magit-blame-echo","d":"Blame echo"},
      {"k":"q","c":"magit-blame-quit","d":"Quit blaming"}]},
    {"d":"Refresh","if":"magit-blame-mode","items":[
      {"k":"c","c":"magit-blame-cycle-style","d":"Cycle style","stay":true}]}]},
  "magit-branch": {"groups":[
    {"d":"<(closure (t) nil (concat (propertize \"Configure \" 'face 'transient-heading) (propertize (transient-scope) 'face 'magit-b>","if":"branch-scope","items":[
      {"k":"d","c":"magit-branch.<branch>.description","d":"branch.%s.description","t":"var","v":"branch.%s.description"},
      {"k":"u","c":"magit-branch.<branch>.merge/remote","d":"branch.%s.merge","t":"var","v":"upstream"},
      {"k":"r","c":"magit-branch.<branch>.rebase","d":"branch.%s.rebase","t":"var","v":"branch.%s.rebase","ch":["true","false"]},
      {"k":"p","c":"magit-branch.<branch>.pushRemote","d":"branch.%s.pushRemote","t":"var","v":"branch.%s.pushRemote","r":"magit-list-remotes"}]},
    {"d":"Configure repository defaults","if":"magit-branch-direct-configure","items":[
      {"k":"R","c":"magit-pull.rebase","d":"pull.rebase","t":"var","v":"pull.rebase","ch":["true","false"]},
      {"k":"P","c":"magit-remote.pushDefault","d":"remote.pushDefault","t":"var","v":"remote.pushDefault","r":"magit-list-remotes"},
      {"k":"B","c":"magit-update-default-branch","d":"Update default branch"}]},
    {"d":"Arguments","items":[
      {"k":"-r","c":"magit-branch:--recurse-submodules","d":"Recurse submodules when checking out an existing branch","l":7,"t":"switch","a":"--recurse-submodules"}]},
    {"cols":[
      {"d":"Checkout","items":[
        {"k":"b","c":"magit-checkout","d":"branch/revision"},
        {"k":"l","c":"magit-branch-checkout","d":"local branch"},
        {"k":"o","c":"magit-branch-orphan","d":"new orphan","l":6}]},
      {"d":"","items":[
        {"k":"c","c":"magit-branch-and-checkout","d":"new branch"},
        {"k":"s","c":"magit-branch-spinoff","d":"new spin-off"},
        {"k":"w","c":"magit-worktree-checkout","d":"new worktree","l":5}]},
      {"d":"Create","items":[
        {"k":"n","c":"magit-branch-create","d":"new branch"},
        {"k":"S","c":"magit-branch-spinout","d":"new spin-out"},
        {"k":"W","c":"magit-worktree-branch","d":"new worktree","l":5}]},
      {"d":"Do","items":[
        {"k":"C","c":"magit-branch-configure","d":"configure..."},
        {"k":"m","c":"magit-branch-rename","d":"rename"},
        {"k":"x","c":"magit-branch-reset","d":"reset"},
        {"k":"k","c":"magit-branch-delete","d":"delete"}]},
      {"d":"","items":[
        {"k":"h","c":"magit-branch-shelve","d":"shelve","l":7},
        {"k":"H","c":"magit-branch-unshelve","d":"unshelve","l":7}]}]}]},
  "magit-branch-configure": {"groups":[
    {"d":"<(closure (t) nil (concat (propertize \"Configure \" 'face 'transient-heading) (propertize (transient-scope) 'face 'magit-b>","items":[
      {"k":"d","c":"magit-branch.<branch>.description","d":"branch.%s.description","t":"var","v":"branch.%s.description"},
      {"k":"u","c":"magit-branch.<branch>.merge/remote","d":"branch.%s.merge","t":"var","v":"upstream"},
      {"k":"r","c":"magit-branch.<branch>.rebase","d":"branch.%s.rebase","t":"var","v":"branch.%s.rebase","ch":["true","false"]},
      {"k":"p","c":"magit-branch.<branch>.pushRemote","d":"branch.%s.pushRemote","t":"var","v":"branch.%s.pushRemote","r":"magit-list-remotes"}]},
    {"d":"Configure repository defaults","items":[
      {"k":"R","c":"magit-pull.rebase","d":"pull.rebase","t":"var","v":"pull.rebase","ch":["true","false"]},
      {"k":"P","c":"magit-remote.pushDefault","d":"remote.pushDefault","t":"var","v":"remote.pushDefault","r":"magit-list-remotes"},
      {"k":"B","c":"magit-update-default-branch","d":"Update default branch"}]},
    {"d":"Configure branch creation","items":[
      {"k":"a m","c":"magit-branch.autoSetupMerge","d":"branch.autoSetupMerge","t":"var","v":"branch.autoSetupMerge","ch":["always","true","false"]},
      {"k":"a r","c":"magit-branch.autoSetupRebase","d":"branch.autoSetupRebase","t":"var","v":"branch.autoSetupRebase","ch":["always","local","remote","never"]}]}]},
  "magit-bundle": {"groups":[
    {"d":"Actions","items":[
      {"k":"c","c":"magit-bundle-create","d":"create"},
      {"k":"v","c":"magit-bundle-verify","d":"verify"},
      {"k":"l","c":"magit-bundle-list-heads","d":"list-heads"}]}]},
  "magit-bundle-create": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-a","c":"magit-bundle-create:--all","d":"Include all refs","t":"switch","a":"--all"},
      {"k":"-b","c":"magit-bundle-create:--branches=","d":"Include branches","t":"option","a":"--branches=","e":true},
      {"k":"-t","c":"magit-bundle-create:--tags=","d":"Include tags","t":"option","a":"--tags=","e":true},
      {"k":"-r","c":"magit-bundle-create:--remotes=","d":"Include remotes","t":"option","a":"--remotes=","e":true},
      {"k":"-g","c":"magit-bundle-create:--glob=","d":"Include refs","t":"option","a":"--glob="},
      {"k":"-e","c":"magit-bundle-create:--exclude=","d":"Exclude refs","t":"option","a":"--exclude="},
      {"k":"-n","c":"magit-log:-n","d":"Limit number of commits","t":"option","a":"-n","r":"transient-read-number-N+"},
      {"k":"=s","c":"magit-log:--since","d":"Limit to commits since","t":"option","a":"--since=","r":"transient-read-date"},
      {"k":"=u","c":"magit-log:--until","d":"Limit to commits until","t":"option","a":"--until=","r":"transient-read-date"}]},
    {"d":"Actions","items":[
      {"k":"c","c":"magit-bundle-create","d":"create regular bundle"},
      {"k":"t","c":"magit-bundle-create-tracked","d":"create tracked bundle"},
      {"k":"u","c":"magit-bundle-update-tracked","d":"update tracked bundle"}]}]},
  "magit-cherry-pick": {"value":["--ff"],"inc":[["--ff","-x"]],"groups":[
    {"d":"Arguments","if":"!magit-sequencer-in-progress-p","items":[
      {"k":"-m","c":"magit-cherry-pick:--mainline","d":"Replay merge relative to parent","t":"option","a":"--mainline=","r":"transient-read-number-N+"},
      {"k":"=s","c":"magit-merge:--strategy","d":"Strategy","t":"option","a":"--strategy=","ch":["resolve","recursive","octopus","ours","subtree"]},
      {"k":"-F","c":"magit-cherry-pick:--ff","d":"Attempt fast-forward","t":"switch","a":"--ff"},
      {"k":"-x","c":"magit-cherry-pick:-x","d":"Reference cherry in commit message","t":"switch","a":"-x"},
      {"k":"-e","c":"magit-cherry-pick:--edit","d":"Edit commit messages","t":"switch","a":"--edit"},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"}]},
    {"if":"!magit-sequencer-in-progress-p","cols":[
      {"d":"Apply here","items":[
        {"k":"A","c":"magit-cherry-copy","d":"Pick"},
        {"k":"a","c":"magit-cherry-apply","d":"Apply"},
        {"k":"h","c":"magit-cherry-harvest","d":"Harvest"},
        {"k":"m","c":"magit-merge-squash","d":"Squash"}]},
      {"d":"Apply elsewhere","items":[
        {"k":"d","c":"magit-cherry-donate","d":"Donate"},
        {"k":"n","c":"magit-cherry-spinout","d":"Spinout"},
        {"k":"s","c":"magit-cherry-spinoff","d":"Spinoff"}]}]},
    {"d":"Actions","if":"magit-sequencer-in-progress-p","items":[
      {"k":"A","c":"magit-sequencer-continue","d":"Continue"},
      {"k":"s","c":"magit-sequencer-skip","d":"Skip"},
      {"k":"a","c":"magit-sequencer-abort","d":"Abort"}]}]},
  "magit-clone": {"groups":[
    {"d":"Fetch arguments","items":[
      {"k":"-B","c":"magit-clone:--single-branch","d":"Clone a single branch","t":"switch","a":"--single-branch"},
      {"k":"-n","c":"magit-clone:--no-tags","d":"Do not clone tags","t":"switch","a":"--no-tags"},
      {"k":"-S","c":"magit-clone:--recurse-submodules","d":"Clones submodules","l":6,"t":"switch","a":"--recurse-submodules"},
      {"k":"-l","c":"magit-clone:--no-local","d":"Do not optimize","l":7,"t":"switch","a":"--no-local"}]},
    {"d":"Setup arguments","items":[
      {"k":"-o","c":"magit-clone:--origin=","d":"Set name of remote","t":"option","a":"--origin="},
      {"k":"-b","c":"magit-clone:--branch=","d":"Set HEAD branch","t":"option","a":"--branch="},
      {"k":"-f","c":"magit-clone:--filter","d":"Filter some objects","l":7,"t":"option","a":"--filter=","r":"magit-clone-read-filter"},
      {"k":"-g","c":"magit-clone:--separate-git-dir=","d":"Separate git directory","l":7,"t":"option","a":"--separate-git-dir=","r":"transient-read-directory"},
      {"k":"-t","c":"magit-clone:--template=","d":"Use template directory","l":6,"t":"option","a":"--template=","r":"transient-read-existing-directory"}]},
    {"d":"Local sharing arguments","items":[
      {"k":"-s","c":"magit-clone:--shared","d":"Share objects","t":"switch","a":"--shared"},
      {"k":"-h","c":"magit-clone:--no-hardlinks","d":"Do not use hardlinks","t":"switch","a":"--no-hardlinks"}]},
    {"d":"Clone","items":[
      {"k":"C","c":"magit-clone-regular","d":"regular"},
      {"k":"s","c":"magit-clone-shallow","d":"shallow"},
      {"k":"d","c":"magit-clone-shallow-since","d":"shallow since date","l":7},
      {"k":"e","c":"magit-clone-shallow-exclude","d":"shallow excluding","l":7},
      {"k":">","c":"magit-clone-sparse","d":"sparse checkout","l":6},
      {"k":"b","c":"magit-clone-bare","d":"bare"},
      {"k":"m","c":"magit-clone-mirror","d":"mirror"}]}]},
  "magit-commit": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-a","c":"magit-commit:--all","d":"Stage all modified and deleted files","t":"switch","a":"--all"},
      {"k":"-e","c":"magit-commit:--allow-empty","d":"Allow empty commit","t":"switch","a":"--allow-empty"},
      {"k":"-v","c":"magit-commit:--verbose","d":"Show diff of changes to be committed","t":"switch","a":"--verbose"},
      {"k":"-n","c":"magit-commit:--no-verify","d":"Disable hooks","t":"switch","a":"--no-verify"},
      {"k":"-R","c":"magit-commit:--reset-author","d":"Claim authorship and reset author date","t":"switch","a":"--reset-author"},
      {"k":"-A","c":"magit:--author","d":"Override the author","t":"option","a":"--author=","r":"magit-transient-read-person"},
      {"k":"-D","c":"magit-commit:--date","d":"Override the author date","l":7,"t":"option","a":"--date=","r":"transient-read-date"},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"},
      {"k":"-C","c":"magit-commit:--reuse-message","d":"Reuse commit message","t":"option","a":"--reuse-message=","r":"magit-read-reuse-message"}]},
    {"cols":[
      {"d":"Create","items":[
        {"k":"c","c":"magit-commit-create","d":"Commit"}]},
      {"d":"Edit HEAD","items":[
        {"k":"e","c":"magit-commit-extend","d":"Extend"},
        null,
        {"k":"a","c":"magit-commit-amend","d":"Amend"},
        null,
        {"k":"w","c":"magit-commit-reword","d":"Reword"},
        {"k":"d","c":"magit-commit-reshelve","d":"Reshelve","l":0}]},
      {"d":"Edit","items":[
        {"k":"f","c":"magit-commit-fixup","d":"Fixup"},
        {"k":"s","c":"magit-commit-squash","d":"Squash"},
        {"k":"A","c":"magit-commit-alter","d":"Alter"},
        {"k":"n","c":"magit-commit-augment","d":"Augment"},
        {"k":"W","c":"magit-commit-revise","d":"Revise"}]},
      {"d":"Edit and rebase","items":[
        {"k":"F","c":"magit-commit-instant-fixup","d":"Instant fixup"},
        {"k":"S","c":"magit-commit-instant-squash","d":"Instant squash"},
        null,
        null,
        {"k":"R","c":"magit-rebase-reword-commit","d":"Reword past","l":0}]},
      {"d":"Spread across commits","items":[
        {"k":"x","c":"magit-commit-autofixup","d":"Modified files","l":6},
        {"k":"X","c":"magit-commit-absorb-modules","d":"Updated modules","l":6}]}]}]},
  "magit-commit-absorb": {"value":["-v"],"groups":[
    {"d":"Arguments","items":[
      {"k":"-f","c":"magit-commit-absorb:--force","d":"Skip safety checks","t":"switch","a":"--force"},
      {"k":"-v","c":"magit-commit-absorb:--verbose","d":"Increase verbosity","t":"switch","a":"--verbose"}]},
    {"d":"Actions","items":[
      {"k":"x","c":"magit-commit-absorb","d":"Absorb"}]}]},
  "magit-commit-autofixup": {"value":["-vv"],"groups":[
    {"d":"Arguments","items":[
      {"k":"-c","c":"magit-autofixup:--context","d":"Diff context lines","t":"option","a":"--context=","r":"transient-read-number-N0"},
      {"k":"-s","c":"magit-autofixup:--strict","d":"Strictness","t":"option","a":"--strict=","r":"transient-read-number-N0"},
      {"k":"-v","c":"magit-commit-autofixup:-vv","d":"Increase verbosity","t":"switch","a":"-vv"}]},
    {"d":"Actions","items":[
      {"k":"x","c":"magit-commit-autofixup","d":"Absorb"}]}]},
  "magit-diff": {"value":["--no-ext-diff","--stat"],"groups":[
    {"d":"Limit arguments","items":[
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-i","c":"magit-diff:--ignore-submodules","d":"Ignore submodules","t":"option","a":"--ignore-submodules=","r":"magit-diff-select-ignore-submodules"},
      {"k":"-b","c":"magit-diff-infix-arguments:--ignore-space-change","d":"Ignore whitespace changes","t":"switch","a":"--ignore-space-change"},
      {"k":"-w","c":"magit-diff-infix-arguments:--ignore-all-space","d":"Ignore all whitespace","t":"switch","a":"--ignore-all-space"},
      {"k":"-D","c":"magit-diff-infix-arguments:--irreversible-delete","d":"Omit preimage for deletes","l":5,"t":"switch","a":"--irreversible-delete"}]},
    {"d":"Context arguments","items":[
      {"k":"-U","c":"magit-diff:-U","d":"Context lines","t":"option","a":"-U","r":"transient-read-number-N0"},
      {"k":"-W","c":"magit-diff-infix-arguments:--function-context","d":"Show surrounding functions","t":"switch","a":"--function-context"}]},
    {"d":"Tune arguments","items":[
      {"k":"-A","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","t":"option","a":"--diff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"-X","c":"magit-diff:--diff-merges","d":"Diff merges","t":"option","a":"--diff-merges=","r":"magit-diff-select-merges"},
      {"k":"-M","c":"magit-diff:-M","d":"Detect renames","t":"option","a":"-M","r":"transient-read-number-N+","e":true},
      {"k":"-C","c":"magit-diff:-C","d":"Detect copies","t":"option","a":"-C","r":"transient-read-number-N+","e":true},
      {"k":"-R","c":"magit-diff:-R","d":"Reverse sides","l":5,"t":"switch","a":"-R"},
      {"k":"-m","c":"magit-diff:--color-moved","d":"Color moved lines","l":5,"t":"option","a":"--color-moved=","r":"magit-diff-select-color-moved-mode"},
      {"k":"=w","c":"magit-diff:--color-moved-ws","d":"Whitespace treatment for --color-moved","l":5,"t":"option","a":"--color-moved-ws=","r":"magit-diff-select-color-moved-ws-mode"},
      {"k":"-x","c":"magit-diff:--no-ext-diff","d":"Disallow external diff drivers","t":"switch","a":"--no-ext-diff"},
      {"k":"-s","c":"magit-diff:--stat","d":"Show stats","t":"switch","a":"--stat"},
      {"k":"=g","c":"magit-diff:--show-signature","d":"Show signature","t":"switch","a":"--show-signature"}]},
    {"d":"Actions","cols":[
      {"items":[
        {"k":"d","c":"magit-diff-dwim","d":"Dwim"},
        {"k":"r","c":"magit-diff-range","d":"Diff range"},
        {"k":"p","c":"magit-diff-paths","d":"Diff paths"}]},
      {"items":[
        {"k":"u","c":"magit-diff-unstaged","d":"Diff unstaged"},
        {"k":"s","c":"magit-diff-staged","d":"Diff staged"},
        {"k":"w","c":"magit-diff-working-tree","d":"Diff worktree"}]},
      {"items":[
        {"k":"c","c":"magit-show-commit","d":"Show commit"},
        {"k":"t","c":"magit-stash-show","d":"Show stash"}]}]}]},
  "magit-diff-infix-arguments": {"groups":[
    {"d":"Limit arguments","items":[
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-i","c":"magit-diff:--ignore-submodules","d":"Ignore submodules","t":"option","a":"--ignore-submodules=","r":"magit-diff-select-ignore-submodules"},
      {"k":"-b","c":"magit-diff-infix-arguments:--ignore-space-change","d":"Ignore whitespace changes","t":"switch","a":"--ignore-space-change"},
      {"k":"-w","c":"magit-diff-infix-arguments:--ignore-all-space","d":"Ignore all whitespace","t":"switch","a":"--ignore-all-space"},
      {"k":"-D","c":"magit-diff-infix-arguments:--irreversible-delete","d":"Omit preimage for deletes","l":5,"t":"switch","a":"--irreversible-delete"}]},
    {"d":"Context arguments","items":[
      {"k":"-U","c":"magit-diff:-U","d":"Context lines","t":"option","a":"-U","r":"transient-read-number-N0"},
      {"k":"-W","c":"magit-diff-infix-arguments:--function-context","d":"Show surrounding functions","t":"switch","a":"--function-context"}]},
    {"d":"Tune arguments","items":[
      {"k":"-A","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","t":"option","a":"--diff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"-X","c":"magit-diff:--diff-merges","d":"Diff merges","t":"option","a":"--diff-merges=","r":"magit-diff-select-merges"},
      {"k":"-M","c":"magit-diff:-M","d":"Detect renames","t":"option","a":"-M","r":"transient-read-number-N+","e":true},
      {"k":"-C","c":"magit-diff:-C","d":"Detect copies","t":"option","a":"-C","r":"transient-read-number-N+","e":true},
      {"k":"-R","c":"magit-diff:-R","d":"Reverse sides","l":5,"t":"switch","a":"-R"},
      {"k":"-m","c":"magit-diff:--color-moved","d":"Color moved lines","l":5,"t":"option","a":"--color-moved=","r":"magit-diff-select-color-moved-mode"},
      {"k":"=w","c":"magit-diff:--color-moved-ws","d":"Whitespace treatment for --color-moved","l":5,"t":"option","a":"--color-moved-ws=","r":"magit-diff-select-color-moved-ws-mode"},
      {"k":"-x","c":"magit-diff:--no-ext-diff","d":"Disallow external diff drivers","t":"switch","a":"--no-ext-diff"},
      {"k":"-s","c":"magit-diff:--stat","d":"Show stats","t":"switch","a":"--stat"},
      {"k":"=g","c":"magit-diff:--show-signature","d":"Show signature","t":"switch","a":"--show-signature"}]}]},
  "magit-diff-refresh": {"value":["--no-ext-diff","--stat"],"groups":[
    {"d":"Limit arguments","items":[
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-i","c":"magit-diff:--ignore-submodules","d":"Ignore submodules","t":"option","a":"--ignore-submodules=","r":"magit-diff-select-ignore-submodules"},
      {"k":"-b","c":"magit-diff-infix-arguments:--ignore-space-change","d":"Ignore whitespace changes","t":"switch","a":"--ignore-space-change"},
      {"k":"-w","c":"magit-diff-infix-arguments:--ignore-all-space","d":"Ignore all whitespace","t":"switch","a":"--ignore-all-space"},
      {"k":"-D","c":"magit-diff-infix-arguments:--irreversible-delete","d":"Omit preimage for deletes","l":5,"t":"switch","a":"--irreversible-delete"}]},
    {"d":"Context arguments","items":[
      {"k":"-U","c":"magit-diff:-U","d":"Context lines","t":"option","a":"-U","r":"transient-read-number-N0"},
      {"k":"-W","c":"magit-diff-infix-arguments:--function-context","d":"Show surrounding functions","t":"switch","a":"--function-context"}]},
    {"d":"Tune arguments","items":[
      {"k":"-A","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","t":"option","a":"--diff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"-X","c":"magit-diff:--diff-merges","d":"Diff merges","t":"option","a":"--diff-merges=","r":"magit-diff-select-merges"},
      {"k":"-M","c":"magit-diff:-M","d":"Detect renames","t":"option","a":"-M","r":"transient-read-number-N+","e":true},
      {"k":"-C","c":"magit-diff:-C","d":"Detect copies","t":"option","a":"-C","r":"transient-read-number-N+","e":true},
      {"k":"-R","c":"magit-diff:-R","d":"Reverse sides","l":5,"t":"switch","a":"-R"},
      {"k":"-m","c":"magit-diff:--color-moved","d":"Color moved lines","l":5,"t":"option","a":"--color-moved=","r":"magit-diff-select-color-moved-mode"},
      {"k":"=w","c":"magit-diff:--color-moved-ws","d":"Whitespace treatment for --color-moved","l":5,"t":"option","a":"--color-moved-ws=","r":"magit-diff-select-color-moved-ws-mode"},
      {"k":"-x","c":"magit-diff:--no-ext-diff","d":"Disallow external diff drivers","t":"switch","a":"--no-ext-diff"},
      {"k":"-s","c":"magit-diff:--stat","d":"Show stats","t":"switch","a":"--stat"},
      {"k":"=g","c":"magit-diff:--show-signature","d":"Show signature","t":"switch","a":"--show-signature"}]},
    {"cols":[
      {"d":"Refresh","items":[
        {"k":"g","c":"magit-diff-refresh","d":"buffer"},
        {"k":"s","c":"transient-set-and-exit","d":"buffer and set defaults"},
        {"k":"w","c":"transient-save-and-exit","d":"buffer and save defaults"}]},
      {"d":"Toggle","items":[
        {"k":"t","c":"magit-diff-toggle-refine-hunk","d":"hunk refinement"},
        {"k":"F","c":"magit-diff-toggle-file-filter","d":"file filter"},
        {"k":"b","c":"magit-toggle-buffer-lock","d":"buffer lock","if":"mode:magit-diff-mode magit-revision-mode magit-stash-mode"}]},
      {"d":"Do","if":"mode:magit-diff-mode","items":[
        {"k":"r","c":"magit-diff-switch-range-type","d":"switch range type"},
        {"k":"f","c":"magit-diff-flip-revs","d":"flip revisions"}]}]}]},
  "magit-dispatch": {"groups":[
    {"d":"Transient and dwim commands","cols":[
      {"items":[
        {"k":"A","c":"magit-cherry-pick","d":"Apply"},
        {"k":"b","c":"magit-branch","d":"Branch"},
        {"k":"B","c":"magit-bisect","d":"Bisect"},
        {"k":"c","c":"magit-commit","d":"Commit"},
        {"k":"C","c":"magit-clone","d":"Clone"},
        {"k":"d","c":"magit-diff","d":"Diff"},
        {"k":"D","c":"magit-diff-refresh","d":"Diff (change)"},
        {"k":"e","c":"magit-ediff-dwim","d":"Ediff (dwim)"},
        {"k":"E","c":"magit-ediff","d":"Ediff"},
        {"k":"f","c":"magit-fetch","d":"Fetch"},
        {"k":"F","c":"magit-pull","d":"Pull"},
        {"k":"h","c":"magit-info","d":"Help"},
        {"k":"H","c":"magit-describe-section","d":"Section info","if":"mode:magit-mode"}]},
      {"items":[
        {"k":"i","c":"magit-gitignore","d":"Ignore"},
        {"k":"I","c":"magit-init","d":"Init"},
        {"k":"j","c":"magit-status-jump","d":"Jump to section","if":"mode:magit-status-mode"},
        {"k":"j","c":"magit-status-quick","d":"Display status","if":"!mode:magit-status-mode"},
        {"k":"J","c":"magit-display-repository-buffer","d":"Display buffer"},
        {"k":"l","c":"magit-log","d":"Log"},
        {"k":"L","c":"magit-log-refresh","d":"Log (change)"},
        {"k":"m","c":"magit-merge","d":"Merge"},
        {"k":"M","c":"magit-remote","d":"Remote"},
        {"k":"o","c":"magit-submodule","d":"Submodule"},
        {"k":"O","c":"magit-subtree","d":"Subtree"},
        {"k":"P","c":"magit-push","d":"Push"},
        {"k":"Q","c":"magit-git-command","d":"Command"}]},
      {"items":[
        {"k":"r","c":"magit-rebase","d":"Rebase"},
        {"k":"t","c":"magit-tag","d":"Tag"},
        {"k":"T","c":"magit-notes","d":"Note"},
        {"k":"V","c":"magit-revert","d":"Revert"},
        {"k":"w","c":"magit-am","d":"Apply patches"},
        {"k":"W","c":"magit-patch","d":"Format patches"},
        {"k":"X","c":"magit-reset","d":"Reset"},
        {"k":"y","c":"magit-show-refs","d":"Show Refs"},
        {"k":"Y","c":"magit-cherry","d":"Cherries"},
        {"k":"z","c":"magit-stash","d":"Stash"},
        {"k":"Z","c":"magit-worktree","d":"Worktree"},
        {"k":"!","c":"magit-run","d":"Run"}]}]},
    {"d":"Applying changes","if":"mode:magit-mode","cols":[
      {"items":[
        {"k":"a","c":"magit-apply","d":"Apply"},
        {"k":"v","c":"magit-reverse","d":"Reverse"},
        {"k":"k","c":"magit-discard","d":"Discard"}]},
      {"items":[
        {"k":"s","c":"magit-stage","d":"Stage"},
        {"k":"u","c":"magit-unstage","d":"Unstage"}]},
      {"items":[
        {"k":"S","c":"magit-stage-modified","d":"Stage all"},
        {"k":"U","c":"magit-unstage-all","d":"Unstage all"}]}]},
    {"d":"Essential commands","if":"mode:magit-mode","cols":[
      {"items":[
        {"k":"g","c":"magit-refresh","d":"       Refresh current buffer"},
        {"k":"q","c":"magit-mode-bury-buffer","d":"       Bury current buffer"},
        {"k":"<tab>","c":"magit-section-toggle","d":"   Toggle section at point"},
        {"k":"<return>","c":"magit-visit-thing","d":"Visit thing at point"}]},
      {"items":[
        {"k":"C-x m","c":"describe-mode","d":"Show all key bindings"},
        {"k":"C-x i","c":"magit-info","d":"Show Info manual"}]}]}]},
  "magit-ediff": {"groups":[
    {"d":"Ediff","cols":[
      {"items":[
        {"k":"E","c":"magit-ediff-dwim","d":"Dwim"},
        {"k":"s","c":"magit-ediff-stage","d":"Stage"}]},
      {"items":[
        {"k":"m","c":"magit-ediff-resolve-rest","d":"Resolve rest"},
        {"k":"M","c":"magit-ediff-resolve-all","d":"Resolve all conflicts"},
        {"k":"t","c":"magit-git-mergetool","d":"Resolve using mergetool"}]},
      {"items":[
        {"k":"u","c":"magit-ediff-show-unstaged","d":"Show unstaged"},
        {"k":"i","c":"magit-ediff-show-staged","d":"Show staged"},
        {"k":"w","c":"magit-ediff-show-working-tree","d":"Show worktree"}]},
      {"items":[
        {"k":"c","c":"magit-ediff-show-commit","d":"Show commit"},
        {"k":"r","c":"magit-ediff-compare","d":"Show range"},
        {"k":"z","c":"magit-ediff-show-stash","d":"Show stash"}]}]}]},
  "magit-fetch": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-p","c":"magit-fetch:--prune","d":"Prune deleted branches","t":"switch","a":"--prune"},
      {"k":"-t","c":"magit-fetch:--tags","d":"Fetch all tags","t":"switch","a":"--tags"},
      {"k":"-u","c":"magit-fetch:--unshallow","d":"Fetch full history","l":7,"t":"switch","a":"--unshallow"},
      {"k":"-F","c":"magit-fetch:--force","d":"Force","t":"switch","a":"--force"}]},
    {"d":"Fetch from","items":[
      {"k":"p","c":"magit-fetch-from-pushremote","d":"origin"},
      {"k":"u","c":"magit-fetch-from-upstream","d":"origin"},
      {"k":"e","c":"magit-fetch-other","d":"elsewhere"},
      {"k":"a","c":"magit-fetch-all","d":"all remotes"}]},
    {"d":"Fetch","items":[
      {"k":"o","c":"magit-fetch-branch","d":"another branch"},
      {"k":"r","c":"magit-fetch-refspec","d":"explicit refspec"},
      {"k":"m","c":"magit-fetch-modules","d":"submodules"}]},
    {"d":"Configure","items":[
      {"k":"C","c":"magit-branch-configure","d":"variables..."}]}]},
  "magit-fetch-modules": {"value":["--verbose","--jobs=4"],"groups":[
    {"d":"Arguments","items":[
      {"k":"-v","c":"magit-fetch-modules:--verbose","d":"verbose","t":"switch","a":"--verbose"},
      {"k":"-j","c":"magit-fetch-modules:--jobs=","d":"number of jobs","t":"option","a":"--jobs=","r":"transient-read-number-N+"}]},
    {"d":"Action","items":[
      {"k":"m","c":"magit-fetch-modules","d":"fetch modules"}]}]},
  "magit-file-dispatch": {"groups":[
    {"if":"magit-file-relative-name","cols":[
      {"d":"File actions","items":[
        {"k":"s","c":"magit-file-stage","d":"Stage","p":"  s","if":"!mode:dired-mode"},
        {"k":"s","c":"magit-dired-stage","d":"Stage","p":"  s","if":"mode:dired-mode"},
        {"k":"u","c":"magit-file-unstage","d":"Unstage","p":"  u","if":"!mode:dired-mode"},
        {"k":"u","c":"magit-dired-unstage","d":"Unstage","p":"  u","if":"mode:dired-mode"},
        {"k":", x","c":"magit-file-untrack","d":"Untrack"},
        {"k":", r","c":"magit-file-rename","d":"Rename"},
        {"k":", k","c":"magit-file-delete","d":"Delete"},
        {"k":", c","c":"magit-file-checkout","d":"Checkout"}]},
      {"d":"Inspect","items":[
        {"k":"D","c":"magit-diff","d":"Diff..."},
        {"k":"d","c":"magit-diff-buffer-file","d":"Diff"}]},
      {"d":"","items":[
        {"k":"L","c":"magit-log","d":"Log..."},
        {"k":"l","c":"magit-log-buffer-file","d":"Log","if":"!mode:dired-mode"},
        {"k":"l","c":"magit-dired-log","d":"Log","if":"mode:dired-mode"},
        {"k":"t","c":"magit-log-trace-definition","d":"Trace"},
        {"k":"M","c":"magit-log-merged","d":"Merged","l":7}]},
      {"d":"","items":[
        {"k":"B","c":"magit-blame","d":"Blame..."},
        {"k":"b","c":"magit-blame-addition","d":"Blame"},
        {"k":"r","c":"magit-blame-removal","d":"...removal"},
        {"k":"f","c":"magit-blame-reverse","d":"...reverse"},
        {"k":"m","c":"magit-blame-echo","d":"Blame echo"},
        {"k":"q","c":"magit-blame-quit","d":"Quit blame"}]},
      {"d":"Navigate","items":[
        {"k":"p","c":"magit-blob-previous","d":"Prev blob"},
        {"k":"n","c":"magit-blob-next","d":"Next blob"},
        {"k":"v","c":"magit-find-file","d":"Goto blob"},
        {"k":"V","c":"magit-blob-visit-file","d":"Goto file"},
        {"k":"g","c":"magit-status-here","d":"Goto status"},
        {"k":"G","c":"magit-display-repository-buffer","d":"Goto magit"}]},
      {"d":"More actions","items":[
        {"k":"c","c":"magit-commit","d":"Commit"},
        {"k":"e","c":"magit-edit-line-commit","d":"Edit line"}]}]},
    {"if":"!magit-file-relative-name","cols":[
      {"d":"File actions","items":[
        {"k":"s","c":"magit-stage-files","d":"Stage"},
        {"k":"u","c":"magit-unstage-files","d":"Unstage"},
        {"k":"x","c":"magit-file-untrack","d":"Untrack"},
        {"k":"r","c":"magit-file-rename","d":"Rename"},
        {"k":"k","c":"magit-file-delete","d":"Delete"},
        {"k":"c","c":"magit-file-checkout","d":"Checkout"}]},
      {"d":"Navigate","items":[
        {"k":"g","c":"magit-status-here","d":"Goto status","if":"!mode:magit-status-mode"},
        {"k":"G","c":"magit-display-repository-buffer","d":"Goto magit"}]}]}]},
  "magit-git-mergetool": {"groups":[
    {"d":"Settings","items":[
      {"k":"-t","c":"magit-git-mergetool:--tool","d":"Override mergetool","t":"option","a":"--tool=","r":"magit--read-mergetool"},
      {"k":"=t","c":"magit-merge.guitool","d":"merge.guitool","t":"var","v":"merge.guitool","r":"magit--read-mergetool"},
      {"k":"=T","c":"magit-merge.tool","d":"merge.tool","t":"var","v":"merge.tool","r":"magit--read-mergetool"},
      {"k":"-r","c":"magit-mergetool.hideResolved","d":"mergetool.hideResolved","t":"var","v":"mergetool.hideResolved","ch":["true","false"]},
      {"k":"-b","c":"magit-mergetool.keepBackup","d":"mergetool.keepBackup","t":"var","v":"mergetool.keepBackup","ch":["true","false"]},
      {"k":"-k","c":"magit-mergetool.keepTemporaries","d":"mergetool.keepTemporaries","t":"var","v":"mergetool.keepTemporaries","ch":["true","false"]},
      {"k":"-w","c":"magit-mergetool.writeToTemp","d":"mergetool.writeToTemp","t":"var","v":"mergetool.writeToTemp","ch":["true","false"]}]},
    {"d":"Actions","items":[
      {"k":"m","c":"magit-git-mergetool","d":"Invoke mergetool","p":" m"}]}]},
  "magit-gitignore": {"groups":[
    {"d":"Gitignore","items":[
      {"k":"t","c":"magit-gitignore-in-topdir","d":"shared at toplevel (.gitignore)"},
      {"k":"s","c":"magit-gitignore-in-subdir","d":"shared in subdirectory (path/to/.gitignore)"},
      {"k":"p","c":"magit-gitignore-in-gitdir","d":"privately (.git/info/exclude)"},
      {"k":"g","c":"magit-gitignore-on-system","d":"privately for all repositories (nil)","if":"core.excludesfile"}]},
    {"d":"Skip worktree","items":[
      {"k":"w","c":"magit-skip-worktree","d":"do skip worktree","l":7},
      {"k":"W","c":"magit-no-skip-worktree","d":"do not skip worktree","l":7}]},
    {"d":"Assume unchanged","items":[
      {"k":"u","c":"magit-assume-unchanged","d":"do assume unchanged","l":7},
      {"k":"U","c":"magit-no-assume-unchanged","d":"do not assume unchanged","l":7}]}]},
  "magit-log": {"value":["-n256","--graph","--decorate"],"groups":[
    {"d":"Commit limiting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-n","c":"magit-log:-n","d":"Limit number of commits","t":"option","a":"-n","r":"transient-read-number-N+"},
      {"k":"-A","c":"magit:--author","d":"Limit to author","t":"option","a":"--author=","r":"magit-transient-read-person"},
      {"k":"=s","c":"magit-log:--since","d":"Limit to commits since","l":7,"t":"option","a":"--since=","r":"transient-read-date"},
      {"k":"=u","c":"magit-log:--until","d":"Limit to commits until","l":7,"t":"option","a":"--until=","r":"transient-read-date"},
      {"k":"-F","c":"magit-log:--grep","d":"Search messages","t":"option","a":"--grep="},
      {"k":"-i","c":"magit-log-infix-arguments:--regexp-ignore-case","d":"Search case-insensitive","l":7,"t":"switch","a":"--regexp-ignore-case"},
      {"k":"-I","c":"magit-log-infix-arguments:--invert-grep","d":"Invert search pattern","l":7,"t":"switch","a":"--invert-grep"},
      {"k":"-G","c":"magit-log:-G","d":"Search changes","t":"option","a":"-G"},
      {"k":"-S","c":"magit-log:-S","d":"Search occurrences","t":"option","a":"-S"},
      {"k":"-L","c":"magit-log:-L","d":"Trace line evolution","t":"option","a":"-L","r":"magit-read-file-trace"},
      {"k":"=m","c":"magit-log-infix-arguments:--no-merges","d":"Omit merges","l":7,"t":"switch","a":"--no-merges"},
      {"k":"=p","c":"magit-log-infix-arguments:--first-parent","d":"First parent","l":7,"t":"switch","a":"--first-parent"}]},
    {"d":"History simplification","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-D","c":"magit-log-infix-arguments:--simplify-by-decoration","d":"Simplify by decoration","t":"switch","a":"--simplify-by-decoration"},
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-f","c":"magit-log-infix-arguments:--follow","d":"Follow renames when showing single-file log","t":"switch","a":"--follow"},
      {"k":"/s","c":"magit-log-infix-arguments:--sparse","d":"Only commits changing given paths","l":6,"t":"switch","a":"--sparse"},
      {"k":"/d","c":"magit-log-infix-arguments:--dense","d":"Only selected commits plus meaningful history","l":7,"t":"switch","a":"--dense"},
      {"k":"/a","c":"magit-log-infix-arguments:--ancestry-path","d":"Only commits existing directly on ancestry path","l":7,"t":"switch","a":"--ancestry-path"},
      {"k":"/f","c":"magit-log-infix-arguments:--full-history","d":"Do not prune history","l":6,"t":"switch","a":"--full-history"},
      {"k":"/m","c":"magit-log-infix-arguments:--simplify-merges","d":"Prune some history","l":7,"t":"switch","a":"--simplify-merges"}]},
    {"d":"Commit ordering","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-o","c":"magit-log:--*-order","d":"Order commits by","t":"choice","a":"--%s-order","ch":["topo","author-date","date"]},
      {"k":"-r","c":"magit-log-infix-arguments:--reverse","d":"Reverse order","t":"switch","a":"--reverse"}]},
    {"d":"Formatting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-g","c":"magit-log-infix-arguments:--graph","d":"Show graph","t":"switch","a":"--graph"},
      {"k":"-c","c":"magit-log-infix-arguments:--color","d":"Show graph in color","t":"switch","a":"--color"},
      {"k":"-d","c":"magit-log-infix-arguments:--decorate","d":"Show refnames","t":"switch","a":"--decorate"},
      {"k":"=S","c":"magit-log-infix-arguments:--show-signature","d":"Show signatures","t":"switch","a":"--show-signature"},
      {"k":"-h","c":"magit-log-infix-arguments:++header","d":"Show header","t":"switch","a":"++header"},
      {"k":"-p","c":"magit-log-infix-arguments:--patch","d":"Show diffs","t":"switch","a":"--patch"},
      {"k":"-s","c":"magit-log-infix-arguments:--stat","d":"Show diffstats","t":"switch","a":"--stat"}]},
    {"cols":[
      {"d":"Log","items":[
        {"k":"l","c":"magit-log-current","d":"current"},
        {"k":"o","c":"magit-log-other","d":"other"},
        {"k":"h","c":"magit-log-head","d":"HEAD","l":0},
        {"k":"u","c":"magit-log-related","d":"related"}]},
      {"d":"","items":[
        {"k":"L","c":"magit-log-branches","d":"local branches"},
        {"k":"b","c":"magit-log-all-branches","d":"all branches"},
        {"k":"a","c":"magit-log-all","d":"all references"},
        {"k":"B","c":"magit-log-matching-branches","d":"matching branches","l":7},
        {"k":"T","c":"magit-log-matching-tags","d":"matching tags","l":7},
        {"k":"m","c":"magit-log-merged","d":"merged","l":7}]},
      {"d":"Reflog","items":[
        {"k":"r","c":"magit-reflog-current","d":"current"},
        {"k":"O","c":"magit-reflog-other","d":"other"},
        {"k":"H","c":"magit-reflog-head","d":"HEAD"}]},
      {"d":"Wiplog","if":"magit-wip-mode","items":[
        {"k":"i","c":"magit-wip-log-index","d":"index"},
        {"k":"w","c":"magit-wip-log-worktree","d":"worktree"}]},
      {"d":"Other","items":[
        {"k":"s","c":"magit-shortlog","d":"shortlog"}]}]}]},
  "magit-log-infix-arguments": {"groups":[
    {"d":"Commit limiting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-n","c":"magit-log:-n","d":"Limit number of commits","t":"option","a":"-n","r":"transient-read-number-N+"},
      {"k":"-A","c":"magit:--author","d":"Limit to author","t":"option","a":"--author=","r":"magit-transient-read-person"},
      {"k":"=s","c":"magit-log:--since","d":"Limit to commits since","l":7,"t":"option","a":"--since=","r":"transient-read-date"},
      {"k":"=u","c":"magit-log:--until","d":"Limit to commits until","l":7,"t":"option","a":"--until=","r":"transient-read-date"},
      {"k":"-F","c":"magit-log:--grep","d":"Search messages","t":"option","a":"--grep="},
      {"k":"-i","c":"magit-log-infix-arguments:--regexp-ignore-case","d":"Search case-insensitive","l":7,"t":"switch","a":"--regexp-ignore-case"},
      {"k":"-I","c":"magit-log-infix-arguments:--invert-grep","d":"Invert search pattern","l":7,"t":"switch","a":"--invert-grep"},
      {"k":"-G","c":"magit-log:-G","d":"Search changes","t":"option","a":"-G"},
      {"k":"-S","c":"magit-log:-S","d":"Search occurrences","t":"option","a":"-S"},
      {"k":"-L","c":"magit-log:-L","d":"Trace line evolution","t":"option","a":"-L","r":"magit-read-file-trace"},
      {"k":"=m","c":"magit-log-infix-arguments:--no-merges","d":"Omit merges","l":7,"t":"switch","a":"--no-merges"},
      {"k":"=p","c":"magit-log-infix-arguments:--first-parent","d":"First parent","l":7,"t":"switch","a":"--first-parent"}]},
    {"d":"History simplification","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-D","c":"magit-log-infix-arguments:--simplify-by-decoration","d":"Simplify by decoration","t":"switch","a":"--simplify-by-decoration"},
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-f","c":"magit-log-infix-arguments:--follow","d":"Follow renames when showing single-file log","t":"switch","a":"--follow"},
      {"k":"/s","c":"magit-log-infix-arguments:--sparse","d":"Only commits changing given paths","l":6,"t":"switch","a":"--sparse"},
      {"k":"/d","c":"magit-log-infix-arguments:--dense","d":"Only selected commits plus meaningful history","l":7,"t":"switch","a":"--dense"},
      {"k":"/a","c":"magit-log-infix-arguments:--ancestry-path","d":"Only commits existing directly on ancestry path","l":7,"t":"switch","a":"--ancestry-path"},
      {"k":"/f","c":"magit-log-infix-arguments:--full-history","d":"Do not prune history","l":6,"t":"switch","a":"--full-history"},
      {"k":"/m","c":"magit-log-infix-arguments:--simplify-merges","d":"Prune some history","l":7,"t":"switch","a":"--simplify-merges"}]},
    {"d":"Commit ordering","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-o","c":"magit-log:--*-order","d":"Order commits by","t":"choice","a":"--%s-order","ch":["topo","author-date","date"]},
      {"k":"-r","c":"magit-log-infix-arguments:--reverse","d":"Reverse order","t":"switch","a":"--reverse"}]},
    {"d":"Formatting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-g","c":"magit-log-infix-arguments:--graph","d":"Show graph","t":"switch","a":"--graph"},
      {"k":"-c","c":"magit-log-infix-arguments:--color","d":"Show graph in color","t":"switch","a":"--color"},
      {"k":"-d","c":"magit-log-infix-arguments:--decorate","d":"Show refnames","t":"switch","a":"--decorate"},
      {"k":"=S","c":"magit-log-infix-arguments:--show-signature","d":"Show signatures","t":"switch","a":"--show-signature"},
      {"k":"-h","c":"magit-log-infix-arguments:++header","d":"Show header","t":"switch","a":"++header"},
      {"k":"-p","c":"magit-log-infix-arguments:--patch","d":"Show diffs","t":"switch","a":"--patch"},
      {"k":"-s","c":"magit-log-infix-arguments:--stat","d":"Show diffstats","t":"switch","a":"--stat"}]}]},
  "magit-log-refresh": {"value":["-n256","--graph","--decorate"],"groups":[
    {"d":"Commit limiting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-n","c":"magit-log:-n","d":"Limit number of commits","t":"option","a":"-n","r":"transient-read-number-N+"},
      {"k":"-A","c":"magit:--author","d":"Limit to author","t":"option","a":"--author=","r":"magit-transient-read-person"},
      {"k":"=s","c":"magit-log:--since","d":"Limit to commits since","l":7,"t":"option","a":"--since=","r":"transient-read-date"},
      {"k":"=u","c":"magit-log:--until","d":"Limit to commits until","l":7,"t":"option","a":"--until=","r":"transient-read-date"},
      {"k":"-F","c":"magit-log:--grep","d":"Search messages","t":"option","a":"--grep="},
      {"k":"-i","c":"magit-log-infix-arguments:--regexp-ignore-case","d":"Search case-insensitive","l":7,"t":"switch","a":"--regexp-ignore-case"},
      {"k":"-I","c":"magit-log-infix-arguments:--invert-grep","d":"Invert search pattern","l":7,"t":"switch","a":"--invert-grep"},
      {"k":"-G","c":"magit-log:-G","d":"Search changes","t":"option","a":"-G"},
      {"k":"-S","c":"magit-log:-S","d":"Search occurrences","t":"option","a":"-S"},
      {"k":"-L","c":"magit-log:-L","d":"Trace line evolution","t":"option","a":"-L","r":"magit-read-file-trace"},
      {"k":"=m","c":"magit-log-infix-arguments:--no-merges","d":"Omit merges","l":7,"t":"switch","a":"--no-merges"},
      {"k":"=p","c":"magit-log-infix-arguments:--first-parent","d":"First parent","l":7,"t":"switch","a":"--first-parent"}]},
    {"d":"History simplification","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-D","c":"magit-log-infix-arguments:--simplify-by-decoration","d":"Simplify by decoration","t":"switch","a":"--simplify-by-decoration"},
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-f","c":"magit-log-infix-arguments:--follow","d":"Follow renames when showing single-file log","t":"switch","a":"--follow"},
      {"k":"/s","c":"magit-log-infix-arguments:--sparse","d":"Only commits changing given paths","l":6,"t":"switch","a":"--sparse"},
      {"k":"/d","c":"magit-log-infix-arguments:--dense","d":"Only selected commits plus meaningful history","l":7,"t":"switch","a":"--dense"},
      {"k":"/a","c":"magit-log-infix-arguments:--ancestry-path","d":"Only commits existing directly on ancestry path","l":7,"t":"switch","a":"--ancestry-path"},
      {"k":"/f","c":"magit-log-infix-arguments:--full-history","d":"Do not prune history","l":6,"t":"switch","a":"--full-history"},
      {"k":"/m","c":"magit-log-infix-arguments:--simplify-merges","d":"Prune some history","l":7,"t":"switch","a":"--simplify-merges"}]},
    {"d":"Commit ordering","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-o","c":"magit-log:--*-order","d":"Order commits by","t":"choice","a":"--%s-order","ch":["topo","author-date","date"]},
      {"k":"-r","c":"magit-log-infix-arguments:--reverse","d":"Reverse order","t":"switch","a":"--reverse"}]},
    {"d":"Formatting","if":"magit-log-infix-arguments--show-p","items":[
      {"k":"-g","c":"magit-log-infix-arguments:--graph","d":"Show graph","t":"switch","a":"--graph"},
      {"k":"-c","c":"magit-log-infix-arguments:--color","d":"Show graph in color","t":"switch","a":"--color"},
      {"k":"-d","c":"magit-log-infix-arguments:--decorate","d":"Show refnames","t":"switch","a":"--decorate"},
      {"k":"=S","c":"magit-log-infix-arguments:--show-signature","d":"Show signatures","t":"switch","a":"--show-signature"},
      {"k":"-h","c":"magit-log-infix-arguments:++header","d":"Show header","t":"switch","a":"++header"},
      {"k":"-p","c":"magit-log-infix-arguments:--patch","d":"Show diffs","t":"switch","a":"--patch"},
      {"k":"-s","c":"magit-log-infix-arguments:--stat","d":"Show diffstats","t":"switch","a":"--stat"}]},
    {"d":"Arguments","if":"!mode:magit-log-mode","items":[
      {"k":"-n","c":"magit-log:-n","d":"Limit number of commits","t":"option","a":"-n","r":"transient-read-number-N+"},
      {"k":"-o","c":"magit-log:--*-order","d":"Order commits by","t":"choice","a":"--%s-order","ch":["topo","author-date","date"]},
      {"k":"-g","c":"magit-log-refresh:--graph","d":"Show graph","t":"switch","a":"--graph"},
      {"k":"-c","c":"magit-log-refresh:--color","d":"Show graph in color","t":"switch","a":"--color"},
      {"k":"-d","c":"magit-log-refresh:--decorate","d":"Show refnames","t":"switch","a":"--decorate"}]},
    {"cols":[
      {"d":"Refresh","items":[
        {"k":"g","c":"magit-log-refresh","d":"buffer"},
        {"k":"s","c":"transient-set-and-exit","d":"buffer and set defaults"},
        {"k":"w","c":"transient-save-and-exit","d":"buffer and save defaults"}]},
      {"d":"Margin","items":[
        {"k":"L","c":"magit-toggle-margin","d":"Toggle visibility","stay":true},
        {"k":"l","c":"magit-cycle-margin-style","d":"Cycle style","stay":true},
        {"k":"d","c":"magit-toggle-margin-details","d":"Toggle details","stay":true},
        {"k":"x","c":"magit-toggle-log-margin-style","d":"Toggle shortstat","stay":true}]},
      {"d":"Toggle","if":"mode:magit-log-mode","items":[
        {"k":"b","c":"magit-toggle-buffer-lock","d":"buffer lock"}]}]}]},
  "magit-margin-settings": {"groups":[
    {"d":"Margin","items":[
      {"k":"L","c":"magit-toggle-margin","d":"Toggle visibility","stay":true},
      {"k":"l","c":"magit-cycle-margin-style","d":"Cycle style","stay":true},
      {"k":"d","c":"magit-toggle-margin-details","d":"Toggle details","stay":true},
      {"k":"v","c":"magit-refs-set-show-commit-count","d":"Change verbosity"}]}]},
  "magit-merge": {"inc":[["--ff-only","--no-ff"]],"groups":[
    {"d":"Arguments","if":"!magit-merge-in-progress-p","items":[
      {"k":"-f","c":"magit-merge:--ff-only","d":"Fast-forward only","t":"switch","a":"--ff-only"},
      {"k":"-n","c":"magit-merge:--no-ff","d":"No fast-forward","t":"switch","a":"--no-ff"},
      {"k":"-s","c":"magit-merge:--strategy","d":"Strategy","t":"option","a":"--strategy=","ch":["resolve","recursive","octopus","ours","subtree"]},
      {"k":"-X","c":"magit-merge:--strategy-option","d":"Strategy Option","l":5,"t":"option","a":"--strategy-option=","ch":["ours","theirs","patience"]},
      {"k":"-b","c":"magit-merge:-Xignore-space-change","d":"Ignore changes in amount of whitespace","l":5,"t":"switch","a":"-Xignore-space-change"},
      {"k":"-w","c":"magit-merge:-Xignore-all-space","d":"Ignore whitespace when comparing lines","l":5,"t":"switch","a":"-Xignore-all-space"},
      {"k":"-A","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","l":5,"t":"option","a":"-Xdiff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"}]},
    {"d":"Actions","if":"!magit-merge-in-progress-p","cols":[
      {"items":[
        {"k":"m","c":"magit-merge-plain","d":"Merge"},
        {"k":"e","c":"magit-merge-editmsg","d":"Merge and edit message"},
        {"k":"n","c":"magit-merge-nocommit","d":"Merge but don't commit"},
        {"k":"a","c":"magit-merge-absorb","d":"Absorb"}]},
      {"items":[
        {"k":"p","c":"magit-merge-preview","d":"Preview merge"},
        null,
        {"k":"s","c":"magit-merge-squash","d":"Squash merge"},
        {"k":"d","c":"magit-merge-dissolve","d":"Dissolve"}]}]},
    {"d":"Actions","if":"magit-merge-in-progress-p","items":[
      {"k":"m","c":"magit-commit-create","d":"Commit merge"},
      {"k":"a","c":"magit-merge-abort","d":"Abort merge"}]}]},
  "magit-notes": {"groups":[
    {"d":"Configure local settings","items":[
      {"k":"c","c":"magit-core.notesRef","d":"core.notesRef","t":"var","v":"core.notesRef","r":"magit-notes-read-ref"},
      {"k":"d","c":"magit-notes.displayRef","d":"notes.displayRef","t":"var","v":"notes.displayRef","r":"magit-notes-read-refs"}]},
    {"d":"Configure global settings","items":[
      {"k":"C","c":"magit-global-core.notesRef","d":"core.notesRef","t":"var","v":"global:core.notesRef","r":"magit-notes-read-ref"},
      {"k":"D","c":"magit-global-notes.displayRef","d":"notes.displayRef","t":"var","v":"global:notes.displayRef","r":"magit-notes-read-refs"}]},
    {"d":"Arguments for prune","if":"!magit-notes-merging-p","items":[
      {"k":"-n","c":"magit-notes:--dry-run","d":"Dry run","t":"switch","a":"--dry-run"}]},
    {"d":"Arguments for edit and remove","if":"!magit-notes-merging-p","items":[
      {"k":"-r","c":"magit-notes:--ref","d":"Manipulate ref","t":"option","a":"--ref=","r":"magit-notes-read-ref"}]},
    {"d":"Arguments for merge","if":"!magit-notes-merging-p","items":[
      {"k":"-s","c":"magit-notes:--strategy","d":"Merge strategy","t":"option","a":"--strategy=","ch":["manual","ours","theirs","union","cat_sort_uniq"]}]},
    {"d":"Actions","if":"!magit-notes-merging-p","items":[
      {"k":"T","c":"magit-notes-edit","d":"Edit"},
      {"k":"r","c":"magit-notes-remove","d":"Remove"},
      {"k":"m","c":"magit-notes-merge","d":"Merge"},
      {"k":"p","c":"magit-notes-prune","d":"Prune"}]},
    {"d":"Actions","if":"magit-notes-merging-p","items":[
      {"k":"c","c":"magit-notes-merge-commit","d":"Commit merge"},
      {"k":"a","c":"magit-notes-merge-abort","d":"Abort merge"}]}]},
  "magit-patch": {"groups":[
    {"d":"Actions","cols":[
      {"items":[
        {"k":"c","c":"magit-patch-create","d":"Create patches"},
        {"k":"w","c":"magit-am","d":"Apply patches"}]},
      {"items":[
        {"k":"a","c":"magit-patch-apply","d":"Apply plain patch"},
        {"k":"s","c":"magit-patch-save","d":"Save diff as patch"}]},
      {"items":[
        {"k":"r","c":"magit-request-pull","d":"Request pull"}]}]}]},
  "magit-patch-apply": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-i","c":"magit-patch-apply:--index","d":"Also apply to index","t":"switch","a":"--index"},
      {"k":"-c","c":"magit-patch-apply:--cached","d":"Only apply to index","t":"switch","a":"--cached"},
      {"k":"-3","c":"magit-patch-apply:--3way","d":"Fall back on 3way merge","t":"switch","a":"--3way"}]},
    {"d":"Actions","items":[
      {"k":"a","c":"magit-patch-apply","d":"Apply patch"}]}]},
  "magit-patch-create": {"value":[],"inc":[["--subject-prefix=","--rfc"]],"groups":[
    {"d":"Mail arguments","items":[
      {"k":"C-m C-r","c":"magit-format-patch:--in-reply-to","d":"In reply to","l":6,"t":"option","a":"--in-reply-to="},
      {"k":"C-m s","c":"magit-format-patch:--thread","d":"Thread style","l":6,"p":"C-m s  ","t":"option","a":"--thread=","r":"magit-format-patch-select-thread-style"},
      {"k":"C-m C-f","c":"magit-format-patch:--from","d":"From","l":6,"t":"option","a":"--from=","r":"magit-transient-read-person"},
      {"k":"C-m C-t","c":"magit-format-patch:--to","d":"To","l":6,"t":"option","a":"--to=","r":"magit-transient-read-person"},
      {"k":"C-m C-c","c":"magit-format-patch:--cc","d":"CC","l":6,"t":"option","a":"--cc=","r":"magit-transient-read-person"}]},
    {"d":"Patch arguments","items":[
      {"k":"C-m b","c":"magit-format-patch:--base","d":"Insert base commit","p":"C-m b  ","t":"option","a":"--base=","r":"magit-format-patch-select-base"},
      {"k":"C-m v","c":"magit-format-patch:--reroll-count","d":"Reroll count","p":"C-m v  ","t":"option","a":"--reroll-count=","r":"transient-read-number-N+"},
      {"k":"C-m d i","c":"magit-format-patch:--interdiff","d":"Insert interdiff","l":5,"t":"option","a":"--interdiff=","r":"magit-transient-read-revision"},
      {"k":"C-m d r","c":"magit-format-patch:--range-diff","d":"Insert range-diff","t":"option","a":"--range-diff=","r":"magit-format-patch-select-range-diff"},
      {"k":"C-m p","c":"magit-format-patch:--subject-prefix","d":"Subject Prefix","p":"C-m p  ","t":"option","a":"--subject-prefix="},
      {"k":"C-m r","c":"magit-patch-create:--rfc","d":"RFC subject prefix","p":"C-m r  ","t":"switch","a":"--rfc"},
      {"k":"C-m l","c":"magit-patch-create:--cover-letter","d":"Add cover letter","p":"C-m l  ","t":"switch","a":"--cover-letter"},
      {"k":"C-m D","c":"magit-format-patch:--cover-from-description","d":"Use branch description","l":5,"p":"C-m D  ","t":"option","a":"--cover-from-description=","r":"magit-format-patch-select-description-mode"},
      {"k":"C-m n","c":"magit-format-patch:--notes","d":"Insert commentary from notes","l":5,"p":"C-m n  ","t":"option","a":"--notes=","r":"magit-notes-read-ref"},
      {"k":"C-m o","c":"magit-format-patch:--output-directory","d":"Output directory","p":"C-m o  ","t":"option","a":"--output-directory=","r":"transient-read-existing-directory"}]},
    {"d":"Diff arguments","items":[
      {"k":"-U","c":"magit-diff:-U","d":"Context lines","t":"option","a":"-U","r":"transient-read-number-N0"},
      {"k":"-M","c":"magit-diff:-M","d":"Detect renames","t":"option","a":"-M","r":"transient-read-number-N+","e":true},
      {"k":"-C","c":"magit-diff:-C","d":"Detect copies","t":"option","a":"-C","r":"transient-read-number-N+","e":true},
      {"k":"-A","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","t":"option","a":"--diff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"magit-read-files"},
      {"k":"-b","c":"magit-patch-create:--ignore-space-change","d":"Ignore whitespace changes","l":7,"t":"switch","a":"--ignore-space-change"},
      {"k":"-w","c":"magit-patch-create:--ignore-all-space","d":"Ignore all whitespace","l":7,"t":"switch","a":"--ignore-all-space"}]},
    {"d":"Actions","items":[
      {"k":"c","c":"magit-patch-create","d":"Create patches"}]}]},
  "magit-pull": {"inc":[["--ff-only","--rebase"]],"groups":[
    {"d":"Arguments","items":[
      {"k":"-f","c":"magit-pull:--ff-only","d":"Fast-forward only","t":"switch","a":"--ff-only"},
      {"k":"-r","c":"magit-pull:--rebase","d":"Rebase local commits","t":"switch","a":"--rebase"},
      {"k":"-A","c":"magit-pull:--autostash","d":"Autostash","l":7,"t":"switch","a":"--autostash"},
      {"k":"-F","c":"magit-pull:--force","d":"Force","t":"switch","a":"--force"}]},
    {"d":"Pull into main from","items":[
      {"k":"p","c":"magit-pull-from-pushremote","d":"origin/main"},
      {"k":"u","c":"magit-pull-from-upstream","d":"origin/main"},
      {"k":"e","c":"magit-pull-branch","d":"elsewhere"}]},
    {"d":"Fetch from","if":"magit-pull-or-fetch","items":[
      {"k":"f","c":"magit-fetch-all-no-prune","d":"remotes"},
      {"k":"F","c":"magit-fetch-all-prune","d":"remotes and prune"}]},
    {"d":"Fetch","if":"magit-pull-or-fetch","items":[
      {"k":"o","c":"magit-fetch-branch","d":"another branch"},
      {"k":"s","c":"magit-fetch-refspec","d":"explicit refspec"},
      {"k":"m","c":"magit-fetch-modules","d":"submodules"}]},
    {"d":"Configure","items":[
      {"k":"r","c":"magit-branch.<branch>.rebase","d":"branch.%s.rebase","t":"var","v":"branch.%s.rebase","ch":["true","false"],"if":"magit-get-current-branch"},
      {"k":"C","c":"magit-branch-configure","d":"variables..."}]}]},
  "magit-push": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-f","c":"magit-push:--force-with-lease","d":"Force with lease","t":"switch","a":"--force-with-lease"},
      {"k":"-F","c":"magit-push:--force","d":"Force","t":"switch","a":"--force"},
      {"k":"-h","c":"magit-push:--no-verify","d":"Disable hooks","t":"switch","a":"--no-verify"},
      {"k":"-n","c":"magit-push:--dry-run","d":"Dry run","t":"switch","a":"--dry-run"},
      {"k":"-u","c":"magit-push:--set-upstream","d":"Set upstream","l":5,"t":"switch","a":"--set-upstream"},
      {"k":"-T","c":"magit-push:--tags","d":"Include all tags","t":"switch","a":"--tags"},
      {"k":"-t","c":"magit-push:--follow-tags","d":"Include related annotated tags","t":"switch","a":"--follow-tags"}]},
    {"d":"Push main to","if":"magit-get-current-branch","items":[
      {"k":"p","c":"magit-push-current-to-pushremote","d":"origin/main"},
      {"k":"u","c":"magit-push-current-to-upstream","d":"origin/main"},
      {"k":"e","c":"magit-push-current","d":"elsewhere"}]},
    {"d":"Push","cols":[
      {"items":[
        {"k":"o","c":"magit-push-other","d":"another branch"},
        {"k":"r","c":"magit-push-refspecs","d":"explicit refspecs"},
        {"k":"m","c":"magit-push-matching","d":"matching branches"}]},
      {"items":[
        {"k":"T","c":"magit-push-tag","d":"a tag"},
        {"k":"t","c":"magit-push-tags","d":"all tags"},
        {"k":"n","c":"magit-push-notes-ref","d":"a note ref","l":6}]}]},
    {"d":"Configure","items":[
      {"k":"C","c":"magit-branch-configure","d":"Set variables..."}]}]},
  "magit-rebase": {"value":["--autostash"],"groups":[
    {"d":"Arguments","if":"!magit-rebase-in-progress-p","items":[
      {"k":"-k","c":"magit-rebase:--keep-empty","d":"Keep empty commits","t":"switch","a":"--keep-empty"},
      {"k":"-p","c":"magit-rebase:--preserve-merges","d":"Preserve merges","t":"switch","a":"--preserve-merges","if":"never"},
      {"k":"-r","c":"magit-rebase:--rebase-merges=","d":"Rebase merges","t":"option","a":"--rebase-merges=","r":"magit-rebase-merges-select-mode"},
      {"k":"-u","c":"magit-rebase:--update-refs","d":"Update branches","t":"switch","a":"--update-refs"},
      {"k":"-s","c":"magit-merge:--strategy","d":"Strategy","l":7,"t":"option","a":"--strategy=","ch":["resolve","recursive","octopus","ours","subtree"]},
      {"k":"-X","c":"magit-merge:--strategy-option","d":"Strategy Option","l":7,"t":"option","a":"--strategy-option=","ch":["ours","theirs","patience"]},
      {"k":"=X","c":"magit-diff:--diff-algorithm","d":"Diff algorithm","l":7,"t":"option","a":"-Xdiff-algorithm=","r":"magit-diff-select-algorithm"},
      {"k":"-f","c":"magit-rebase:--force-rebase","d":"Force rebase","l":7,"t":"switch","a":"--force-rebase"},
      {"k":"-d","c":"magit-rebase:--committer-date-is-author-date","d":"Use author date as committer date","t":"switch","a":"--committer-date-is-author-date"},
      {"k":"-t","c":"magit-rebase:--ignore-date","d":"Use current time as author date","t":"switch","a":"--ignore-date"},
      {"k":"-a","c":"magit-rebase:--autosquash","d":"Autosquash","t":"switch","a":"--autosquash"},
      {"k":"-A","c":"magit-rebase:--autostash","d":"Autostash","t":"switch","a":"--autostash"},
      {"k":"-i","c":"magit-rebase:--interactive","d":"Interactive","t":"switch","a":"--interactive"},
      {"k":"-h","c":"magit-rebase:--no-verify","d":"Disable hooks","t":"switch","a":"--no-verify"},
      {"k":"-x","c":"magit-rebase:--exec","d":"Run command after commits","l":7,"t":"option","a":"--exec=","r":"read-shell-command"},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"}]},
    {"d":"Rebase main onto","if":"!magit-rebase-in-progress-p","items":[
      {"k":"p","c":"magit-rebase-onto-pushremote","d":"origin/main"},
      {"k":"u","c":"magit-rebase-onto-upstream","d":"origin/main"},
      {"k":"e","c":"magit-rebase-branch","d":"elsewhere"}]},
    {"d":"Rebase","if":"!magit-rebase-in-progress-p","cols":[
      {"items":[
        {"k":"i","c":"magit-rebase-interactive","d":"interactively"},
        {"k":"s","c":"magit-rebase-subset","d":"a subset"}]},
      {"items":[
        {"k":"m","c":"magit-rebase-edit-commit","d":"to modify a commit"},
        {"k":"w","c":"magit-rebase-reword-commit","d":"to reword a commit"},
        {"k":"k","c":"magit-rebase-remove-commit","d":"to remove a commit"}]},
      {"items":[
        {"k":"f","c":"magit-rebase-autosquash","d":"to autosquash"},
        {"k":"t","c":"magit-reshelve-since","d":"to change dates","l":6}]}]},
    {"d":"Actions","if":"magit-rebase-in-progress-p","items":[
      {"k":"r","c":"magit-rebase-continue","d":"Continue"},
      {"k":"s","c":"magit-rebase-skip","d":"Skip"},
      {"k":"e","c":"magit-rebase-edit","d":"Edit"},
      {"k":"a","c":"magit-rebase-abort","d":"Abort"}]}]},
  "magit-remote": {"value":["-f"],"groups":[
    {"d":"Variables","if":"remote-scope","items":[
      {"k":"u","c":"magit-remote.<remote>.url","d":"remote.%s.url","t":"var","v":"remote.%s.url"},
      {"k":"U","c":"magit-remote.<remote>.fetch","d":"remote.%s.fetch","t":"var","v":"remote.%s.fetch"},
      {"k":"s","c":"magit-remote.<remote>.pushurl","d":"remote.%s.pushurl","t":"var","v":"remote.%s.pushurl"},
      {"k":"S","c":"magit-remote.<remote>.push","d":"remote.%s.push","t":"var","v":"remote.%s.push"},
      {"k":"O","c":"magit-remote.<remote>.tagopt","d":"remote.%s.tagOpt","t":"var","v":"remote.%s.tagOpt","ch":["--no-tags","--tags"]}]},
    {"d":"Arguments for add","items":[
      {"k":"-f","c":"magit-remote:-f","d":"Fetch after add","t":"switch","a":"-f"}]},
    {"d":"Actions","cols":[
      {"items":[
        {"k":"a","c":"magit-remote-add","d":"Add"},
        {"k":"r","c":"magit-remote-rename","d":"Rename"},
        {"k":"k","c":"magit-remote-remove","d":"Remove"}]},
      {"items":[
        {"k":"C","c":"magit-remote-configure","d":"Configure..."},
        {"k":"p","c":"magit-remote-prune","d":"Prune stale branches"},
        {"k":"P","c":"magit-remote-prune-refspecs","d":"Prune stale refspecs"},
        {"k":"z","c":"magit-remote-unshallow","d":"Unshallow remote","l":7}]},
      {"items":[
        {"k":"d u","c":"magit-update-default-branch","d":"Update default branch"}]}]}]},
  "magit-remote-configure": {"groups":[
    {"d":"<(closure (t) nil (concat (propertize \"Configure \" 'face 'transient-heading) (propertize (transient-scope) 'face 'magit-b>","items":[
      {"k":"u","c":"magit-remote.<remote>.url","d":"remote.%s.url","t":"var","v":"remote.%s.url"},
      {"k":"U","c":"magit-remote.<remote>.fetch","d":"remote.%s.fetch","t":"var","v":"remote.%s.fetch"},
      {"k":"s","c":"magit-remote.<remote>.pushurl","d":"remote.%s.pushurl","t":"var","v":"remote.%s.pushurl"},
      {"k":"S","c":"magit-remote.<remote>.push","d":"remote.%s.push","t":"var","v":"remote.%s.push"},
      {"k":"O","c":"magit-remote.<remote>.tagopt","d":"remote.%s.tagOpt","t":"var","v":"remote.%s.tagOpt","ch":["--no-tags","--tags"]}]}]},
  "magit-reset": {"groups":[
    {"cols":[
      {"d":"Reset","items":[
        {"k":"b","c":"magit-branch-reset","d":"branch"},
        {"k":"f","c":"magit-file-checkout","d":"file"}]},
      {"d":"Reset this","items":[
        {"k":"m","c":"magit-reset-mixed","d":"mixed    (HEAD and index)"},
        {"k":"s","c":"magit-reset-soft","d":"soft     (HEAD only)"},
        {"k":"h","c":"magit-reset-hard","d":"hard     (HEAD, index and worktree)"},
        {"k":"k","c":"magit-reset-keep","d":"keep     (HEAD and index, keeping uncommitted)"},
        {"k":"i","c":"magit-reset-index","d":"index    (only)"},
        {"k":"w","c":"magit-reset-worktree","d":"worktree (only)"}]}]}]},
  "magit-revert": {"value":["--edit"],"groups":[
    {"d":"Arguments","if":"!magit-sequencer-in-progress-p","items":[
      {"k":"-m","c":"magit-cherry-pick:--mainline","d":"Replay merge relative to parent","t":"option","a":"--mainline=","r":"transient-read-number-N+"},
      {"k":"-e","c":"magit-revert:--edit","d":"Edit commit message","t":"switch","a":"--edit"},
      {"k":"-E","c":"magit-revert:--no-edit","d":"Don't edit commit message","t":"switch","a":"--no-edit"},
      {"k":"=s","c":"magit-merge:--strategy","d":"Strategy","t":"option","a":"--strategy=","ch":["resolve","recursive","octopus","ours","subtree"]},
      {"k":"-S","c":"magit:--gpg-sign","d":"Sign using gpg","l":5,"t":"option","a":"--gpg-sign=","r":"magit-read-gpg-signing-key","e":true},
      {"k":"+s","c":"magit:--signoff","d":"Add Signed-off-by trailer","l":6,"t":"switch","a":"--signoff"}]},
    {"d":"Actions","if":"!magit-sequencer-in-progress-p","items":[
      {"k":"V","c":"magit-revert-and-commit","d":"Revert commit(s)"},
      {"k":"v","c":"magit-revert-no-commit","d":"Revert changes"}]},
    {"d":"Actions","if":"magit-sequencer-in-progress-p","items":[
      {"k":"V","c":"magit-sequencer-continue","d":"Continue"},
      {"k":"s","c":"magit-sequencer-skip","d":"Skip"},
      {"k":"a","c":"magit-sequencer-abort","d":"Abort"}]}]},
  "magit-revision-jump": {"groups":[
    {"cols":[
      {"d":"Jump to","items":[
        {"k":"h","c":"magit-jump-to-revision-headers","d":"Headings"},
        {"k":"m","c":"magit-jump-to-revision-message","d":"Message"},
        {"k":"n","c":"magit-jump-to-revision-notes","d":"Notes"},
        {"k":"s","c":"magit-jump-to-revision-diffstat","d":"Diffstat"},
        {"k":"d","c":"magit-jump-to-revision-diff","d":"Diff"}]},
      {"d":"Jump using","items":[
        {"k":"j","c":"imenu","d":"Imenu"}]}]}]},
  "magit-run": {"groups":[
    {"cols":[
      {"d":"Run git subcommand","items":[
        {"k":"!","c":"magit-git-command-topdir","d":"in repository root"},
        {"k":"p","c":"magit-git-command","d":"in working directory"}]},
      {"d":"Run shell command","items":[
        {"k":"s","c":"magit-shell-command-topdir","d":"in repository root"},
        {"k":"S","c":"magit-shell-command","d":"in working directory"}]},
      {"d":"Launch","items":[
        {"k":"k","c":"magit-run-gitk","d":"gitk"},
        {"k":"a","c":"magit-run-gitk-all","d":"gitk --all"},
        {"k":"b","c":"magit-run-gitk-branches","d":"gitk --branches"},
        {"k":"g","c":"magit-run-git-gui","d":"git gui"},
        {"k":"m","c":"magit-git-mergetool","d":"git mergetool --gui"}]}]}]},
  "magit-shortlog": {"value":["--numbered","--summary"],"groups":[
    {"d":"Arguments","items":[
      {"k":"-n","c":"magit-shortlog:--numbered","d":"Sort by number of commits","t":"switch","a":"--numbered"},
      {"k":"-s","c":"magit-shortlog:--summary","d":"Show commit count summary only","t":"switch","a":"--summary"},
      {"k":"-e","c":"magit-shortlog:--email","d":"Show email addresses","t":"switch","a":"--email"},
      {"k":"-g","c":"magit-shortlog:--group=","d":"Group commits by","t":"option","a":"--group=","ch":["author","committer","trailer:"]},
      {"k":"-f","c":"magit-shortlog:--format=","d":"Format string","l":7,"t":"option","a":"--format="},
      {"k":"-w","c":"magit-shortlog:-w","d":"Linewrap","l":7,"t":"option","a":"-w"}]},
    {"d":"Shortlog","items":[
      {"k":"s","c":"magit-shortlog-since","d":"since"},
      {"k":"r","c":"magit-shortlog-range","d":"range"}]}]},
  "magit-show-refs": {"value":[],"groups":[
    {"d":"Arguments","items":[
      {"k":"-c","c":"magit-for-each-ref:--contains","d":"Contains","t":"option","a":"--contains=","r":"magit-transient-read-revision"},
      {"k":"-M","c":"magit-show-refs:--merged=","d":"Merged","t":"option","a":"--merged=","r":"magit-transient-read-revision"},
      {"k":"-m","c":"magit-show-refs:--merged","d":"Merged to HEAD","t":"switch","a":"--merged"},
      {"k":"-N","c":"magit-show-refs:--no-merged=","d":"Not merged","t":"option","a":"--no-merged=","r":"magit-transient-read-revision"},
      {"k":"-n","c":"magit-show-refs:--no-merged","d":"Not merged to HEAD","t":"switch","a":"--no-merged"},
      {"k":"-s","c":"magit-for-each-ref:--sort","d":"Sort","t":"option","a":"--sort=","r":"magit-read-ref-sort"}]},
    {"d":"Actions","items":[
      {"k":"y","c":"magit-show-refs-head","d":"Show refs, comparing them with HEAD"},
      {"k":"c","c":"magit-show-refs-current","d":"Show refs, comparing them with current branch"},
      {"k":"o","c":"magit-show-refs-other","d":"Show refs, comparing them with other branch"},
      {"k":"r","c":"magit-refs-set-show-commit-count","d":"Show refs, changing commit count display"}]}]},
  "magit-sparse-checkout": {"groups":[
    {"d":"Arguments for enabling","if":"!magit-sparse-checkout-enabled-p","items":[
      {"k":"-i","c":"magit-sparse-checkout:--sparse-index","d":"Use sparse index","t":"switch","a":"--sparse-index"}]},
    {"d":"Actions","cols":[
      {"if":"!magit-sparse-checkout-enabled-p","items":[
        {"k":"e","c":"magit-sparse-checkout-enable","d":"Enable sparse checkout"}]},
      {"if":"magit-sparse-checkout-enabled-p","items":[
        {"k":"d","c":"magit-sparse-checkout-disable","d":"Disable sparse checkout"},
        {"k":"r","c":"magit-sparse-checkout-reapply","d":"Reapply rules"}]},
      {"items":[
        {"k":"s","c":"magit-sparse-checkout-set","d":"Set directories"},
        {"k":"a","c":"magit-sparse-checkout-add","d":"Add directories"}]}]}]},
  "magit-stash": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-u","c":"magit-stash:--include-untracked","d":"Also save untracked files","t":"switch","a":"--include-untracked"},
      {"k":"-a","c":"magit-stash:--all","d":"Also save untracked and ignored files","t":"switch","a":"--all"}]},
    {"cols":[
      {"d":"Stash","items":[
        {"k":"z","c":"magit-stash-both","d":"both"},
        {"k":"i","c":"magit-stash-index","d":"index"},
        {"k":"w","c":"magit-stash-worktree","d":"worktree"},
        {"k":"x","c":"magit-stash-keep-index","d":"keeping index"},
        {"k":"P","c":"magit-stash-push","d":"push","l":5}]},
      {"d":"Snapshot","items":[
        {"k":"Z","c":"magit-snapshot-both","d":"both"},
        {"k":"I","c":"magit-snapshot-index","d":"index"},
        {"k":"W","c":"magit-snapshot-worktree","d":"worktree"},
        {"k":"r","c":"magit-wip-commit","d":"to wip ref"}]},
      {"d":"Use","items":[
        {"k":"a","c":"magit-stash-apply","d":"Apply"},
        {"k":"p","c":"magit-stash-pop","d":"Pop"},
        {"k":"k","c":"magit-stash-drop","d":"Drop"}]},
      {"d":"Inspect","items":[
        {"k":"l","c":"magit-stash-list","d":"List"},
        {"k":"v","c":"magit-stash-show","d":"Show"}]},
      {"d":"Transform","items":[
        {"k":"b","c":"magit-stash-branch","d":"Branch"},
        {"k":"B","c":"magit-stash-branch-here","d":"Branch here"},
        {"k":"f","c":"magit-stash-format-patch","d":"Format patch"}]}]}]},
  "magit-stash-push": {"groups":[
    {"d":"Arguments","items":[
      {"k":"--","c":"magit:--","d":"Limit to files","t":"files","a":"--","r":"(closure (t) (prompt initial-input history) (magit-read-files prompt initial-input history #'magit-modified-files))"},
      {"k":"-u","c":"magit-stash-push:--include-untracked","d":"Also save untracked files","t":"switch","a":"--include-untracked"},
      {"k":"-a","c":"magit-stash-push:--all","d":"Also save untracked and ignored files","t":"switch","a":"--all"},
      {"k":"-k","c":"magit-stash-push:--keep-index","d":"Keep index","t":"switch","a":"--keep-index"},
      {"k":"-K","c":"magit-stash-push:--no-keep-index","d":"Don't keep index","t":"switch","a":"--no-keep-index"}]},
    {"d":"Actions","items":[
      {"k":"P","c":"magit-stash-push","d":"push"}]}]},
  "magit-status-jump": {"groups":[
    {"cols":[
      {"d":"Jump to","items":[
        {"k":"z SPC","c":"magit-jump-to-stashes","d":"Stashes","p":"z "},
        {"k":"t SPC","c":"magit-jump-to-tracked","d":"Tracked files","p":"t "},
        {"k":"n SPC","c":"magit-jump-to-untracked","d":"Untracked files","p":"n "},
        {"k":"i SPC","c":"magit-jump-to-ignored","d":"Ignored files","p":"i "},
        {"k":"u SPC","c":"magit-jump-to-unstaged","d":"Unstaged changes","p":"u "},
        {"k":"s SPC","c":"magit-jump-to-staged","d":"Staged changes","p":"s "}]},
      {"d":"","items":[
        {"k":"f u","c":"magit-jump-to-unpulled-from-upstream","d":"Unpulled from @{upstream}","p":"fu"},
        {"k":"f p","c":"magit-jump-to-unpulled-from-pushremote","d":"Unpulled from <push-remote>","p":"fp"},
        {"k":"p u","c":"magit-jump-to-unpushed-to-upstream","d":"Unmerged into upstream","p":"pu"},
        {"k":"p p","c":"magit-jump-to-unpushed-to-pushremote","d":"Unpushed to <push-remote>","p":"pp"},
        {"k":"a SPC","c":"magit-jump-to-assume-unchanged","d":"Assume-unchanged files","p":"a "},
        {"k":"w SPC","c":"magit-jump-to-skip-worktree","d":"Skip-worktree files","p":"w "}]},
      {"d":"Jump using","items":[
        {"k":"j","c":"imenu","d":"Imenu"}]}]}]},
  "magit-submodule": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-f","c":"magit-submodule:--force","d":"Force","t":"switch","a":"--force"},
      {"k":"-r","c":"magit-submodule:--recursive","d":"Recursive","t":"switch","a":"--recursive"},
      {"k":"-N","c":"magit-submodule:--no-fetch","d":"Do not fetch","t":"switch","a":"--no-fetch"},
      {"k":"-C","c":"magit-submodule:--checkout","d":"Checkout tip","t":"switch","a":"--checkout"},
      {"k":"-R","c":"magit-submodule:--rebase","d":"Rebase onto tip","t":"switch","a":"--rebase"},
      {"k":"-M","c":"magit-submodule:--merge","d":"Merge tip","t":"switch","a":"--merge"},
      {"k":"-U","c":"magit-submodule:--remote","d":"Use upstream tip","t":"switch","a":"--remote"}]},
    {"d":"One module actions","items":[
      {"k":"a","c":"magit-submodule-add","d":"Add            git submodule add [--force]"},
      {"k":"r","c":"magit-submodule-register","d":"Register       git submodule init"},
      {"k":"p","c":"magit-submodule-populate","d":"Populate       git submodule update --init [--recursive]"},
      {"k":"u","c":"magit-submodule-update","d":"Update         git submodule update [--force] [--no-fetch]\n                     [--remote] [--recursive] [--checkout|--rebase|--merge]"},
      {"k":"s","c":"magit-submodule-synchronize","d":"Synchronize    git submodule sync [--recursive]"},
      {"k":"d","c":"magit-submodule-unpopulate","d":"Unpopulate     git submodule deinit [--force]"},
      {"k":"k","c":"magit-submodule-remove","d":"Remove"}]},
    {"d":"Populated modules actions","items":[
      {"k":"l","c":"magit-list-submodules","d":"List modules"},
      {"k":"f","c":"magit-fetch-modules","d":"Fetch modules"}]}]},
  "magit-subtree": {"groups":[
    {"d":"Subtree actions","items":[
      {"k":"i","c":"magit-subtree-import","d":"Import"},
      {"k":"e","c":"magit-subtree-export","d":"Export"}]}]},
  "magit-subtree-export": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-P","c":"magit-subtree:--prefix","d":"Prefix","t":"option","a":"--prefix=","r":"magit-subtree-read-prefix"},
      {"k":"-a","c":"magit-subtree:--annotate","d":"Annotate","t":"option","a":"--annotate="},
      {"k":"-b","c":"magit-subtree:--branch","d":"Branch","t":"option","a":"--branch="},
      {"k":"-o","c":"magit-subtree:--onto","d":"Onto","t":"option","a":"--onto=","r":"magit-transient-read-revision"},
      {"k":"-i","c":"magit-subtree-export:--ignore-joins","d":"Ignore joins","t":"switch","a":"--ignore-joins"},
      {"k":"-j","c":"magit-subtree-export:--rejoin","d":"Rejoin","t":"switch","a":"--rejoin"}]},
    {"d":"Subtree export actions","items":[
      {"k":"p","c":"magit-subtree-push","d":"Push"},
      {"k":"s","c":"magit-subtree-split","d":"Split"}]}]},
  "magit-subtree-import": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-P","c":"magit-subtree:--prefix","d":"Prefix","t":"option","a":"--prefix=","r":"magit-subtree-read-prefix"},
      {"k":"-m","c":"magit-subtree:--message","d":"Message","t":"option","a":"--message="},
      {"k":"-s","c":"magit-subtree-import:--squash","d":"Squash","t":"switch","a":"--squash"}]},
    {"d":"Subtree import actions","cols":[
      {"items":[
        {"k":"a","c":"magit-subtree-add","d":"Add"},
        {"k":"c","c":"magit-subtree-add-commit","d":"Add commit"}]},
      {"items":[
        {"k":"m","c":"magit-subtree-merge","d":"Merge"},
        {"k":"f","c":"magit-subtree-pull","d":"Pull"}]}]}]},
  "magit-tag": {"groups":[
    {"d":"Arguments","items":[
      {"k":"-f","c":"magit-tag:--force","d":"Force","t":"switch","a":"--force"},
      {"k":"-e","c":"magit-tag:--edit","d":"Edit message","t":"switch","a":"--edit"},
      {"k":"-a","c":"magit-tag:--annotate","d":"Annotate","t":"switch","a":"--annotate"},
      {"k":"-s","c":"magit-tag:--sign","d":"Sign","t":"switch","a":"--sign"},
      {"k":"-u","c":"magit-tag:--local-user","d":"Sign as","t":"option","a":"--local-user=","r":"magit-read-gpg-signing-key"}]},
    {"cols":[
      {"d":"Create","items":[
        {"k":"t","c":"magit-tag-create","d":"tag"},
        {"k":"r","c":"magit-tag-release","d":"release"}]},
      {"d":"Do","items":[
        {"k":"k","c":"magit-tag-delete","d":"delete"},
        {"k":"p","c":"magit-tag-prune","d":"prune"}]}]}]},
  "magit-worktree": {"groups":[
    {"cols":[
      {"d":"Create new","items":[
        {"k":"b","c":"magit-worktree-checkout","d":"worktree"},
        {"k":"c","c":"magit-worktree-branch","d":"branch and worktree"}]},
      {"d":"Commands","items":[
        {"k":"m","c":"magit-worktree-move","d":"Move worktree"},
        {"k":"k","c":"magit-worktree-delete","d":"Delete worktree"},
        {"k":"g","c":"magit-worktree-status","d":"Visit worktree"}]}]}]}
}

export const KEYMAPS: Record<string, Keymap> = {
  "git-commit-mode-map": {"C-c C-w":"magit-pop-revision-stack","C-c C-d":"magit-diff-while-committing","C-c TAB":"git-commit-insert-trailer","C-c ESC s":"git-commit-save-message","C-c ESC n":"git-commit-search-message-forward","C-c ESC p":"git-commit-search-message-backward","M-n":"git-commit-next-message","M-p":"git-commit-prev-message","C-c C-t":"git-commit-test","C-c C-s":"git-commit-signoff","C-c C-r":"git-commit-review","C-c C-p":"git-commit-reported","C-c C-o":"git-commit-cc","C-c RET":"git-commit-modified","C-c ESC i":"git-commit-suggested","C-c C-a":"git-commit-ack"},
  "git-rebase-mode-map": {"remap:undo":"git-rebase-undo","M-<down>":"git-rebase-move-line-down","M-<up>":"git-rebase-move-line-up","C-x C-t":"git-rebase-move-line-up","DEL":"git-rebase-show-or-scroll-down","SPC":"git-rebase-show-or-scroll-up","z":"git-rebase-noop","y":"git-rebase-insert","x":"git-rebase-exec","u":"git-rebase-update-ref","t":"git-rebase-reset","w":"git-rebase-reword","r":"git-rebase-reword","q":"undefined","A":"git-rebase-alter","F":"git-rebase-alter","f":"git-rebase-fixup","S":"git-rebase-squish","s":"git-rebase-squash","m":"git-rebase-edit","M t":"git-rebase-merge-toggle-editmsg","M M":"git-rebase-merge","l":"git-rebase-label","e":"git-rebase-edit","b":"git-rebase-break","C-k":"git-rebase-kill-line","k":"git-rebase-kill-line","d":"git-rebase-drop","c":"git-rebase-pick","M-n":"git-rebase-move-line-down","M-p":"git-rebase-move-line-up","n":"forward-line","p":"git-rebase-backward-line","RET":"git-rebase-show-commit","g":"revert-buffer","<":"beginning-of-buffer",">":"end-of-buffer","h":"describe-mode","?":"describe-mode","S-SPC":"scroll-down-command","9":"digit-argument","8":"digit-argument","7":"digit-argument","6":"digit-argument","5":"digit-argument","4":"digit-argument","3":"digit-argument","2":"digit-argument","1":"digit-argument","0":"digit-argument","-":"negative-argument","remap:self-insert-command":"undefined"},
  "magit-blame-mode-map": {"C-c C-q":"magit-blame-quit"},
  "magit-blame-read-only-mode-map": {"DEL":"magit-diff-show-or-scroll-down","S-SPC":"magit-diff-show-or-scroll-down","SPC":"magit-diff-show-or-scroll-up","M-w":"magit-blame-copy-hash","q":"magit-blame-quit","c":"magit-blame-cycle-style","B":"magit-blame","f":"magit-blame-reverse","r":"magit-blame-removal","b":"magit-blame-addition","N":"magit-blame-next-chunk-same-commit","n":"magit-blame-next-chunk","P":"magit-blame-previous-chunk-same-commit","p":"magit-blame-previous-chunk","RET":"magit-show-commit"},
  "magit-blob-mode-map": {"q":"magit-bury-or-kill-buffer","f":"magit-blame-reverse","r":"magit-blame-removal","b":"magit-blame-addition","n":"magit-blob-next","p":"magit-blob-previous"},
  "magit-branch-section-map": {"remap:magit-visit-thing":"magit-visit-ref","remap:magit-delete-thing":"magit-branch-delete","remap:magit-file-rename":"magit-branch-rename"},
  "magit-cherry-mode-map": {"L":"magit-margin-settings","q":"magit-log-bury-buffer"},
  "magit-commit-message-section-map": {"remap:magit-visit-thing":"magit-show-commit"},
  "magit-commit-section-map": {"remap:magit-visit-thing":"magit-show-commit"},
  "magit-diff-mode-map": {"remap:write-file":"magit-patch-save","j":"magit-jump-to-diffstat-or-diff","DEL":"scroll-down","S-SPC":"scroll-down","SPC":"scroll-up","C-c C-f":"magit-go-forward","C-c C-b":"magit-go-backward","C-c C-d":"magit-diff-while-committing"},
  "magit-diff-section-base-map": {"remap:magit-cherry-apply":"magit-apply","remap:magit-stage-files":"magit-stage","remap:magit-unstage-files":"magit-unstage","remap:magit-delete-thing":"magit-discard","remap:magit-revert-no-commit":"magit-reverse","remap:magit-visit-thing":"magit-diff-visit-file","remap:magit-file-untrack":"magit-file-untrack","remap:magit-file-rename":"magit-file-rename","C-c C-e":"magit-diff-edit-hunk-commit","C-c C-t":"magit-diff-trace-definition","C":"magit-commit-add-log","&":"magit-do-async-shell-command","C-x a":"magit-add-change-log-entry","C-x 5 RET":"magit-diff-visit-file-other-frame","C-x 4 a":"magit-add-change-log-entry-other-window","C-x 4 RET":"magit-diff-visit-file-other-window","C-RET":"magit-diff-visit-worktree-file","C-j":"magit-diff-visit-worktree-file"},
  "magit-diff-section-map": {"remap:magit-cherry-apply":"magit-apply","remap:magit-stage-files":"magit-stage","remap:magit-unstage-files":"magit-unstage","remap:magit-delete-thing":"magit-discard","remap:magit-revert-no-commit":"magit-reverse","remap:magit-visit-thing":"magit-diff-visit-file","remap:magit-file-untrack":"magit-file-untrack","remap:magit-file-rename":"magit-file-rename","C-c C-e":"magit-diff-edit-hunk-commit","C-c C-t":"magit-diff-trace-definition","C":"magit-commit-add-log","&":"magit-do-async-shell-command","C-x a":"magit-add-change-log-entry","C-x 5 RET":"magit-diff-visit-file-other-frame","C-x 4 a":"magit-add-change-log-entry-other-window","C-x 4 RET":"magit-diff-visit-file-other-window","C-RET":"magit-diff-visit-worktree-file","C-j":"magit-diff-visit-worktree-file"},
  "magit-error-section-map": {"remap:magit-visit-thing":"magit-process-buffer"},
  "magit-file-section-map": {"remap:magit-cherry-apply":"magit-apply","remap:magit-stage-files":"magit-stage","remap:magit-unstage-files":"magit-unstage","remap:magit-delete-thing":"magit-discard","remap:magit-revert-no-commit":"magit-reverse","remap:magit-visit-thing":"magit-diff-visit-file","remap:magit-file-untrack":"magit-file-untrack","remap:magit-file-rename":"magit-file-rename","C-c C-e":"magit-diff-edit-hunk-commit","C-c C-t":"magit-diff-trace-definition","C":"magit-commit-add-log","&":"magit-do-async-shell-command","C-x a":"magit-add-change-log-entry","C-x 5 RET":"magit-diff-visit-file-other-frame","C-x 4 a":"magit-add-change-log-entry-other-window","C-x 4 RET":"magit-diff-visit-file-other-window","C-RET":"magit-diff-visit-worktree-file","C-j":"magit-diff-visit-worktree-file"},
  "magit-hunk-section-map": {"C-c ^ l":"magit-smerge-keep-lower","C-c ^ b":"magit-smerge-keep-base","C-c ^ u":"magit-smerge-keep-upper","C-c ^ a":"magit-smerge-keep-all","C-c ^ RET":"magit-smerge-keep-current","remap:magit-cherry-apply":"magit-apply","remap:magit-stage-files":"magit-stage","remap:magit-unstage-files":"magit-unstage","remap:magit-delete-thing":"magit-discard","remap:magit-revert-no-commit":"magit-reverse","remap:magit-visit-thing":"magit-diff-visit-file","remap:magit-file-untrack":"magit-file-untrack","remap:magit-file-rename":"magit-file-rename","C-c C-e":"magit-diff-edit-hunk-commit","C-c C-t":"magit-diff-trace-definition","C":"magit-commit-add-log","&":"magit-do-async-shell-command","C-x a":"magit-add-change-log-entry","C-x 5 RET":"magit-diff-visit-file-other-frame","C-x 4 a":"magit-add-change-log-entry-other-window","C-x 4 RET":"magit-diff-visit-file-other-window","C-RET":"magit-diff-visit-worktree-file","C-j":"magit-diff-visit-worktree-file"},
  "magit-hunk-section-smerge-map": {"l":"magit-smerge-keep-lower","b":"magit-smerge-keep-base","u":"magit-smerge-keep-upper","a":"magit-smerge-keep-all","RET":"magit-smerge-keep-current"},
  "magit-log-mode-map": {"q":"magit-log-bury-buffer","-":"magit-log-half-commit-limit","+":"magit-log-double-commit-limit","=":"magit-log-toggle-commit-limit","j":"magit-log-move-to-revision","C-c C-n":"magit-log-move-to-parent","C-c C-f":"magit-go-forward","C-c C-b":"magit-go-backward"},
  "magit-log-read-revs-map": {"SPC":"self-insert-command","remap:minibuffer-completion-help":"crm-completion-help","remap:minibuffer-complete-word":"crm-complete-word","remap:minibuffer-complete":"crm-complete","M-<down>":"minibuffer-next-completion","M-<up>":"minibuffer-previous-completion","M-RET":"minibuffer-choose-completion","ESC g ESC c":"switch-to-completions","M-v":"switch-to-completions","<prior>":"switch-to-completions","?":"minibuffer-completion-help","<backtab>":"minibuffer-complete","TAB":"minibuffer-complete","C-x <down>":"minibuffer-complete-defaults","C-x <up>":"minibuffer-complete-history","RET":"exit-minibuffer","C-j":"exit-minibuffer","C-g":"abort-minibuffers","C-TAB":"file-cache-minibuffer-complete","<XF86Back>":"previous-history-element","<up>":"previous-line-or-history-element","<XF86Forward>":"next-history-element","<down>":"next-line-or-history-element","<next>":"next-history-element","M-<":"minibuffer-beginning-of-buffer","M-r":"previous-matching-history-element","M-s":"next-matching-history-element","M-p":"previous-history-element","M-n":"next-history-element"},
  "magit-log-section-map": {"remap:magit-visit-thing":"magit-diff-dwim"},
  "magit-log-select-mode-map": {"q":"magit-log-select-quit","e":"magit-log-select-pick",".":"magit-log-select-pick","C-c C-k":"magit-log-select-quit","C-c C-c":"magit-log-select-pick","C-c C-f":"undefined","C-c C-b":"undefined","-":"magit-log-half-commit-limit","+":"magit-log-double-commit-limit","=":"magit-log-toggle-commit-limit","j":"magit-log-move-to-revision","C-c C-n":"magit-log-move-to-parent"},
  "magit-mode-line-process-map": {},
  "magit-mode-map": {"remap:evil-next-line":"evil-next-visual-line","remap:evil-previous-line":"evil-previous-visual-line","remap:next-line":"magit-next-line","remap:previous-line":"magit-previous-line","remap:back-to-indentation":"magit-back-to-indentation","C-w":"magit-copy-section-value","C-c C-w":"magit-copy-thing","C-c C-o":"magit-browse-thing","C-c C-e":"magit-edit-thing","C-c C-r":"magit-next-reference","C-c C-c":"magit-dispatch",">":"magit-sparse-checkout","!":"magit-run","$":"magit-process-buffer","%":"magit-worktree","Z":"magit-worktree","z":"magit-stash","Y":"magit-cherry","y":"magit-show-refs","X":"magit-reset","x":"magit-reset-quickly","W":"magit-patch","w":"magit-am","V":"magit-revert","v":"magit-revert-no-commit","U":"magit-unstage-all","u":"magit-unstage-files","T":"magit-notes","t":"magit-tag","S":"magit-stage-modified","s":"magit-stage-files","R":"magit-file-rename","r":"magit-rebase",":":"magit-git-command","Q":"magit-git-command","q":"magit-mode-bury-buffer","P":"magit-push","O":"magit-subtree","o":"magit-submodule","M":"magit-remote","m":"magit-merge","L":"magit-log-refresh","l":"magit-log","K":"magit-file-untrack","k":"magit-delete-thing","J":"magit-display-repository-buffer","j":"magit-status-quick","I":"magit-init","i":"magit-gitignore","H":"magit-describe-section","?":"magit-dispatch","h":"magit-dispatch","G":"magit-refresh-all","g":"magit-refresh","F":"magit-pull","f":"magit-fetch","E":"magit-ediff","e":"magit-ediff-dwim","D":"magit-diff-refresh","d":"magit-diff","C":"magit-clone","c":"magit-commit","B":"magit-bisect","b":"magit-branch","A":"magit-cherry-pick","a":"magit-cherry-apply","0":"magit-diff-default-context","-":"magit-diff-less-context","+":"magit-diff-more-context","DEL":"magit-diff-show-or-scroll-down","S-SPC":"magit-diff-show-or-scroll-down","SPC":"magit-diff-show-or-scroll-up","M-TAB":"magit-dired-jump","M-w":"magit-copy-buffer-revision","RET":"magit-visit-thing","C-RET":"magit-visit-thing","C-c TAB":"magit-section-cycle","TAB":"magit-section-toggle","M-4":"magit-section-show-level-4-all","M-3":"magit-section-show-level-3-all","M-2":"magit-section-show-level-2-all","M-1":"magit-section-show-level-1-all","M-n":"magit-section-forward-sibling","M-p":"magit-section-backward-sibling","1":"magit-section-show-level-1","2":"magit-section-show-level-2","3":"magit-section-show-level-3","4":"magit-section-show-level-4","^":"magit-section-up","n":"magit-section-forward","p":"magit-section-backward","<backtab>":"magit-section-cycle-global","C-TAB":"magit-section-cycle","remap:self-insert-command":"undefined"},
  "magit-module-commit-section-map": {"remap:magit-visit-thing":"magit-show-commit"},
  "magit-module-section-map": {"remap:magit-visit-thing":"magit-submodule-visit","remap:magit-stage-files":"magit-stage","remap:magit-unstage-files":"magit-unstage","C-RET":"magit-submodule-visit","C-j":"magit-submodule-visit"},
  "magit-modules-section-map": {"remap:magit-visit-thing":"magit-list-submodules"},
  "magit-process-mode-map": {"remap:magit-delete-thing":"magit-process-kill","remap:magit-refresh":"undefined"},
  "magit-reference-navigation-repeat-map": {"r":"magit-next-reference","n":"magit-next-reference","p":"magit-previous-reference"},
  "magit-reflog-mode-map": {"L":"magit-margin-settings","C-c C-n":"undefined","q":"magit-log-bury-buffer","-":"magit-log-half-commit-limit","+":"magit-log-double-commit-limit","=":"magit-log-toggle-commit-limit","j":"magit-log-move-to-revision","C-c C-f":"magit-go-forward","C-c C-b":"magit-go-backward"},
  "magit-refs-mode-map": {"L":"magit-margin-settings","C-y":"magit-refs-set-show-commit-count"},
  "magit-remote-section-map": {"remap:magit-delete-thing":"magit-remote-remove","remap:magit-file-rename":"magit-remote-rename"},
  "magit-revision-mode-map": {"j":"magit-revision-jump","remap:write-file":"magit-patch-save","DEL":"scroll-down","S-SPC":"scroll-down","SPC":"scroll-up","C-c C-f":"magit-go-forward","C-c C-b":"magit-go-backward","C-c C-d":"magit-diff-while-committing"},
  "magit-section-heading-map": {},
  "magit-section-mode-map": {"C-c TAB":"magit-section-cycle","TAB":"magit-section-toggle","M-4":"magit-section-show-level-4-all","M-3":"magit-section-show-level-3-all","M-2":"magit-section-show-level-2-all","M-1":"magit-section-show-level-1-all","M-n":"magit-section-forward-sibling","M-p":"magit-section-backward-sibling","-":"negative-argument","0":"digit-argument","1":"magit-section-show-level-1","2":"magit-section-show-level-2","3":"magit-section-show-level-3","4":"magit-section-show-level-4","^":"magit-section-up","n":"magit-section-forward","p":"magit-section-backward","<backtab>":"magit-section-cycle-global","M-TAB":"magit-section-cycle","C-TAB":"magit-section-cycle","remap:self-insert-command":"undefined"},
  "magit-shelved-branch-section-map": {"remap:magit-delete-thing":"magit-delete-shelved-branch"},
  "magit-staged-section-map": {"remap:magit-visit-thing":"magit-diff-staged","remap:magit-unstage-files":"magit-unstage","remap:magit-delete-thing":"magit-discard","remap:magit-revert-no-commit":"magit-reverse"},
  "magit-stash-section-map": {"remap:magit-visit-thing":"magit-stash-show","remap:magit-delete-thing":"magit-stash-drop","remap:magit-cherry-apply":"magit-stash-apply","remap:magit-cherry-pick":"magit-stash-pop"},
  "magit-stashes-section-map": {"remap:magit-visit-thing":"magit-stash-list","remap:magit-delete-thing":"magit-stash-clear"},
  "magit-status-mode-map": {"remap:dired-jump":"magit-dired-jump","j":"magit-status-jump"},
  "magit-submodule-list-mode-map": {"remap:dired-jump":"magit-dired-jump","5":"magit-repolist-find-file-other-frame","f":"magit-repolist-fetch","u":"magit-repolist-unmark","m":"magit-repolist-mark","RET":"magit-repolist-status","<follow-link>":"mouse-face","{":"tabulated-list-narrow-current-column","}":"tabulated-list-widen-current-column","S":"tabulated-list-sort","M-<right>":"tabulated-list-next-column","M-<left>":"tabulated-list-previous-column","p":"previous-line","n":"next-line","<backtab>":"backward-button","M-TAB":"backward-button","TAB":"forward-button","g":"revert-buffer","<":"beginning-of-buffer",">":"end-of-buffer","h":"describe-mode","?":"describe-mode","DEL":"scroll-down-command","S-SPC":"scroll-down-command","SPC":"scroll-up-command","q":"quit-window","9":"digit-argument","8":"digit-argument","7":"digit-argument","6":"digit-argument","4":"digit-argument","3":"digit-argument","2":"digit-argument","1":"digit-argument","0":"digit-argument","-":"negative-argument","remap:self-insert-command":"undefined"},
  "magit-tag-section-map": {"remap:magit-visit-thing":"magit-visit-ref","remap:magit-delete-thing":"magit-tag-delete"},
  "magit-unstaged-section-map": {"remap:magit-delete-thing":"magit-discard","remap:magit-stage-files":"magit-stage","remap:magit-visit-thing":"magit-diff-unstaged"},
  "magit-untracked-section-map": {"remap:magit-stage-files":"magit-stage","remap:magit-delete-thing":"magit-discard"},
  "magit-worktree-section-map": {"remap:magit-visit-thing":"magit-worktree-status","remap:magit-delete-thing":"magit-worktree-delete"}
}
