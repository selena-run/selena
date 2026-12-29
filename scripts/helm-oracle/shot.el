;;; shot.el --- 图形界面里开一次 helm,给外面截图,并把窗口的实际位置写下来。-*- lexical-binding: t -*-
;; SHOT_CMD=find|mini|swoop  SHOT_FILE=先打开的文件  SHOT_OUT=输出前缀  EMACS_D=用户的 .emacs.d(只读)
(load (expand-file-name "load.el" (file-name-directory load-file-name)) nil t)
(let ((d (getenv "EMACS_D")))
  (dolist (p (directory-files (expand-file-name "elpa/30.2/develop" d) t "^posframe-")) (add-to-list 'load-path p))
  ;; 主题、字体照 .spacemacs:383 / :419
  (add-to-list 'load-path (expand-file-name "core/libs/spacemacs-theme" d))
  (add-to-list 'custom-theme-load-path (expand-file-name "core/libs/spacemacs-theme" d))
  (ignore-errors (load-theme 'spacemacs-light t))
  (ignore-errors (set-frame-font "Source Code Pro-10" t t))
  ;; helm 层里定位置的那几条(helm-position 等)
  (load (expand-file-name "layers/+completion/helm/config.el" d) t t))
;; 用户配置里自己写的那几条,原样
(setq helm-use-posframe t helm-posframe-border-width 1
      helm-posframe-poshandler #'posframe-poshandler-frame-center
      helm-posframe-parameters '((internal-border-width . 2) (left-fringe . 8) (right-fringe . 8) (undecorated)))
(require 'posframe nil t)
(tool-bar-mode -1) (scroll-bar-mode -1)
(set-frame-size nil 130 42)
(find-file (getenv "SHOT_FILE"))
(run-with-timer
 2.5 nil
 (lambda ()
   (with-temp-file (concat (getenv "SHOT_OUT") ".txt")
     (let ((w (get-buffer-window (helm-buffer-get) t)))
       (insert (format "pid %d\nhelm-posframe 装了吗: %S\nhelm-display-function: %S\nframe 数: %d\nframe 行数: %d\nhelm 窗口 (左 上 右 下): %S\nhelm 窗口所在 frame 是子 frame 吗: %S\n"
                       (emacs-pid) (and (locate-library "helm-posframe") t) helm-display-function
                       (length (frame-list)) (frame-height) (and w (window-edges w))
                       (and w (frame-parameter (window-frame w) 'parent-frame) t)))))))
(run-with-timer
 0.8 nil
 (lambda ()
   (pcase (getenv "SHOT_CMD")
     ("find" (call-interactively #'helm-find-files))
     ("mini" (helm-mini))
     ("swoop" (helm-swoop)))))
