;;; keymap-vanilla.el --- 导出裸 Emacs 各键位图 -*- lexical-binding: t; -*-
;;
;; emacs -Q --batch -l keymap-vanilla.el 输出文件     由 keys.sh --dump 调用。
;; 只管照实倒出来;去重、排序、写成仓库里那份在 keys-dump.mjs。
;; -Q 不读任何人的配置,倒出来的就是出厂的样子。

(require 'json)
(dolist (lib '(isearch replace dired comint rect kmacro help-mode view xref compile project tab-bar org-agenda))
  (require lib))

;; 名字 → 键位图。加一张就在这儿加一行;它对着 Selena 的哪一块,写在 keys-cli.mjs 的 panels。
(defconst keymap-vanilla-maps
  '(("global" . global-map)
    ("isearch" . isearch-mode-map)
    ("minibuffer" . minibuffer-local-map)
    ("minibuffer-completion" . minibuffer-local-completion-map)
    ("query-replace" . query-replace-map)
    ("special-mode" . special-mode-map)
    ("view-mode" . view-mode-map)
    ("dired" . dired-mode-map)
    ("org-agenda" . org-agenda-mode-map)
    ("comint" . comint-mode-map)
    ("compilation" . compilation-mode-map)
    ("xref-buffer" . xref--xref-buffer-mode-map)
    ("help-mode" . help-mode-map)))

;; 鼠标、菜单栏、触摸、窗口事件不是人按的键。
(defconst keymap-vanilla-skip
  (concat "mouse\\|wheel\\|drag-n-drop\\|touch\\|language-change\\|pinch\\|iconify\\|make-frame\\|delete-frame"
          "\\|focus\\|xterm-paste\\|ns-\\|mac-\\|XF86\\|select-window\\|switch-frame\\|follow-link"
          "\\|<\\(?:menu-bar\\|tool-bar\\|tab-bar\\|tab-line\\|mode-line\\|header-line\\|vertical-line\\|remap"
          "\\|\\(?:vertical\\|horizontal\\)-scroll-bar\\|\\(?:left\\|right\\)-fringe\\|\\(?:right\\|bottom\\)-divider\\)>"))

(defun keymap-vanilla-def (def)
  "把菜单项包着的 DEF 剥出来。"
  (when (and (consp def) (stringp (car def))) (setq def (cdr def)))
  (if (eq (car-safe def) 'menu-item) (nth 2 def) def))

(defun keymap-vanilla-walk (map prefix acc depth)
  "把 MAP(含父级)里的键逐条写进 ACC。DEPTH 防绕圈。"
  (map-keymap
   (lambda (ev def)
     (let* ((seq (vconcat prefix (vector (if (consp ev) (car ev) ev))))
            (key (ignore-errors (key-description seq)))
            (def (keymap-vanilla-def def)))
       (cond
        ((or (null key) (string-match-p keymap-vanilla-skip key)))
        ((and (keymapp def) (< depth 5))
         (let ((d (indirect-function def)))
           (when (autoloadp d)
             (autoload-do-load d def)
             (setq d (indirect-function def)))
           (keymap-vanilla-walk d seq acc (1+ depth))))
        ;; map-keymap 先走自己再走父级,同一个键先到的算数。自己这层写着「没有」的也算数,
        ;; 记成空串占住位子,免得父级那条冒出来。
        ((and def (not (gethash key acc)))
         (puthash key (cond ((memq def '(self-insert-command undefined ignore)) "")
                            ((symbolp def) (symbol-name def))
                            (t "lambda"))
                  acc)))))
   map))

(let ((out (make-hash-table :test 'equal)) (maps (make-hash-table :test 'equal)))
  (dolist (p keymap-vanilla-maps)
    (let ((h (make-hash-table :test 'equal)))
      (keymap-vanilla-walk (symbol-value (cdr p)) [] h 0)
      (maphash (lambda (k v) (when (equal v "") (remhash k h))) h)
      (puthash (car p) h maps)))
  (puthash "emacs" emacs-version out)
  (puthash "maps" maps out)
  (let ((coding-system-for-write 'utf-8))
    (write-region (json-encode out) nil (pop command-line-args-left) nil 'quiet)))

;;; keymap-vanilla.el ends here
