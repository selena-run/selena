;;; load.el --- 只加载 magit 本体(不读用户的 init)。准绳脚本共用。
;; MAGIT_ELPA = elpa 目录;不给就用 ~/.emacs.d/elpa/<版本>/develop
(setq native-comp-enable-subr-trampolines nil native-comp-jit-compilation nil)
(let ((elpa (or (getenv "MAGIT_ELPA")
                (car (file-expand-wildcards (expand-file-name (format "~/.emacs.d/elpa/%s.%s/develop" emacs-major-version emacs-minor-version)))))))
  (dolist (p '("magit-[0-9]" "magit-section-" "transient-" "with-editor-" "llama-" "cond-let-" "compat-" "dash-"))
    (let ((d (car (last (seq-filter #'file-directory-p (directory-files elpa t (concat "^" p)))))))
      (when d (add-to-list 'load-path d)))))
(require 'magit)
(defvar o-src (file-name-directory (or load-file-name buffer-file-name)))
(defvar o-out (file-name-as-directory (expand-file-name (or (getenv "ORACLE_OUT") ".selena-out/magit-oracle/out"))))
(make-directory o-out t)
